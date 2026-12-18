"""Stage 8.5.5 comprehensive integration tests for FastAPI -> LangGraph -> Gemini -> fallback."""

from __future__ import annotations

import copy
import json
import logging
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx2
import pytest
from fastapi.testclient import TestClient
from google.genai import errors as genai_errors

from app.ai import workflow as ai_workflow
from app.ai.state import DevLensAnalysisState
from app.core.config import get_settings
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


def _enable_gemini_env(
    monkeypatch: pytest.MonkeyPatch,
    *,
    api_key: str = "AIzaStage855IntegrationDummyKey12345",
    model: str = "gemini-4-hydrogen",
    timeout_seconds: str = "12",
    max_retries: str = "2",
) -> None:
    monkeypatch.setenv("GEMINI_ENABLED", "true")
    monkeypatch.setenv("GEMINI_API_KEY", api_key)
    monkeypatch.setenv("GEMINI_MODEL", model)
    monkeypatch.setenv("GEMINI_TIMEOUT_SECONDS", timeout_seconds)
    monkeypatch.setenv("GEMINI_MAX_RETRIES", max_retries)
    get_settings.cache_clear()


def _valid_multi_domain_structured_response() -> dict[str, Any]:
    return {
        "issue_explanation": (
            "JavaScript TypeError (err-1), failed GET /orders (HTTP 500 on req-1), "
            "and poor LCP (4.16 s on cwv:lcp) were observed together in this session."
        ),
        "beginner_explanation": (
            "A page script threw an error while the orders endpoint failed with a server error, "
            "and the main page content loaded slowly."
        ),
        "technical_explanation": (
            "Confirmed observations: TypeError in main.js (err-1, 3 occurrences), "
            "HTTP 500 on GET /orders (req-1), and LCP 4160 ms (cwv:lcp). INP has 0 samples."
        ),
        "root_cause_hypotheses": [
            {
                "classification": "hypothesis",
                "title": "Failed /orders response may leave expected object null in main.js",
                "hypothesis": (
                    "If main.js reads properties from the /orders payload without checking HTTP status, "
                    "a 500 response could trigger TypeError."
                ),
                "confirmed_facts": [
                    "GET https://api.example.com/orders returned HTTP 500 (req-1).",
                    "TypeError occurred 3 times in main.js (err-1).",
                ],
                "supporting_evidence_refs": [
                    {
                        "ref_id": "err-1",
                        "source_type": "issue",
                        "domain": "javascript",
                        "observation_summary": "TypeError in main.js (3 occurrences).",
                    },
                    {
                        "ref_id": "req-1",
                        "source_type": "network-request",
                        "domain": "network",
                        "observation_summary": "GET /orders failed with HTTP 500.",
                    },
                ],
                "confidence": "medium",
                "uncertainty_notes": [
                    "Response payload details and backend stack traces are unavailable."
                ],
            }
        ],
        "supporting_evidence": [
            {
                "ref_id": "err-1",
                "source_type": "issue",
                "domain": "javascript",
                "observation_summary": "TypeError in main.js.",
            },
            {
                "ref_id": "req-1",
                "source_type": "network-request",
                "domain": "network",
                "observation_summary": "HTTP 500 on GET /orders.",
            },
            {
                "ref_id": "cwv:lcp",
                "source_type": "performance-finding",
                "domain": "performance",
                "observation_summary": "Observed LCP reached 4.16 s (4160 ms).",
            },
        ],
        "recommended_actions": [
            {
                "priority": "high",
                "title": "Inspect /orders server handler and add response guards",
                "description": (
                    "Investigate server logs for GET /orders HTTP 500 errors and verify main.js checks "
                    "response status before dereferencing fields."
                ),
                "related_domain": "cross-domain",
                "supporting_evidence_refs": [
                    {
                        "ref_id": "req-1",
                        "source_type": "network-request",
                        "domain": "network",
                        "observation_summary": "HTTP 500 on GET /orders.",
                    },
                    {
                        "ref_id": "err-1",
                        "source_type": "issue",
                        "domain": "javascript",
                        "observation_summary": "TypeError in main.js.",
                    },
                ],
                "suggested_debugging_action": (
                    "Reproduce GET /orders in DevTools Network panel and inspect null guards at main.js:42."
                ),
                "verification_step": "Verify /orders returns 200 and no TypeError is logged.",
            }
        ],
        "confidence": "medium",
        "limitations": [
            "Client-side session telemetry only; INP interaction timing is unavailable."
        ],
    }


def _full_payload(*, include_ai: bool, with_secrets: bool = True) -> dict[str, Any]:
    js_issue = _sample_js_issue()
    net_issue = _sample_network_issue()
    if with_secrets:
        js_issue["message"] = (
            "Cannot read total for alice@stage855.example Bearer secret_bearer_855 "
            'and "api_key":"secret_json_key_855"'
        )
        js_issue["recommendation"] = "Verify cookie=secret_cookie_855"
        js_issue["metadata"]["stack"] = (  # type: ignore[index]
            "TypeError: Cannot read total\n"
            "    at C:\\Users\\PrivateStage855\\dev\\app\\main.js:42:8"
        )
        net_issue["metadata"]["errorReason"] = "x-api-key=secret_header_855"  # type: ignore[index]

    return {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "explanationMode": "developer",
        "includeAi": include_ai,
        "issues": [js_issue, net_issue],
        "javascriptErrors": _sample_js_events_payload()["events"],
        "networkRequests": _sample_network_events_payload()["requests"],
        "performance": _sample_performance_payload(),
    }


def _install_mock_genai_client(
    monkeypatch: pytest.MonkeyPatch,
    handler: Any,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    init_calls: list[dict[str, Any]] = []
    create_calls: list[dict[str, Any]] = []

    class _MockClient:
        def __init__(self, **kwargs: Any) -> None:
            init_calls.append(kwargs)
            self.aio = SimpleNamespace(
                interactions=SimpleNamespace(create=self._create)
            )

        async def _create(self, **kwargs: Any) -> Any:
            create_calls.append(kwargs)
            res = handler(attempt=len(create_calls), kwargs=kwargs)
            if isinstance(res, BaseException):
                raise res
            return res

        def close(self) -> None:
            return None

    monkeypatch.setattr("google.genai.Client", _MockClient)
    return init_calls, create_calls


def test_integration_scenario_1_and_2_ai_disabled_and_not_configured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Scenarios 1 & 2: AI disabled skips LangGraph & Gemini; unconfigured skips Gemini safely."""
    init_calls, create_calls = _install_mock_genai_client(
        monkeypatch,
        lambda **_: AssertionError("Gemini must not be called when disabled/unconfigured"),
    )

    # Scenario 1: AI disabled (includeAi=False)
    with TestClient(app) as client:
        res_disabled = client.post(
            "/api/v1/analyze", json=_full_payload(include_ai=False)
        )
        # Scenario 2: AI opted in, but GEMINI_ENABLED=false / unconfigured
        res_unconfigured = client.post(
            "/api/v1/analyze", json=_full_payload(include_ai=True)
        )

    assert len(init_calls) == 0
    assert len(create_calls) == 0

    assert res_disabled.status_code == 200
    body_dis = res_disabled.json()
    assert body_dis["aiEnrichmentStatus"] == "not-configured"
    assert body_dis["aiEnrichment"]["status"] == "disabled"
    assert body_dis["aiEnrichment"]["reasonCode"] == "disabled"
    assert body_dis["summary"]["issueCount"] == 2

    assert res_unconfigured.status_code == 200
    body_unc = res_unconfigured.json()
    assert body_unc["aiEnrichmentStatus"] == "unavailable"
    assert body_unc["aiEnrichment"]["status"] == "unavailable"
    assert body_unc["aiEnrichment"]["reasonCode"] == "provider-not-configured"
    assert body_unc["aiEnrichment"]["providerConfigured"] is False
    assert body_unc["aiEnrichment"]["sanitizedContextApplied"] is True
    assert body_unc["summary"] == body_dis["summary"]
    assert body_unc["validatedIssues"] == body_dis["validatedIssues"]
    assert body_unc["deterministicFindings"] == body_dis["deterministicFindings"]


def test_integration_scenario_3_4_10_ai_enabled_langgraph_to_valid_structured_gemini(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Scenarios 3, 4 & 10: sanitized bounded context flows through LangGraph into Gemini and validates cleanly."""
    secret_key = "AIzaStage855SuperSecretIntegrationKey"
    _enable_gemini_env(monkeypatch, api_key=secret_key, model="gemini-4-hydrogen")

    langgraph_states: list[DevLensAnalysisState] = []
    original_invoke = ai_workflow.invoke_devlens_workflow

    def _spy_workflow(state: DevLensAnalysisState) -> DevLensAnalysisState:
        langgraph_states.append(copy.deepcopy(state))
        return original_invoke(state)

    monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _spy_workflow)

    init_calls, create_calls = _install_mock_genai_client(
        monkeypatch,
        lambda **_: SimpleNamespace(
            id="inter_int_1",
            status="completed",
            output_text=json.dumps(_valid_multi_domain_structured_response()),
            errors=None,
            usage=SimpleNamespace(
                total_input_tokens=420, total_output_tokens=210, total_tokens=630
            ),
        ),
    )

    payload = _full_payload(include_ai=True, with_secrets=True)
    with caplog.at_level(logging.DEBUG):
        with TestClient(app) as client:
            off_resp = client.post(
                "/api/v1/analyze", json=_full_payload(include_ai=False, with_secrets=True)
            )
            on_resp = client.post("/api/v1/analyze", json=payload)

    assert off_resp.status_code == 200
    assert on_resp.status_code == 200
    assert len(langgraph_states) == 1
    assert len(init_calls) == 1
    assert len(create_calls) == 1

    # Verify privacy & context bounding entering LangGraph AND Gemini prompt
    graph_blob = json.dumps(langgraph_states[0], default=str)
    prompt_blob = create_calls[0]["input"]
    for forbidden in (
        "alice@stage855.example",
        "secret_bearer_855",
        "secret_json_key_855",
        "secret_cookie_855",
        "PrivateStage855",
        "secret_header_855",
        secret_key,
    ):
        assert forbidden not in graph_blob
        assert forbidden not in prompt_blob

    sc = langgraph_states[0]["sanitized_context"]
    assert sc["redaction_applied"] is True
    assert sc["truncation_metadata"]["serialized_size_bytes"] <= 32768
    assert create_calls[0]["store"] is False
    assert create_calls[0]["response_format"]["mime_type"] == "application/json"

    # Verify multi-domain deterministic integrity preserved verbatim
    off_json = off_resp.json()
    on_json = on_resp.json()
    assert on_json["summary"] == off_json["summary"]
    assert on_json["validatedIssues"] == off_json["validatedIssues"]
    assert on_json["deterministicFindings"] == off_json["deterministicFindings"]
    assert on_json["summary"]["issueSeverityCounts"] == {
        "critical": 0,
        "high": 2,
        "medium": 0,
        "low": 0,
    }
    assert on_json["summary"]["failedNetworkCount"] == 3
    assert on_json["summary"]["performanceFindingCount"] == 1

    # Verify AI enrichment separated & qualitative confidence only
    assert on_json["aiEnrichmentStatus"] == "successful"
    enrichment = on_json["aiEnrichment"]
    assert enrichment["deterministicStatus"] == "completed"
    assert enrichment["status"] == "successful"
    assert enrichment["providerConfigured"] is True
    assert enrichment["sanitizedContextApplied"] is True
    assert "err-1" in enrichment["executiveSummary"]
    assert len(enrichment["hypotheses"]) == 1
    hyp = enrichment["hypotheses"][0]
    assert hyp["confidence"] in ("high", "medium", "low")
    assert secret_key not in on_resp.text
    assert secret_key not in caplog.text


def test_integration_scenario_5_invalid_and_fabricated_gemini_response_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Scenario 5: malformed JSON or fabricated evidence fails validation safely without retrying."""
    _enable_gemini_env(monkeypatch, max_retries="2")

    fabricated = _valid_multi_domain_structured_response()
    fabricated["supporting_evidence"].append(
        {
            "ref_id": "invented-error-999",
            "source_type": "issue",
            "domain": "javascript",
            "observation_summary": "Fabricated error.",
        }
    )

    for bad_text in ("{not-json", json.dumps(fabricated)):
        _, create_calls = _install_mock_genai_client(
            monkeypatch,
            lambda bad=bad_text, **_: SimpleNamespace(
                id="inter_bad", status="completed", output_text=bad, errors=None
            ),
        )
        with TestClient(app) as client:
            resp = client.post(
                "/api/v1/analyze", json=_full_payload(include_ai=True, with_secrets=False)
            )

        assert resp.status_code == 200
        assert len(create_calls) == 1  # No duplicate token burn on invalid structured output
        body = resp.json()
        assert body["aiEnrichmentStatus"] == "failed"
        assert body["aiEnrichment"]["status"] == "failed"
        assert body["aiEnrichment"]["reasonCode"] == "provider-error"
        assert body["aiEnrichment"]["hypotheses"] == []
        assert body["aiEnrichment"]["executiveSummary"] is None
        assert body["aiEnrichment"]["sanitizedContextApplied"] is True
        assert body["summary"]["issueCount"] == 2
        assert len(body["validatedIssues"]) == 2
        assert len(body["deterministicFindings"]) == 1


def test_integration_scenario_6_7_8_9_timeout_quota_auth_and_unavailable_fallbacks(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Scenarios 6, 7, 8 & 9: timeouts, 429 rate-limit/quota, 401 auth, and 503 unavailable fallbacks."""
    secret_key = "AIzaStage855ErrorLeakTestSecret999"
    _enable_gemini_env(monkeypatch, api_key=secret_key, max_retries="1")

    # Speed up retry sleeps during full end-to-end tests
    async def _fast_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr("asyncio.sleep", _fast_sleep)

    off_req_payload = _full_payload(include_ai=False, with_secrets=False)
    with TestClient(app) as client:
        baseline_body = client.post("/api/v1/analyze", json=off_req_payload).json()

    # Scenario 7a: transient 429 rate limit recovers on retry cleanly end-to-end
    def _transient_429(attempt: int, **_: Any) -> Any:
        if attempt == 1:
            return genai_errors.ClientError(
                429,
                {
                    "error": {
                        "code": 429,
                        "status": "RESOURCE_EXHAUSTED",
                        "message": "Requests per minute limit reached",
                    }
                },
                response=SimpleNamespace(headers={"Retry-After": "0.1"}),  # type: ignore[arg-type]
            )
        return SimpleNamespace(
            id="inter_rl_ok",
            status="completed",
            output_text=json.dumps(_valid_multi_domain_structured_response()),
            errors=None,
        )

    _, rl_calls = _install_mock_genai_client(monkeypatch, _transient_429)
    with TestClient(app) as client:
        rl_ok_resp = client.post(
            "/api/v1/analyze", json=_full_payload(include_ai=True, with_secrets=False)
        )
    assert rl_ok_resp.status_code == 200
    assert len(rl_calls) == 2
    assert rl_ok_resp.json()["aiEnrichmentStatus"] == "successful"

    # Scenarios 6, 7b, 8, 9 -> controlled fallbacks
    failure_cases: list[tuple[Any, int, str, str, bool]] = [
        # Scenario 6: timeout retries up to max_retries (1+1=2 attempts)
        (httpx2.ReadTimeout("timed out"), 2, "failed", "provider-timeout", True),
        # Scenario 7b: permanent quota exhaustion -> ZERO retries (1 attempt)
        (
            genai_errors.ClientError(
                429,
                {
                    "error": {
                        "code": 429,
                        "status": "RESOURCE_EXHAUSTED",
                        "message": "Exceeded your daily quota on free tier billing plan.",
                    }
                },
            ),
            1,
            "failed",
            "provider-rate-limited",
            False,
        ),
        # Scenario 8: authentication failure -> ZERO retries (1 attempt)
        (
            genai_errors.ClientError(
                401,
                {
                    "error": {
                        "code": 401,
                        "status": "UNAUTHENTICATED",
                        "message": f"Invalid key ?key={secret_key}",
                    }
                },
            ),
            1,
            "failed",
            "provider-error",
            False,
        ),
        # Scenario 9: provider unavailable (503) retries bounded then falls back
        (
            genai_errors.ServerError(
                503,
                {"error": {"code": 503, "status": "UNAVAILABLE", "message": "Overloaded"}},
            ),
            2,
            "unavailable",
            "provider-unavailable",
            True,
        ),
    ]

    for exc, expected_calls, exp_status, exp_reason, exp_retryable in failure_cases:
        _, calls = _install_mock_genai_client(monkeypatch, lambda _e=exc, **_: _e)
        with caplog.at_level(logging.WARNING):
            with TestClient(app) as client:
                resp = client.post(
                    "/api/v1/analyze",
                    json=_full_payload(include_ai=True, with_secrets=False),
                )

        assert resp.status_code == 200
        assert len(calls) == expected_calls
        assert secret_key not in resp.text
        assert secret_key not in caplog.text

        body = resp.json()
        assert body["aiEnrichmentStatus"] == exp_status
        assert body["aiEnrichment"]["status"] == exp_status
        assert body["aiEnrichment"]["reasonCode"] == exp_reason
        assert body["aiEnrichment"]["retryable"] is exp_retryable
        assert body["aiEnrichment"]["hypotheses"] == []
        assert body["aiEnrichment"]["executiveSummary"] is None
        assert body["summary"] == baseline_body["summary"]
        assert body["validatedIssues"] == baseline_body["validatedIssues"]
        assert body["deterministicFindings"] == baseline_body["deterministicFindings"]


def test_integration_scenario_11_missing_domains_forbid_fabricated_findings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Scenario 11: JS-only payload blocks fabricated network/performance findings and allows grounded output."""
    _enable_gemini_env(monkeypatch, max_retries="0")

    js_only_payload = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "explanationMode": "beginner",
        "includeAi": True,
        "issues": [_sample_js_issue()],
        "javascriptErrors": _sample_js_events_payload()["events"],
    }

    # 1. Attempting to cite missing network/performance IDs is rejected -> safe fallback
    _install_mock_genai_client(
        monkeypatch,
        lambda **_: SimpleNamespace(
            id="inter_bad_domain",
            status="completed",
            output_text=json.dumps(_valid_multi_domain_structured_response()),
            errors=None,
        ),
    )
    with TestClient(app) as client:
        bad_resp = client.post("/api/v1/analyze", json=js_only_payload)

    assert bad_resp.status_code == 200
    bad_body = bad_resp.json()
    assert bad_body["aiEnrichmentStatus"] == "failed"
    assert bad_body["aiEnrichment"]["reasonCode"] == "provider-error"
    assert bad_body["aiEnrichment"]["hypotheses"] == []
    assert bad_body["summary"]["networkRequestCount"] == 0
    assert bad_body["summary"]["performanceFindingCount"] == 0

    # 2. Properly JS-grounded structured response succeeds cleanly with missing domains noted
    js_only_structured = {
        "issue_explanation": "A TypeError was recorded in main.js (err-1) across 3 occurrences.",
        "beginner_explanation": "A script on the page encountered an unexpected null value.",
        "technical_explanation": "TypeError at main.js:42:8 recorded in err-1.",
        "root_cause_hypotheses": [
            {
                "classification": "hypothesis",
                "title": "Missing null check before property read in main.js",
                "hypothesis": "An object passed to main.js line 42 may be null under certain state transitions.",
                "confirmed_facts": ["TypeError recorded at main.js line 42 (err-1)."],
                "supporting_evidence_refs": [
                    {
                        "ref_id": "err-1",
                        "source_type": "issue",
                        "domain": "javascript",
                        "observation_summary": "TypeError in main.js (3 occurrences).",
                    }
                ],
                "confidence": "medium",
                "uncertainty_notes": ["Network and performance telemetry were not supplied."],
            }
        ],
        "supporting_evidence": [
            {
                "ref_id": "err-1",
                "source_type": "issue",
                "domain": "javascript",
                "observation_summary": "TypeError in main.js.",
            }
        ],
        "recommended_actions": [],
        "confidence": "medium",
        "limitations": ["No network or performance telemetry provided in this payload."],
    }
    _install_mock_genai_client(
        monkeypatch,
        lambda **_: SimpleNamespace(
            id="inter_js_ok",
            status="completed",
            output_text=json.dumps(js_only_structured),
            errors=None,
        ),
    )
    with TestClient(app) as client:
        ok_resp = client.post("/api/v1/analyze", json=js_only_payload)

    assert ok_resp.status_code == 200
    ok_body = ok_resp.json()
    assert ok_body["aiEnrichmentStatus"] == "successful"
    assert ok_body["aiEnrichment"]["status"] == "successful"
    assert ok_body["summary"]["javascriptErrorCount"] == 2
    assert ok_body["summary"]["networkRequestCount"] == 0
    assert ok_body["summary"]["performanceFindingCount"] == 0


def test_security_backend_only_gemini_key_boundary() -> None:
    """Extension environment config holds zero Gemini secrets."""
    repo_root = Path(__file__).resolve().parents[2]
    ext_env = (repo_root / "extension" / ".env.example").read_text(encoding="utf-8")
    assert "GEMINI" not in ext_env.upper()
    assert "API_KEY" not in ext_env.upper()
