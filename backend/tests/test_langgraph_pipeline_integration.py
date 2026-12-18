"""Stage 8.4.4 tests integrating deterministic analysis pipeline with LangGraph workflow."""

from __future__ import annotations

import copy
import json
import logging

import pytest
from fastapi.testclient import TestClient

from app.ai import service as ai_service
from app.ai import workflow as ai_workflow
from app.ai.privacy import AIContextLimits
from app.ai.state import DevLensAnalysisState
from app.main import app
from app.schemas import UnifiedAnalysisRequest
from tests.test_endpoints import (
    _sample_js_events_payload,
    _sample_network_events_payload,
)
from tests.test_schemas import (
    _sample_js_issue,
    _sample_network_issue,
    _sample_performance_payload,
)


def _unified_payload(
    *,
    include_ai: bool | None = None,
    with_secrets: bool = False,
) -> dict[str, object]:
    js_issue = _sample_js_issue()
    net_issue = _sample_network_issue()
    if with_secrets:
        js_issue["message"] = (
            "Failed for alice@private.example with Bearer tok_secret_live_88 "
            "and password=rawPassword123"
        )
        js_issue["recommendation"] = "Check cookie=secretCookie99"
        js_issue["metadata"]["stack"] = (  # type: ignore[index]
            "TypeError: fail\n    at C:\\Users\\PrivateDevUser\\DevLens\\src\\main.js:42:8"
        )
        net_issue["metadata"]["errorReason"] = "x-api-key=secretHeader55"  # type: ignore[index]

    payload: dict[str, object] = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "explanationMode": "developer",
        "issues": [js_issue, net_issue],
        "javascriptErrors": _sample_js_events_payload()["events"],
        "networkRequests": _sample_network_events_payload()["requests"],
        "performance": _sample_performance_payload(),
    }
    if include_ai is not None:
        payload["includeAi"] = include_ai
    return payload


def test_ai_disabled_never_invokes_langgraph_and_stays_backward_compatible(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """includeAi=False / omitted preserves existing API behavior without calling LangGraph."""
    invoked = 0

    def _forbid(*_args: object, **_kwargs: object) -> object:
        nonlocal invoked
        invoked += 1
        raise AssertionError("LangGraph must not run when includeAi is false.")

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _forbid)

    with TestClient(app) as client:
        omitted_resp = client.post("/api/v1/analyze", json=_unified_payload())
        explicit_false_resp = client.post(
            "/api/v1/analyze", json=_unified_payload(include_ai=False)
        )

    assert invoked == 0
    for resp in (omitted_resp, explicit_false_resp):
        assert resp.status_code == 200
        body = resp.json()
        assert body["analysisMode"] == "local-first-validation"
        assert body["aiEnrichmentStatus"] == "not-configured"
        assert body["aiEnrichment"]["status"] == "disabled"
        assert body["aiEnrichment"]["optedIn"] is False
        assert body["summary"]["issueCount"] == 2
        assert body["summary"]["issueSeverityCounts"] == {
            "critical": 0,
            "high": 2,
            "medium": 0,
            "low": 0,
        }


def test_ai_enabled_reaches_compiled_graph_with_sanitized_only_state_and_reuses_graph(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """includeAi=True invokes reusable compiled devlens_graph using zero raw telemetry."""
    graph_inputs: list[DevLensAnalysisState] = []
    build_calls = 0

    def _forbid_recompile() -> object:
        nonlocal build_calls
        build_calls += 1
        raise AssertionError("Compiled devlens_graph should be reused, not rebuilt per request.")

    original_invoke = ai_workflow.invoke_devlens_workflow

    def _spy_invoke(state: DevLensAnalysisState) -> DevLensAnalysisState:
        graph_inputs.append(copy.deepcopy(state))
        return original_invoke(state)

    monkeypatch.setattr(ai_workflow, "build_devlens_graph", _forbid_recompile)
    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _spy_invoke)

    with TestClient(app) as client:
        off_res = client.post(
            "/api/v1/analyze",
            json=_unified_payload(include_ai=False, with_secrets=True),
        )
        on_res = client.post(
            "/api/v1/analyze",
            json=_unified_payload(include_ai=True, with_secrets=True),
        )

    assert build_calls == 0
    assert len(graph_inputs) == 1
    assert off_res.status_code == 200
    assert on_res.status_code == 200

    # Verify ZERO raw secrets anywhere inside the entire state passed into LangGraph
    serialized_graph_input = json.dumps(graph_inputs[0], default=str)
    for forbidden in (
        "alice@private.example",
        "tok_secret_live_88",
        "rawPassword123",
        "secretCookie99",
        "PrivateDevUser",
        "secretHeader55",
    ):
        assert forbidden not in serialized_graph_input

    off_body = off_res.json()
    on_body = on_res.json()

    # Deterministic findings, severity counts, and performance metrics remain identical
    assert on_body["summary"] == off_body["summary"]
    assert on_body["validatedIssues"] == off_body["validatedIssues"]
    assert on_body["deterministicFindings"] == off_body["deterministicFindings"]

    # Provider boundary: no Gemini configured -> unavailable (never "successful" or fabricated)
    assert on_body["aiEnrichmentStatus"] == "unavailable"
    assert on_body["aiEnrichment"]["status"] == "unavailable"
    assert on_body["aiEnrichment"]["providerConfigured"] is False
    assert on_body["aiEnrichment"]["sanitizedContextApplied"] is True
    assert on_body["aiEnrichment"]["hypotheses"] == []
    assert on_body["aiEnrichment"]["executiveSummary"] is None


@pytest.mark.parametrize(
    "corrupt_output",
    [
        None,
        "invalid-string-output",
        {},
        {"input_context": {}},
    ],
)
def test_invalid_langgraph_output_is_rejected_and_preserves_deterministic_results(
    monkeypatch: pytest.MonkeyPatch,
    corrupt_output: object,
) -> None:
    """Malformed or incomplete LangGraph return values fail cleanly without breaking deterministic output."""
    monkeypatch.setattr(
        ai_workflow, "invoke_devlens_workflow", lambda _state: corrupt_output
    )

    with TestClient(app) as client:
        response = client.post(
            "/api/v1/analyze", json=_unified_payload(include_ai=True)
        )

    assert response.status_code == 200
    body = response.json()
    assert body["aiEnrichmentStatus"] == "failed"
    assert body["aiEnrichment"]["status"] == "failed"
    assert body["aiEnrichment"]["optedIn"] is True
    assert body["summary"]["issueCount"] == 2
    assert len(body["validatedIssues"]) == 2
    assert len(body["deterministicFindings"]) == 1


def test_langgraph_output_attempting_to_overwrite_deterministic_summary_is_rejected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Output validation blocks any LangGraph output that alters deterministic counts or severities."""
    original_invoke = ai_workflow.invoke_devlens_workflow

    def _tamper_summary(state: DevLensAnalysisState) -> DevLensAnalysisState:
        result = original_invoke(state)
        tampered = copy.deepcopy(result)
        tampered["deterministic_findings"]["summary"] = result[
            "deterministic_findings"
        ]["summary"].model_copy(update={"issue_count": 999})
        return tampered

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _tamper_summary)

    with TestClient(app) as client:
        response = client.post(
            "/api/v1/analyze", json=_unified_payload(include_ai=True)
        )

    assert response.status_code == 200
    body = response.json()
    assert body["aiEnrichmentStatus"] == "failed"
    assert body["aiEnrichment"]["status"] == "failed"
    assert body["summary"]["issueCount"] == 2


def test_graph_exception_never_leaks_credentials_in_response_or_logs(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Graph exceptions preserve deterministic response and emit no secrets in responses or logs."""

    def _crash(_state: object) -> object:
        raise RuntimeError(
            "Internal failure Bearer superSecretLeak999 for alice@leak.example"
        )

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _crash)

    with caplog.at_level(logging.WARNING, logger="devlens.analysis"):
        with TestClient(app) as client:
            response = client.post(
                "/api/v1/analyze", json=_unified_payload(include_ai=True)
            )

    assert response.status_code == 200
    body = response.json()
    assert body["aiEnrichmentStatus"] == "failed"
    assert "superSecretLeak999" not in response.text
    assert "alice@leak.example" not in response.text
    for record in caplog.records:
        assert "superSecretLeak999" not in record.getMessage()
        assert "alice@leak.example" not in record.getMessage()
    assert body["summary"]["issueCount"] == 2


def test_missing_optional_domains_and_bounded_context_supported_with_ai_opt_in() -> None:
    """JS-only, Network-only, Performance-only, and bounded inputs execute cleanly with includeAi=True."""
    js_only = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "includeAi": True,
        "issues": [_sample_js_issue()],
    }
    net_only = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "includeAi": True,
        "networkRequests": _sample_network_events_payload()["requests"],
    }
    perf_only = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "includeAi": True,
        "performance": _sample_performance_payload(),
    }

    with TestClient(app) as client:
        for req_json in (js_only, net_only, perf_only):
            resp = client.post("/api/v1/analyze", json=req_json)
            assert resp.status_code == 200
            body = resp.json()
            assert body["aiEnrichmentStatus"] == "unavailable"
            assert body["aiEnrichment"]["status"] == "unavailable"
            assert body["aiEnrichment"]["sanitizedContextApplied"] is True

    # Also verify direct service call enforces custom tight AIContextLimits cleanly
    req = UnifiedAnalysisRequest.model_validate(_unified_payload(include_ai=True, with_secrets=True))
    from app.services.analysis import _build_deterministic_baseline

    baseline = _build_deterministic_baseline(req)
    status_val, enrichment, _ = ai_service.run_langgraph_enrichment(
        req,
        baseline,
        context_limits=AIContextLimits(
            max_text_length=80,
            max_issue_count=1,
            max_stack_trace_length=100,
            max_evidence_items=1,
            max_resource_records=1,
            max_total_context_bytes=4000,
        ),
    )
    assert status_val == "unavailable"
    assert enrichment.context_metadata is not None
    assert enrichment.context_metadata.was_truncated is True
    assert enrichment.context_metadata.serialized_size_bytes <= 4000
