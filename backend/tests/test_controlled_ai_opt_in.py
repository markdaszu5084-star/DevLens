"""Stage 8.4.3 tests verifying explicit, privacy-gated AI opt-in control."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.ai.state import DevLensAnalysisState
from app.main import app
from app.schemas import UnifiedAnalysisRequest, UnifiedAnalysisResponse
from tests.test_endpoints import (
    _sample_js_events_payload,
    _sample_network_events_payload,
)
from tests.test_schemas import (
    _sample_js_issue,
    _sample_network_issue,
    _sample_performance_payload,
)


def _sample_analyze_body(
    *,
    include_ai: object = None,
    include_secrets: bool = False,
) -> dict[str, object]:
    js_issue = _sample_js_issue()
    if include_secrets:
        js_issue["message"] = (
            "Failed for alice@secret.example with Bearer secretBearerTok99 and password=mySecretPass"
        )
        js_issue["metadata"]["stack"] = (  # type: ignore[index]
            "TypeError: fail\n    at C:\\Users\\AlicePrivate\\repo\\src\\main.js:42:8"
        )
    payload: dict[str, object] = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "explanationMode": "developer",
        "issues": [js_issue, _sample_network_issue()],
        "javascriptErrors": _sample_js_events_payload()["events"],
        "networkRequests": _sample_network_events_payload()["requests"],
        "performance": _sample_performance_payload(),
    }
    if include_ai is not None:
        payload["includeAi"] = include_ai
    return payload


def test_default_request_disables_ai_and_never_invokes_langgraph(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Requests omitting includeAi default to False and never enter LangGraph or adapter."""
    req = UnifiedAnalysisRequest.model_validate(_sample_analyze_body())
    assert req.include_ai is False

    adapter_calls = 0
    workflow_calls = 0

    def _forbid_adapter(*_args: object, **_kwargs: object) -> object:
        nonlocal adapter_calls
        adapter_calls += 1
        raise AssertionError("Adapter must not run when includeAi=false.")

    def _forbid_workflow(*_args: object, **_kwargs: object) -> object:
        nonlocal workflow_calls
        workflow_calls += 1
        raise AssertionError("LangGraph workflow must not run when includeAi=false.")

    monkeypatch.setattr("app.ai.adapter.adapt_unified_analysis_to_state", _forbid_adapter)
    monkeypatch.setattr("app.ai.workflow.invoke_devlens_workflow", _forbid_workflow)

    with TestClient(app) as client:
        response = client.post("/api/v1/analyze", json=_sample_analyze_body())

    assert response.status_code == 200
    body = response.json()
    assert adapter_calls == 0
    assert workflow_calls == 0
    assert body["aiEnrichmentStatus"] == "not-configured"
    assert body["aiEnrichment"]["status"] == "disabled"
    assert body["aiEnrichment"]["optedIn"] is False
    assert body["aiEnrichment"]["providerConfigured"] is False
    assert body["aiEnrichment"]["sanitizedContextApplied"] is False
    assert body["summary"]["issueCount"] == 2


@pytest.mark.parametrize("bad_include_ai", ["true", "false", 1, 0, "yes", []])
def test_invalid_include_ai_values_rejected_strictly(bad_include_ai: object) -> None:
    """Non-boolean values for includeAi fail strict validation with 422 / ValidationError."""
    payload = _sample_analyze_body(include_ai=bad_include_ai)
    with pytest.raises(ValidationError):
        UnifiedAnalysisRequest.model_validate(payload)

    with TestClient(app) as client:
        response = client.post("/api/v1/analyze", json=payload)

    assert response.status_code == 422


def test_explicit_opt_in_sanitizes_before_langgraph_and_preserves_deterministic_results(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """includeAi=True gates workflow behind privacy redaction/bounding without altering deterministic output."""
    from app.ai import workflow as real_workflow

    captured_workflow_states: list[DevLensAnalysisState] = []
    original_invoke = real_workflow.invoke_devlens_workflow

    def _spy_invoke(payload_state: DevLensAnalysisState) -> DevLensAnalysisState:
        captured_workflow_states.append(payload_state)
        return original_invoke(payload_state)

    monkeypatch.setattr("app.ai.workflow.invoke_devlens_workflow", _spy_invoke)

    opt_out_body = _sample_analyze_body(include_ai=False, include_secrets=True)
    opt_in_body = _sample_analyze_body(include_ai=True, include_secrets=True)

    with TestClient(app) as client:
        res_off = client.post("/api/v1/analyze", json=opt_out_body)
        res_on = client.post("/api/v1/analyze", json=opt_in_body)

    assert res_off.status_code == 200
    assert res_on.status_code == 200

    off_json = res_off.json()
    on_json = res_on.json()

    # LangGraph invoked once (only for opt-in) with redacted, bounded sanitized_context
    assert len(captured_workflow_states) == 1
    passed_sanitized = captured_workflow_states[0]["sanitized_context"]
    assert passed_sanitized["redaction_applied"] is True
    assert passed_sanitized["redacted_fields_count"] >= 2
    assert len(passed_sanitized["redaction_categories"]) >= 3
    serialized_sanitized = json.dumps(passed_sanitized, default=str)
    for secret in ("alice@secret.example", "secretBearerTok99", "mySecretPass", "AlicePrivate"):
        assert secret not in serialized_sanitized

    # Deterministic fields remain identical across AI off vs AI on
    assert on_json["summary"] == off_json["summary"]
    assert on_json["validatedIssues"] == off_json["validatedIssues"]
    assert on_json["deterministicFindings"] == off_json["deterministicFindings"]

    # Opt-in response distinguishes unavailable external provider cleanly with safe metadata
    assert on_json["aiEnrichmentStatus"] == "unavailable"
    enrichment = on_json["aiEnrichment"]
    assert enrichment["status"] == "unavailable"
    assert enrichment["optedIn"] is True
    assert enrichment["providerConfigured"] is False
    assert enrichment["sanitizedContextApplied"] is True
    assert enrichment["contextMetadata"]["redactedFieldsCount"] >= 2
    assert enrichment["contextMetadata"]["serializedSizeBytes"] > 0
    for secret in ("alice@secret.example", "secretBearerTok99", "mySecretPass", "AlicePrivate"):
        assert secret not in json.dumps(enrichment)


def test_ai_pipeline_failure_never_breaks_deterministic_results(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """If the opt-in LangGraph step raises, deterministic analysis still succeeds safely."""

    def _broken_workflow(_state: object) -> object:
        raise RuntimeError("Simulated AI runtime error with secret-path")

    monkeypatch.setattr("app.ai.workflow.invoke_devlens_workflow", _broken_workflow)

    with TestClient(app) as client:
        response = client.post(
            "/api/v1/analyze",
            json=_sample_analyze_body(include_ai=True),
        )

    assert response.status_code == 200
    body = response.json()
    assert body["aiEnrichmentStatus"] == "failed"
    assert body["aiEnrichment"]["status"] == "failed"
    assert body["aiEnrichment"]["optedIn"] is True
    assert "secret-path" not in body["aiEnrichment"]["message"]
    assert body["summary"]["issueCount"] == 2
    assert len(body["validatedIssues"]) == 2
    assert len(body["deterministicFindings"]) == 1


def test_response_contract_supports_all_lifecycle_statuses() -> None:
    """UnifiedAnalysisResponse accepts disabled, pending, successful, unavailable, failed, and legacy statuses."""
    base = UnifiedAnalysisRequest.model_validate(_sample_analyze_body())
    for status_val in ("disabled", "pending", "successful", "unavailable", "failed"):
        resp = UnifiedAnalysisResponse.model_validate(
            {
                "contractVersion": "1.0.0",
                "requestId": "anl-test-status",
                "generatedAt": 1700000020000,
                "analysisMode": "local-first-validation",
                "aiEnrichmentStatus": status_val,
                "aiEnrichment": {
                    "status": status_val,
                    "optedIn": status_val != "disabled",
                    "providerConfigured": status_val == "successful",
                    "sanitizedContextApplied": status_val != "disabled",
                    "message": f"State {status_val}",
                },
                "pageUrl": base.page_url,
                "explanationMode": "developer",
                "summary": {
                    "issueCount": 0,
                    "javascriptErrorCount": 0,
                    "networkRequestCount": 0,
                    "failedNetworkCount": 0,
                    "performanceFindingCount": 0,
                    "issueSeverityCounts": {"critical": 0, "high": 0, "medium": 0, "low": 0},
                    "overallPerformanceAssessment": None,
                },
            }
        )
        assert resp.ai_enrichment.status == status_val
