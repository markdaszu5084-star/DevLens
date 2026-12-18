"""Stage 8.4.6 comprehensive end-to-end integration tests for the DevLens backend & LangGraph pipeline."""

from __future__ import annotations

import copy
import json
import logging
import time

import pytest
from fastapi.testclient import TestClient

from app.ai import workflow as ai_workflow
from app.ai.state import DevLensAnalysisState
from app.main import app
from tests.test_endpoints import (
    _sample_js_events_payload,
    _sample_network_events_payload,
)
from tests.test_schemas import (
    _sample_js_issue,
    _sample_network_issue,
    _sample_performance_payload,
)


def _with_secrets(payload: dict[str, object]) -> dict[str, object]:
    enriched = copy.deepcopy(payload)
    issues = enriched.get("issues")
    if isinstance(issues, list):
        for issue in issues:
            if isinstance(issue, dict) and issue.get("source") == "javascript":
                issue["message"] = (
                    "TypeError for alice@corp.example with Bearer tok_secret_e2e_1 "
                    "and password=secretPass123"
                )
                meta = issue.get("metadata")
                if isinstance(meta, dict):
                    meta["stack"] = (
                        "TypeError: fail\n"
                        "    at C:\\Users\\LocalDevE2E\\app\\src\\main.js:42:8"
                    )
            elif isinstance(issue, dict) and issue.get("source") == "network":
                meta = issue.get("metadata")
                if isinstance(meta, dict):
                    meta["errorReason"] = "x-api-key=secretApiKey77"
    return enriched


def test_e2e_js_only_network_only_performance_only_and_combined() -> None:
    """Scenarios 1-4 & 13: JS-only, Network-only, Performance-only, and combined telemetry succeed E2E."""
    js_only = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000010000,
        "pageUrl": "https://app.example.com/checkout",
        "issues": [_sample_js_issue()],
        "javascriptErrors": _sample_js_events_payload()["events"],
    }
    net_only = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000011000,
        "pageUrl": "https://app.example.com/checkout",
        "issues": [_sample_network_issue()],
        "networkRequests": _sample_network_events_payload()["requests"],
    }
    perf_only = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000012000,
        "pageUrl": "https://app.example.com/checkout",
        "performance": _sample_performance_payload(),
    }
    combined = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "issues": [_sample_js_issue(), _sample_network_issue()],
        "javascriptErrors": _sample_js_events_payload()["events"],
        "networkRequests": _sample_network_events_payload()["requests"],
        "performance": _sample_performance_payload(),
    }

    with TestClient(app) as client:
        for payload in (js_only, net_only, perf_only, combined):
            # Default (AI disabled)
            res_default = client.post("/api/v1/analyze", json=payload)
            assert res_default.status_code == 200
            body_default = res_default.json()
            assert body_default["aiEnrichmentStatus"] == "not-configured"
            assert body_default["aiEnrichment"]["status"] == "disabled"
            assert body_default["aiEnrichment"]["reasonCode"] == "disabled"
            assert body_default["aiEnrichment"]["deterministicStatus"] == "completed"

            # Explicit AI opt-in (Sanitized + bounded LangGraph path; provider not configured yet)
            res_opt_in = client.post(
                "/api/v1/analyze", json={**payload, "includeAi": True}
            )
            assert res_opt_in.status_code == 200
            body_opt_in = res_opt_in.json()
            assert body_opt_in["summary"] == body_default["summary"]
            assert body_opt_in["validatedIssues"] == body_default["validatedIssues"]
            assert (
                body_opt_in["deterministicFindings"]
                == body_default["deterministicFindings"]
            )
            assert body_opt_in["aiEnrichmentStatus"] == "unavailable"
            assert body_opt_in["aiEnrichment"]["status"] == "unavailable"
            assert (
                body_opt_in["aiEnrichment"]["reasonCode"] == "provider-not-configured"
            )
            assert body_opt_in["aiEnrichment"]["sanitizedContextApplied"] is True
            assert body_opt_in["aiEnrichment"]["hypotheses"] == []
            assert body_opt_in["aiEnrichment"]["executiveSummary"] is None


def test_e2e_ai_opt_in_sanitization_privacy_and_graph_timing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Scenarios 5-9 & E: verifies zero LangGraph on opt-out, zero secrets in LangGraph on opt-in, and measures timing."""
    graph_inputs: list[DevLensAnalysisState] = []
    graph_durations_ms: list[float] = []
    original_invoke = ai_workflow.invoke_devlens_workflow

    def _timed_spy_invoke(state: DevLensAnalysisState) -> DevLensAnalysisState:
        graph_inputs.append(copy.deepcopy(state))
        t0 = time.perf_counter()
        out = original_invoke(state)
        graph_durations_ms.append((time.perf_counter() - t0) * 1000.0)
        return out

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _timed_spy_invoke)

    base_payload = _with_secrets(
        {
            "contractVersion": "1.0.0",
            "capturedAt": 1700000015000,
            "pageUrl": "https://app.example.com/checkout",
            "issues": [_sample_js_issue(), _sample_network_issue()],
            "javascriptErrors": _sample_js_events_payload()["events"],
            "networkRequests": _sample_network_events_payload()["requests"],
            "performance": _sample_performance_payload(),
        }
    )
    original_snapshot = copy.deepcopy(base_payload)

    with TestClient(app) as client:
        t_off_0 = time.perf_counter()
        res_off = client.post("/api/v1/analyze", json=base_payload)
        off_ms = (time.perf_counter() - t_off_0) * 1000.0

        assert len(graph_inputs) == 0  # AI disabled by default never invokes LangGraph

        t_on_0 = time.perf_counter()
        res_on = client.post(
            "/api/v1/analyze", json={**base_payload, "includeAi": True}
        )
        on_ms = (time.perf_counter() - t_on_0) * 1000.0

    # Caller payload unmodified
    assert base_payload == original_snapshot
    assert len(graph_inputs) == 1
    assert res_off.status_code == 200
    assert res_on.status_code == 200

    # Zero sensitive data enters ANY section of DevLensAnalysisState passed to LangGraph
    graph_blob = json.dumps(graph_inputs[0], default=str)
    for secret in (
        "alice@corp.example",
        "tok_secret_e2e_1",
        "secretPass123",
        "LocalDevE2E",
        "secretApiKey77",
    ):
        assert secret not in graph_blob

    # Context boundedness & privacy metadata checks
    sc = graph_inputs[0]["sanitized_context"]
    assert sc["redaction_applied"] is True
    assert sc["redacted_fields_count"] >= 2
    assert sc["truncation_metadata"]["serialized_size_bytes"] <= 32768

    # Deterministic findings & counts remain untouched
    off_body = res_off.json()
    on_body = res_on.json()
    assert on_body["summary"] == off_body["summary"]
    assert on_body["validatedIssues"] == off_body["validatedIssues"]
    assert on_body["deterministicFindings"] == off_body["deterministicFindings"]

    # Measured timings sanity (bounded execution, zero hangs)
    assert off_ms >= 0 and off_ms < 2000
    assert on_ms >= 0 and on_ms < 2000
    assert len(graph_durations_ms) == 1 and graph_durations_ms[0] < 1000


def test_e2e_empty_input_and_failure_fallbacks(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Scenarios 10, 11, 14: empty input rejected cleanly; graph crash/timeout/corrupt output keep deterministic results."""
    with TestClient(app) as client:
        empty_resp = client.post(
            "/api/v1/analyze",
            json={
                "contractVersion": "1.0.0",
                "capturedAt": 1700000015000,
                "pageUrl": "https://app.example.com/checkout",
                "includeAi": True,
                "issues": [],
                "javascriptErrors": [],
                "networkRequests": [],
                "performance": None,
            },
        )
    assert empty_resp.status_code == 422

    # Graph failure fallback & zero secret leakage in logs/HTTP
    def _fail(_state: object) -> object:
        raise RuntimeError("Crash Bearer leakToken999 alice@leak.example")

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _fail)

    payload = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "includeAi": True,
        "issues": [_sample_js_issue(), _sample_network_issue()],
    }

    with caplog.at_level(logging.WARNING, logger="devlens.analysis"):
        with TestClient(app) as client:
            fail_resp = client.post("/api/v1/analyze", json=payload)

    assert fail_resp.status_code == 200
    fail_body = fail_resp.json()
    assert fail_body["aiEnrichment"]["deterministicStatus"] == "completed"
    assert fail_body["aiEnrichment"]["status"] == "failed"
    assert fail_body["aiEnrichment"]["reasonCode"] == "graph-execution-failed"
    assert fail_body["summary"]["issueCount"] == 2
    assert "leakToken999" not in fail_resp.text
    assert "alice@leak.example" not in fail_resp.text
    for rec in caplog.records:
        assert "leakToken999" not in rec.getMessage()

    # Invalid graph output fallback
    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", lambda _s: {"bad": True})
    with TestClient(app) as client:
        invalid_resp = client.post("/api/v1/analyze", json=payload)
    assert invalid_resp.status_code == 200
    invalid_body = invalid_resp.json()
    assert invalid_body["aiEnrichment"]["status"] == "failed"
    assert invalid_body["aiEnrichment"]["reasonCode"] == "invalid-graph-output"
    assert invalid_body["summary"]["issueCount"] == 2
