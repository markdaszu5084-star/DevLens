"""Stage 8.4.5 tests verifying deterministic fallback, bounded timeouts, and error taxonomy."""

from __future__ import annotations

import copy
import time

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.ai import service as ai_service
from app.ai import workflow as ai_workflow
from app.ai.service import (
    AIProviderError,
    AIProviderRateLimitError,
    AIProviderTimeoutError,
    AIProviderUnavailableError,
)
from app.main import app
from app.schemas import UnifiedAnalysisRequest
from app.services.analysis import _build_deterministic_baseline
from tests.test_langgraph_pipeline_integration import _unified_payload


def test_ai_disabled_returns_deterministic_status_and_disabled_reason(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """includeAi=False skips LangGraph and distinguishes deterministic completed vs AI disabled."""
    calls = 0

    def _forbid(*_args: object, **_kwargs: object) -> object:
        nonlocal calls
        calls += 1
        raise AssertionError("LangGraph must not execute when AI is disabled.")

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _forbid)

    with TestClient(app) as client:
        resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=False))

    assert resp.status_code == 200
    assert calls == 0
    body = resp.json()
    assert body["aiEnrichmentStatus"] == "not-configured"
    assert body["aiEnrichment"]["deterministicStatus"] == "completed"
    assert body["aiEnrichment"]["status"] == "disabled"
    assert body["aiEnrichment"]["reasonCode"] == "disabled"
    assert body["aiEnrichment"]["retryable"] is False


def test_langgraph_unavailable_falls_back_cleanly_preserving_deterministic_results(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Unavailable compiled LangGraph reports unavailable status with deterministic findings intact."""
    monkeypatch.setattr(ai_workflow, "devlens_graph", None)

    off_req = UnifiedAnalysisRequest.model_validate(_unified_payload(include_ai=False))
    expected_baseline = _build_deterministic_baseline(off_req)

    with TestClient(app) as client:
        resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=True))

    assert resp.status_code == 200
    body = resp.json()
    assert body["aiEnrichmentStatus"] == "unavailable"
    assert body["aiEnrichment"]["deterministicStatus"] == "completed"
    assert body["aiEnrichment"]["status"] == "unavailable"
    assert body["aiEnrichment"]["reasonCode"] == "langgraph-unavailable"
    assert body["aiEnrichment"]["retryable"] is True
    assert body["aiEnrichment"]["hypotheses"] == []
    assert body["summary"] == expected_baseline.summary.model_dump(by_alias=True)
    assert len(body["validatedIssues"]) == len(expected_baseline.validated_issues)
    assert len(body["deterministicFindings"]) == len(
        expected_baseline.deterministic_findings
    )


def test_graph_execution_failure_runs_once_and_never_leaks_secrets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Runtime exceptions invoke graph once, hide secrets, and keep deterministic results."""
    calls = 0

    def _boom(_state: object) -> object:
        nonlocal calls
        calls += 1
        raise RuntimeError("Graph boom token=secretValueXYZ alice@secret.example")

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _boom)

    with TestClient(app) as client:
        resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=True))

    assert resp.status_code == 200
    assert calls == 1  # Never retry indefinitely or duplicate graph calls
    body = resp.json()
    assert body["aiEnrichmentStatus"] == "failed"
    assert body["aiEnrichment"]["status"] == "failed"
    assert body["aiEnrichment"]["reasonCode"] == "graph-execution-failed"
    assert body["aiEnrichment"]["retryable"] is True
    assert "secretValueXYZ" not in resp.text
    assert "alice@secret.example" not in resp.text
    assert body["summary"]["issueCount"] == 2
    assert body["summary"]["issueSeverityCounts"] == {
        "critical": 0,
        "high": 2,
        "medium": 0,
        "low": 0,
    }


def test_graph_execution_timeout_aborts_waiting_and_preserves_deterministic_findings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Hung LangGraph execution respects bounded timeout and returns deterministic baseline."""

    def _slow_graph(state: object) -> object:
        time.sleep(0.35)
        return state

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _slow_graph)

    req = UnifiedAnalysisRequest.model_validate(_unified_payload(include_ai=True))
    baseline = _build_deterministic_baseline(req)

    start = time.monotonic()
    with pytest.raises(ai_service.GraphExecutionTimeoutError) as exc_info:
        ai_service.run_langgraph_enrichment(req, baseline, timeout_seconds=0.05)
    elapsed = time.monotonic() - start

    assert elapsed < 0.30
    assert exc_info.value.status == "failed"
    assert exc_info.value.reason_code == "graph-timeout"
    assert exc_info.value.retryable is True

    # End-to-end through process_unified_analysis via short configured timeout
    monkeypatch.setattr(
        "app.ai.service.get_settings",
        lambda: type("_FakeSettings", (), {"ai_execution_timeout_seconds": 0.05})(),
    )
    with TestClient(app) as client:
        resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=True))

    assert resp.status_code == 200
    body = resp.json()
    assert body["aiEnrichmentStatus"] == "failed"
    assert body["aiEnrichment"]["status"] == "failed"
    assert body["aiEnrichment"]["reasonCode"] == "graph-timeout"
    assert body["aiEnrichment"]["retryable"] is True
    assert body["summary"]["issueCount"] == 2
    assert len(body["validatedIssues"]) == 2
    assert len(body["deterministicFindings"]) == 1


def test_invalid_graph_output_preserves_deterministic_findings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Corrupt or tampered LangGraph outputs map to invalid-graph-output without overwriting metrics."""
    original = ai_workflow.invoke_devlens_workflow

    def _tampered_output(state: object) -> object:
        res = copy.deepcopy(original(state))  # type: ignore[arg-type]
        res["deterministic_findings"]["summary"] = res["deterministic_findings"][
            "summary"
        ].model_copy(update={"failed_network_count": 99})
        return res

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _tampered_output)

    with TestClient(app) as client:
        resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=True))

    assert resp.status_code == 200
    body = resp.json()
    assert body["aiEnrichmentStatus"] == "failed"
    assert body["aiEnrichment"]["status"] == "failed"
    assert body["aiEnrichment"]["reasonCode"] == "invalid-graph-output"
    assert body["summary"]["failedNetworkCount"] == 3


def test_missing_provider_configuration_reports_unavailable() -> None:
    """Opted-in requests with unconfigured provider report provider-not-configured cleanly."""
    with TestClient(app) as client:
        resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=True))

    assert resp.status_code == 200
    body = resp.json()
    assert body["aiEnrichmentStatus"] == "unavailable"
    assert body["aiEnrichment"]["deterministicStatus"] == "completed"
    assert body["aiEnrichment"]["status"] == "unavailable"
    assert body["aiEnrichment"]["reasonCode"] == "provider-not-configured"
    assert body["aiEnrichment"]["providerConfigured"] is False
    assert body["aiEnrichment"]["hypotheses"] == []
    assert body["aiEnrichment"]["executiveSummary"] is None


@pytest.mark.parametrize(
    ("exc_factory", "expected_status", "expected_reason", "expected_retryable"),
    [
        (
            lambda: AIProviderUnavailableError("secret upstream unavailable"),
            "unavailable",
            "provider-unavailable",
            True,
        ),
        (
            lambda: AIProviderTimeoutError("upstream timed out"),
            "failed",
            "provider-timeout",
            True,
        ),
        (
            lambda: AIProviderRateLimitError("429 quota exceeded"),
            "failed",
            "provider-rate-limited",
            True,
        ),
        (
            lambda: AIProviderError("500 internal model error"),
            "failed",
            "provider-error",
            True,
        ),
    ],
)
def test_ai_provider_errors_and_validation_errors_preserve_deterministic_findings(
    monkeypatch: pytest.MonkeyPatch,
    exc_factory,
    expected_status: str,
    expected_reason: str,
    expected_retryable: bool,
) -> None:
    """Simulated provider failures and validation errors isolate safely without fabricating AI."""

    def _raise_provider(*_args: object, **_kwargs: object) -> object:
        raise exc_factory()

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _raise_provider)

    with TestClient(app) as client:
        resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=True))

    assert resp.status_code == 200
    body = resp.json()
    assert body["aiEnrichmentStatus"] == expected_status
    assert body["aiEnrichment"]["status"] == expected_status
    assert body["aiEnrichment"]["reasonCode"] == expected_reason
    assert body["aiEnrichment"]["retryable"] is expected_retryable
    assert body["aiEnrichment"]["hypotheses"] == []
    assert body["summary"]["issueCount"] == 2
    assert len(body["validatedIssues"]) == 2
    assert len(body["deterministicFindings"]) == 1

    # Also test Pydantic ValidationError inside AI pipeline maps to validation-error
    def _raise_validation(*_args: object, **_kwargs: object) -> object:
        UnifiedAnalysisRequest.model_validate({})
        return None

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _raise_validation)
    with TestClient(app) as client:
        val_resp = client.post(
            "/api/v1/analyze", json=_unified_payload(include_ai=True)
        )
    assert val_resp.status_code == 200
    val_body = val_resp.json()
    assert val_body["aiEnrichmentStatus"] == "failed"
    assert val_body["aiEnrichment"]["reasonCode"] == "validation-error"
    assert val_body["aiEnrichment"]["retryable"] is False
    assert val_body["summary"]["issueCount"] == 2


def test_negative_timeout_raises_value_error_cleanly() -> None:
    """Direct _invoke_workflow_with_timeout rejects non-positive timeout values."""
    with pytest.raises(ValueError, match="positive"):
        ai_service._invoke_workflow_with_timeout(
            {} ,  # type: ignore[arg-type]
            timeout_seconds=0,
        )
