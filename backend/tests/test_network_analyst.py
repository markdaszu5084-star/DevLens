"""Stage 8.6.2 tests for the Network Diagnosis Analyst LangGraph agent."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from google.genai import errors as genai_errors
from pydantic import SecretStr

from app.ai import (
    GeminiDiagnosticProvider,
    ProviderErrorCategory,
    analyze_network_requests,
    build_network_analyst_context,
    create_initial_analysis_state,
    has_explicit_cors_evidence,
    invoke_network_analyst_workflow,
    network_analyst_node,
)
from app.core.config import GeminiConfig, get_settings
from app.main import app
from app.schemas import (
    Issue,
    JavaScriptErrorRecord,
    NetworkIssueMetadata,
    NetworkRequest,
    UnifiedAnalysisRequest,
)


def _make_ready_provider(
    monkeypatch: pytest.MonkeyPatch | None = None,
    *,
    handler: Any,
    api_key: str = "AIzaDummyNetAnalystSecretKey123456",
    max_retries: int = 1,
) -> tuple[GeminiDiagnosticProvider, list[dict[str, Any]]]:
    calls: list[dict[str, Any]] = []

    async def _create(**kwargs: Any) -> Any:
        calls.append(kwargs)
        result = handler(attempt=len(calls), kwargs=kwargs)
        if isinstance(result, BaseException):
            raise result
        return result

    fake_client = SimpleNamespace(
        aio=SimpleNamespace(interactions=SimpleNamespace(create=_create)),
        close=lambda: None,
    )

    async def _fast_sleep(_delay: float) -> None:
        return None

    cfg = GeminiConfig(
        enabled=True,
        api_key=SecretStr(api_key),
        model="gemini-4-hydrogen",
        timeout_seconds=10.0,
        max_retries=max_retries,
    )
    provider = GeminiDiagnosticProvider(
        config=cfg,
        client_factory=lambda **_: fake_client,
        sleep_fn=_fast_sleep,
        jitter_fn=lambda lo, _hi: lo,
    )
    if monkeypatch is not None:
        monkeypatch.setenv("GEMINI_ENABLED", "true")
        monkeypatch.setenv("GEMINI_API_KEY", api_key)
        monkeypatch.setenv("GEMINI_MODEL", "gemini-4-hydrogen")
        monkeypatch.setenv("GEMINI_MAX_RETRIES", str(max_retries))
        get_settings.cache_clear()
        monkeypatch.setattr("app.ai.provider.resolve_ai_provider", lambda config=None: provider)
    return provider, calls


def _network_request_payload(
    *,
    include_ai: bool = True,
    requests_spec: list[dict[str, Any]] | None = None,
    with_issues: bool = True,
) -> UnifiedAnalysisRequest:
    specs = requests_spec or [
        {
            "issue_id": "net-issue-1",
            "request_id": "req-1",
            "fingerprint": "net:GET:404:https://api.example.com/v1/users",
            "url": "https://api.example.com/v1/users",
            "method": "GET",
            "status_code": 404,
            "status_text": "Not Found",
            "resource_type": "fetch",
            "duration": 145,
            "success": False,
            "has_status_code": True,
            "confirmed_failure": True,
            "error_reason": None,
            "failure_subtype": None,
            "severity": "medium",
            "category": "client-error",
            "title": "GET /v1/users returned 404",
            "message": "HTTP 404 Not Found from /v1/users",
            "count": 2,
        }
    ]

    issues: list[Issue] = []
    raw_requests: list[NetworkRequest] = []
    for item in specs:
        req_id = item.get("request_id", f"req-{item.get('issue_id', '1')}")
        raw_requests.append(
            NetworkRequest(
                id=req_id,
                url=item["url"],
                method=item.get("method", "GET"),
                status_code=item["status_code"],
                status_text=item.get("status_text", ""),
                resource_type=item.get("resource_type", "fetch"),
                duration=item.get("duration", 120),
                timestamp=1700000001000,
                success=item.get("success", False),
                has_status_code=item.get("has_status_code", item["status_code"] > 0),
                confirmed_failure=item.get("confirmed_failure", True),
                error_reason=item.get("error_reason"),
            )
        )
        if with_issues and item.get("issue_id"):
            default_cat = (
                "server-error"
                if item["status_code"] >= 500
                else "client-error"
                if item["status_code"] >= 400
                else "network-failure"
            )
            issues.append(
                Issue(
                    id=item["issue_id"],
                    fingerprint=item.get("fingerprint", f"net:{req_id}"),
                    source="network",
                    category=item.get("category", default_cat),
                    title=item.get("title", f"Network issue on {item['url']}"),
                    message=item.get("message", "Network failure observed."),
                    severity=item.get("severity", "medium"),
                    timestamp=1700000001000,
                    first_seen=1700000001000,
                    last_seen=1700000005000,
                    status="open",
                    occurrence_count=item.get("count", 1),
                    metadata=NetworkIssueMetadata(
                        kind="network",
                        request_id=req_id,
                        url=item["url"],
                        method=item.get("method", "GET"),
                        status_code=item["status_code"],
                        status_text=item.get("status_text", ""),
                        resource_type=item.get("resource_type", "fetch"),
                        duration=item.get("duration", 120),
                        failure_subtype=item.get("failure_subtype"),
                        error_reason=item.get("error_reason"),
                    ),
                )
            )

    return UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        include_ai=include_ai,
        issues=issues,
        network_requests=raw_requests,
    )


def _valid_network_response(
    *,
    ref_id: str = "net-issue-1",
    source_type: str = "issue",
    summary: str = "GET request to /v1/users returned HTTP 404 Not Found.",
    beginner: str = "The page tried to load a resource or endpoint that could not be found.",
    hypothesis_title: str = "Missing API route or removed resource",
    hypothesis_text: str = "The requested endpoint path may not exist or the resource ID may have been deleted.",
    confirmed_facts: list[str] | None = None,
    observation_summary: str | None = None,
    confidence: str = "medium",
    action_title: str = "Verify endpoint path and backend route registration",
    action_desc: str = "Confirm the URL path matches the deployed backend route.",
    debugging_step: str = "Inspect the Network panel request URL and backend route handlers.",
    verification_step: str = "Replay the request and confirm HTTP 2xx is returned.",
    limitations: list[str] | None = None,
) -> str:
    obs = observation_summary or summary
    evidence_ref = {
        "ref_id": ref_id,
        "source_type": source_type,
        "domain": "network",
        "observation_summary": obs,
    }
    return json.dumps(
        {
            "issue_explanation": summary,
            "beginner_explanation": beginner,
            "technical_explanation": summary,
            "root_cause_hypotheses": [
                {
                    "classification": "hypothesis",
                    "title": hypothesis_title,
                    "hypothesis": hypothesis_text,
                    "confirmed_facts": confirmed_facts or [obs],
                    "supporting_evidence_refs": [evidence_ref],
                    "confidence": confidence,
                    "uncertainty_notes": ["Server application logs were not supplied."],
                }
            ],
            "supporting_evidence": [evidence_ref],
            "recommended_actions": [
                {
                    "priority": "high",
                    "title": action_title,
                    "description": action_desc,
                    "related_domain": "network",
                    "supporting_evidence_refs": [evidence_ref],
                    "suggested_debugging_action": debugging_step,
                    "verification_step": verification_step,
                }
            ],
            "confidence": confidence,
            "limitations": limitations or ["Server logs and response headers are not captured."],
        }
    )


def _ok_interaction(payload: str, idx: int = 1) -> SimpleNamespace:
    return SimpleNamespace(
        id=f"inter_net_{idx}",
        status="completed",
        output_text=payload,
        errors=None,
        usage=SimpleNamespace(total_input_tokens=190, total_output_tokens=95, total_tokens=285),
    )


def test_http_404_analysis_and_langgraph_node_execution() -> None:
    """1. HTTP 404 endpoint failure flows through LangGraph Network node preserving baseline."""
    provider, calls = _make_ready_provider(handler=lambda **_: _ok_interaction(_valid_network_response(), 404))
    request = _network_request_payload(include_ai=True)
    initial_state = create_initial_analysis_state(request)
    baseline_det = copy.deepcopy(initial_state["deterministic_findings"])

    final_state = invoke_network_analyst_workflow(initial_state, provider=provider)

    assert len(calls) == 1
    assert calls[0]["store"] is False
    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["network"] == "completed"
    assert final_state["specialist_statuses"]["javascript"] == "pending"
    assert final_state["specialist_statuses"]["performance"] == "pending"
    assert final_state["specialist_statuses"]["supervisor"] == "pending"
    assert "network" in final_state["execution_metadata"]["specialist_timings"]

    net_res = final_state["network_result"]
    assert net_res is not None
    assert net_res["status"] == "completed"
    assert "404" in net_res["summary"]
    assert net_res["related_issue_ids"] == ("net-issue-1",)
    assert len(net_res["likely_causes"]) == 1
    assert len(net_res["debugging_actions"]) == 1
    assert len(net_res["verification_steps"]) == 1


@pytest.mark.parametrize("status_code,status_text", [(401, "Unauthorized"), (403, "Forbidden")])
def test_http_401_and_403_auth_failures(status_code: int, status_text: str) -> None:
    """2. HTTP 401 and 403 auth/authorization failures produce grounded specialist results."""
    issue_id = f"net-issue-{status_code}"
    request = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": issue_id,
                "request_id": f"req-{status_code}",
                "fingerprint": f"net:POST:{status_code}:https://api.example.com/v1/orders",
                "url": "https://api.example.com/v1/orders",
                "method": "POST",
                "status_code": status_code,
                "status_text": status_text,
                "resource_type": "xhr",
                "duration": 95,
                "severity": "high",
                "category": "client-error",
                "title": f"POST /v1/orders returned {status_code}",
                "message": f"HTTP {status_code} {status_text} on /v1/orders",
            }
        ],
    )
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id=issue_id,
                summary=f"POST /v1/orders failed with HTTP {status_code} {status_text}.",
                hypothesis_title=f"Authentication or permission failure ({status_code})",
                hypothesis_text=(
                    "Credentials/session token may be missing or expired."
                    if status_code == 401
                    else "Authenticated caller may lack permission for this endpoint."
                ),
            ),
            status_code,
        )
    )
    final_state = invoke_network_analyst_workflow(request, provider=provider)
    net_res = final_state["network_result"]
    assert net_res is not None
    assert net_res["status"] == "completed"
    assert str(status_code) in net_res["summary"]
    assert net_res["related_issue_ids"] == (issue_id,)


def test_http_429_rate_limiting() -> None:
    """3. HTTP 429 rate limiting telemetry is handled cleanly."""
    request = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": "net-issue-429",
                "request_id": "req-429",
                "fingerprint": "net:GET:429:https://api.example.com/v1/search",
                "url": "https://api.example.com/v1/search",
                "method": "GET",
                "status_code": 429,
                "status_text": "Too Many Requests",
                "resource_type": "fetch",
                "duration": 42,
                "severity": "medium",
                "category": "client-error",
                "title": "GET /v1/search rate limited (429)",
                "message": "HTTP 429 Too Many Requests",
            }
        ],
    )
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id="net-issue-429",
                summary="GET /v1/search received HTTP 429 Too Many Requests.",
                hypothesis_title="Client request rate exceeded API limit",
                hypothesis_text="Rapid polling or unthrottled retries may be triggering server rate limits.",
            ),
            429,
        )
    )
    final_state = invoke_network_analyst_workflow(request, provider=provider)
    assert final_state["specialist_statuses"]["network"] == "completed"
    assert "429" in final_state["network_result"]["summary"]


@pytest.mark.parametrize("status_code,status_text", [(500, "Internal Server Error"), (503, "Service Unavailable")])
def test_http_500_and_503_server_failures(status_code: int, status_text: str) -> None:
    """4. HTTP 500 and 503 server failures complete with grounded recommendations."""
    issue_id = f"net-issue-{status_code}"
    request = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": issue_id,
                "request_id": f"req-{status_code}",
                "fingerprint": f"net:POST:{status_code}:https://api.example.com/v1/checkout",
                "url": "https://api.example.com/v1/checkout",
                "method": "POST",
                "status_code": status_code,
                "status_text": status_text,
                "resource_type": "fetch",
                "duration": 410,
                "severity": "critical",
                "category": "server-error",
                "title": f"POST /v1/checkout returned {status_code}",
                "message": f"HTTP {status_code} {status_text}",
            }
        ],
    )
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id=issue_id,
                summary=f"POST /v1/checkout failed with HTTP {status_code} {status_text}.",
                hypothesis_title=f"Server-side failure ({status_code})",
                hypothesis_text="Upstream service may have thrown an unhandled exception or be temporarily overloaded.",
                confidence="medium",
            ),
            status_code,
        )
    )
    final_state = invoke_network_analyst_workflow(request, provider=provider)
    net_res = final_state["network_result"]
    assert net_res is not None
    assert net_res["status"] == "completed"
    assert str(status_code) in net_res["summary"]


def test_request_timeout_subtype_analysis() -> None:
    """5. Connection timeout failure subtype is analyzed cleanly."""
    request = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": "net-issue-timeout",
                "request_id": "req-timeout",
                "fingerprint": "net:GET:timeout:https://api.example.com/v1/report",
                "url": "https://api.example.com/v1/report",
                "method": "GET",
                "status_code": 0,
                "status_text": "",
                "resource_type": "fetch",
                "duration": 30012,
                "confirmed_failure": True,
                "error_reason": "net::ERR_TIMED_OUT",
                "failure_subtype": "connection-timeout",
                "severity": "high",
                "category": "network-failure",
                "title": "Request to /v1/report timed out",
                "message": "Network timeout after 30012ms (net::ERR_TIMED_OUT)",
            }
        ],
    )
    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id="net-issue-timeout",
                summary="GET /v1/report failed due to a request timeout after 30012ms.",
                hypothesis_title="Server response exceeded client or network timeout threshold",
                hypothesis_text="Slow backend query execution or unreachable upstream hop may have caused net::ERR_TIMED_OUT.",
            ),
            5,
        )
    )
    final_state = invoke_network_analyst_workflow(request, provider=provider)
    assert len(calls) == 1
    assert "timeout" in calls[0]["input"].lower()
    assert final_state["network_result"]["status"] == "completed"


def test_slow_http_200_request_without_issue_entry() -> None:
    """6. Slow HTTP 200 requests (>=1000ms) appear in sanitized network items and are analyzed."""
    request = _network_request_payload(
        include_ai=True,
        with_issues=False,
        requests_spec=[
            {
                "issue_id": None,
                "request_id": "req-slow-200",
                "url": "https://api.example.com/v1/analytics",
                "method": "GET",
                "status_code": 200,
                "status_text": "OK",
                "resource_type": "xhr",
                "duration": 2450,
                "success": True,
                "has_status_code": True,
                "confirmed_failure": False,
                "error_reason": None,
            }
        ],
    )
    initial_state = create_initial_analysis_state(request)
    net_items = initial_state["sanitized_context"]["network_items"]
    assert len(net_items) == 1
    assert net_items[0]["request_id"] == "req-slow-200"
    assert net_items[0]["duration_ms"] == 2450

    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id="req-slow-200",
                source_type="network-request",
                summary="Slow GET /v1/analytics response completed with HTTP 200 in 2450ms.",
                hypothesis_title="Elevated endpoint latency",
                hypothesis_text="Backend processing, unindexed queries, or large payload serialization may have delayed the response.",
            ),
            6,
        )
    )
    final_state = invoke_network_analyst_workflow(initial_state, provider=provider)
    assert len(calls) == 1
    net_res = final_state["network_result"]
    assert net_res is not None
    assert net_res["status"] == "completed"
    assert net_res["related_request_ids"] == ("req-slow-200",)


def test_cors_analysis_allowed_with_explicit_evidence_and_rejected_without_evidence() -> None:
    """7. CORS claims require explicit CORS/preflight evidence and never infer CORS from generic failures."""
    # Case A: Explicit CORS/preflight telemetry IS present -> permitted
    cors_request = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": "net-issue-cors",
                "request_id": "req-cors",
                "fingerprint": "net:OPTIONS:https://cdn.other.example/api/data",
                "url": "https://cdn.other.example/api/data",
                "method": "OPTIONS",
                "status_code": 0,
                "status_text": "",
                "resource_type": "preflight",
                "duration": 25,
                "confirmed_failure": True,
                "error_reason": "Blocked by CORS policy: missing Access-Control-Allow-Origin",
                "failure_subtype": "other-network-failure",
                "severity": "high",
                "category": "network-failure",
                "title": "Preflight OPTIONS blocked",
                "message": "CORS preflight request failed",
            }
        ],
    )
    cors_state = create_initial_analysis_state(cors_request)
    assert has_explicit_cors_evidence(cors_state["sanitized_context"]["network_items"]) is True

    cors_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id="net-issue-cors",
                summary="Preflight OPTIONS request failed with explicit CORS policy block.",
                hypothesis_title="Cross-origin preflight response missing required CORS headers",
                hypothesis_text="Server response for OPTIONS may omit Access-Control-Allow-Origin for this origin.",
            ),
            71,
        )
    )
    ok_state = invoke_network_analyst_workflow(cors_state, provider=cors_provider)
    assert ok_state["network_result"]["status"] == "completed"

    # Case B: Generic status=0 failure WITHOUT CORS evidence -> unqualified CORS claim rejected safely
    generic_request = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": "net-issue-generic",
                "request_id": "req-generic",
                "fingerprint": "net:GET:0:https://api.example.com/v1/feed",
                "url": "https://api.example.com/v1/feed",
                "method": "GET",
                "status_code": 0,
                "status_text": "",
                "resource_type": "fetch",
                "duration": 50,
                "has_status_code": False,
                "confirmed_failure": True,
                "error_reason": None,
                "failure_subtype": None,
                "severity": "medium",
                "category": "network-failure",
                "title": "GET /v1/feed failed",
                "message": "Request failed without browser error details",
            }
        ],
    )
    generic_state = create_initial_analysis_state(generic_request)
    assert has_explicit_cors_evidence(generic_state["sanitized_context"]["network_items"]) is False

    hallucinated_cors_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id="net-issue-generic",
                summary="GET /v1/feed failed due to a CORS block from the remote server.",
                hypothesis_title="CORS policy rejection",
                hypothesis_text="The browser blocked this request because of missing CORS headers.",
                confidence="low",
            ),
            72,
        )
    )
    fallback_state = invoke_network_analyst_workflow(generic_state, provider=hallucinated_cors_provider)
    assert fallback_state["specialist_statuses"]["network"] == "failed"
    assert fallback_state["network_result"]["error"]["code"] == ProviderErrorCategory.INVALID_RESPONSE.value
    assert "deterministic" in fallback_state["network_result"]["error"]["message"].lower()


def test_generic_failed_request_without_details_blocks_high_confidence_and_accepts_low() -> None:
    """8. Generic failures lacking status/subtype/reason reject 'high' confidence and succeed with 'low'."""
    generic_req = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": "net-issue-ambig",
                "request_id": "req-ambig",
                "fingerprint": "net:GET:0:https://api.example.com/v1/status",
                "url": "https://api.example.com/v1/status",
                "method": "GET",
                "status_code": 0,
                "status_text": "",
                "resource_type": "fetch",
                "duration": 18,
                "has_status_code": False,
                "confirmed_failure": True,
                "error_reason": None,
                "failure_subtype": None,
                "severity": "medium",
                "category": "network-failure",
                "title": "GET /v1/status failed",
                "message": "Network request failed without response details",
            }
        ],
    )

    high_conf_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id="net-issue-ambig",
                summary="GET /v1/status failed without an HTTP status or error reason.",
                hypothesis_title="Unconfirmed transport failure",
                hypothesis_text="The failure may stem from cancellation, offline state, TLS, or network interruption.",
                confidence="high",
            ),
            81,
        )
    )
    rejected = invoke_network_analyst_workflow(generic_req, provider=high_conf_provider)
    assert rejected["specialist_statuses"]["network"] == "failed"
    assert rejected["network_result"]["error"]["code"] == ProviderErrorCategory.INVALID_RESPONSE.value

    low_conf_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id="net-issue-ambig",
                summary="GET /v1/status failed without an HTTP status, subtype, or error detail.",
                hypothesis_title="Insufficient telemetry to pinpoint root cause",
                hypothesis_text="Multiple transport issues (aborted navigation, offline link, DNS, or policy block) can produce an empty failure.",
                confidence="low",
                limitations=["Status code, failure subtype, and browser error reason are absent."],
            ),
            82,
        )
    )
    accepted = invoke_network_analyst_workflow(generic_req, provider=low_conf_provider)
    assert accepted["specialist_statuses"]["network"] == "completed"
    assert accepted["network_result"]["confidence"] == "low"


def test_missing_network_telemetry_skips_specialist_cleanly() -> None:
    """9. Missing network telemetry returns skipped without invoking Gemini."""
    calls: list[Any] = []
    provider, calls = _make_ready_provider(handler=lambda **_: _ok_interaction(_valid_network_response()))

    non_network_req = UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        include_ai=True,
        issues=[],
        javascript_errors=[
            JavaScriptErrorRecord(
                id="raw-js-only",
                fingerprint="js:Error:app.js:1",
                message="Non-network error present so request is non-empty",
                error_type="Error",
                source="uncaught-error",
                filename="https://app.example.com/app.js",
                line_number=1,
                column_number=1,
                timestamp=1700000001000,
                last_seen_at=1700000002000,
                occurrence_count=1,
                severity="Low",
                status="Pending",
            )
        ],
        network_requests=[],
    )
    state = create_initial_analysis_state(non_network_req)
    outcome = asyncio.run(
        analyze_network_requests(state["sanitized_context"], opted_in=True, provider=provider)
    )
    assert len(calls) == 0
    assert outcome.specialist_result["status"] == "skipped"
    assert outcome.specialist_result["error"] is not None
    assert outcome.specialist_result["error"]["code"] == "no_network_telemetry"


def test_multiple_network_failures_analyzed_together() -> None:
    """10. Multiple heterogeneous network failures (404 + 503 + slow resource) preserve all references."""
    req = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": "net-issue-a",
                "request_id": "req-a",
                "fingerprint": "net:GET:404:https://cdn.example.com/app.css",
                "url": "https://cdn.example.com/app.css",
                "method": "GET",
                "status_code": 404,
                "status_text": "Not Found",
                "resource_type": "stylesheet",
                "duration": 88,
                "severity": "medium",
                "category": "network-failure",
                "title": "Stylesheet missing (404)",
                "message": "Stylesheet /app.css returned 404",
            },
            {
                "issue_id": "net-issue-b",
                "request_id": "req-b",
                "fingerprint": "net:POST:503:https://api.example.com/v1/pay",
                "url": "https://api.example.com/v1/pay",
                "method": "POST",
                "status_code": 503,
                "status_text": "Service Unavailable",
                "resource_type": "fetch",
                "duration": 520,
                "severity": "critical",
                "category": "server-error",
                "title": "Payment API 503",
                "message": "POST /v1/pay returned 503",
            },
        ],
    )
    multi_json = json.dumps(
        {
            "issue_explanation": "Two separate network issues were detected: a 404 stylesheet asset and a 503 payment API failure.",
            "beginner_explanation": "A page stylesheet could not be found and the payment backend was unavailable.",
            "technical_explanation": "Stylesheet GET /app.css returned 404 while POST /v1/pay returned 503.",
            "root_cause_hypotheses": [
                {
                    "classification": "hypothesis",
                    "title": "Asset build mismatch and backend unavailability",
                    "hypothesis": "Static asset deployment and payment service availability appear impaired separately.",
                    "confirmed_facts": [
                        "GET /app.css returned HTTP 404",
                        "POST /v1/pay returned HTTP 503",
                    ],
                    "supporting_evidence_refs": [
                        {
                            "ref_id": "net-issue-a",
                            "source_type": "issue",
                            "domain": "network",
                            "observation_summary": "Stylesheet returned 404.",
                        },
                        {
                            "ref_id": "net-issue-b",
                            "source_type": "issue",
                            "domain": "network",
                            "observation_summary": "Payment API returned 503.",
                        },
                    ],
                    "confidence": "medium",
                    "uncertainty_notes": [],
                }
            ],
            "supporting_evidence": [
                {
                    "ref_id": "net-issue-a",
                    "source_type": "issue",
                    "domain": "network",
                    "observation_summary": "Stylesheet returned 404.",
                },
                {
                    "ref_id": "net-issue-b",
                    "source_type": "issue",
                    "domain": "network",
                    "observation_summary": "Payment API returned 503.",
                },
            ],
            "recommended_actions": [
                {
                    "priority": "critical",
                    "title": "Check payment service health and verify asset bundle",
                    "description": "Investigate why /v1/pay returned 503 and verify /app.css deployment path.",
                    "related_domain": "network",
                    "supporting_evidence_refs": [
                        {
                            "ref_id": "net-issue-b",
                            "source_type": "issue",
                            "domain": "network",
                            "observation_summary": "Payment API returned 503.",
                        }
                    ],
                    "suggested_debugging_action": "Inspect backend 503 logs and CDN asset manifest.",
                    "verification_step": "Confirm both /v1/pay and /app.css return HTTP 2xx.",
                }
            ],
            "confidence": "medium",
            "limitations": ["Server application logs and response headers were not captured."],
        }
    )
    provider, _ = _make_ready_provider(handler=lambda **_: _ok_interaction(multi_json, 10))
    final_state = invoke_network_analyst_workflow(req, provider=provider)
    net_res = final_state["network_result"]
    assert net_res["status"] == "completed"
    assert set(net_res["related_issue_ids"]) == {"net-issue-a", "net-issue-b"}


def test_invalid_gemini_response_falls_back_safely() -> None:
    """11. Invalid/non-JSON Gemini output falls back without mutating deterministic findings."""
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction("{not valid json", 11)
    )
    req = _network_request_payload(include_ai=True)
    initial_state = create_initial_analysis_state(req)
    baseline_det = copy.deepcopy(initial_state["deterministic_findings"])

    final_state = invoke_network_analyst_workflow(initial_state, provider=provider)
    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["network"] == "failed"
    assert final_state["network_result"]["error"]["code"] == ProviderErrorCategory.INVALID_RESPONSE.value


def test_gemini_timeout_preserves_deterministic_findings_and_fastapi_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """12. Gemini timeout in provider returns deterministic baseline intact through FastAPI /api/v1/analyze."""
    _make_ready_provider(
        monkeypatch,
        handler=lambda **_: genai_errors.ServerError(504, {"error": {"message": "Request timeout"}}),
        max_retries=0,
    )
    # Force immediate TimeoutError inside interactions.create to verify timeout handling explicitly
    async def _timeout_create(**_kwargs: Any) -> Any:
        raise TimeoutError("Timed out waiting for Gemini API")

    timeout_cfg = GeminiConfig(
        enabled=True,
        api_key=SecretStr("AIzaDummyTimeoutNetKey123456"),
        model="gemini-4-hydrogen",
        timeout_seconds=1.0,
        max_retries=0,
    )
    timeout_provider = GeminiDiagnosticProvider(
        config=timeout_cfg,
        client_factory=lambda **_: SimpleNamespace(
            aio=SimpleNamespace(interactions=SimpleNamespace(create=_timeout_create)),
            close=lambda: None,
        ),
    )
    monkeypatch.setattr("app.ai.provider.resolve_ai_provider", lambda config=None: timeout_provider)

    client = TestClient(app)
    payload = _network_request_payload(include_ai=True).model_dump(by_alias=True, mode="json")
    response = client.post("/api/v1/analyze", json=payload)

    assert response.status_code == 200
    body = response.json()
    assert body["aiEnrichment"]["deterministicStatus"] == "completed"
    assert len(body["validatedIssues"]) == 1
    assert body["aiEnrichmentStatus"] == "failed"
    assert body["aiEnrichment"]["status"] == "failed"
    assert body["aiEnrichment"]["reasonCode"] == "provider-timeout"


def test_ai_disabled_never_calls_network_analyst_or_gemini(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """13. When include_ai=False, network_analyst_node no-ops and FastAPI returns skipped without Gemini calls."""
    _, calls = _make_ready_provider(
        monkeypatch,
        handler=lambda **_: _ok_interaction(_valid_network_response(), 13),
    )
    req = _network_request_payload(include_ai=False)
    state = create_initial_analysis_state(req)
    assert network_analyst_node(state) == {}

    client = TestClient(app)
    payload = req.model_dump(by_alias=True, mode="json")
    response = client.post("/api/v1/analyze", json=payload)
    assert response.status_code == 200
    body = response.json()
    assert body["aiEnrichmentStatus"] == "not-configured"
    assert body["aiEnrichment"]["status"] == "disabled"
    assert body["aiEnrichment"]["optedIn"] is False
    assert body["aiEnrichment"]["sanitizedContextApplied"] is False
    assert len(calls) == 0


def test_sensitive_url_tokens_emails_and_secrets_redacted_before_gemini(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """14. Query params, JWTs/bearer tokens, emails, and API keys never reach Gemini prompt inputs."""
    secret_api_key = "AIzaVerySensitiveSecretKey987654321"
    raw_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NSJ9.signaturepart"
    raw_email = "alice.developer@private-corp.example"
    req = _network_request_payload(
        include_ai=True,
        requests_spec=[
            {
                "issue_id": "net-issue-secret",
                "request_id": "req-secret",
                "fingerprint": "net:GET:401:https://api.example.com/v1/profile",
                "url": "https://api.example.com/v1/profile",
                "method": "GET",
                "status_code": 401,
                "status_text": "Unauthorized",
                "resource_type": "fetch",
                "duration": 75,
                "error_reason": "Bearer tok_secret_123 rejected",
                "severity": "high",
                "category": "client-error",
                "title": f"Auth error for {raw_email}",
                "message": f"Authorization Bearer {raw_jwt} rejected for {raw_email}",
            }
        ],
    )
    state = create_initial_analysis_state(req)
    net_context = build_network_analyst_context(state["sanitized_context"])
    assert net_context["javascript_items"] == ()
    assert net_context["performance_context"] is None
    assert net_context["redacted_fields_count"] >= 1

    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_network_response(
                ref_id="net-issue-secret",
                summary="GET /v1/profile returned HTTP 401 Unauthorized after credential rejection.",
            ),
            14,
        ),
        api_key=secret_api_key,
    )
    with caplog.at_level(logging.INFO):
        final_state = invoke_network_analyst_workflow(state, provider=provider)

    assert final_state["network_result"]["status"] == "completed"
    assert len(calls) == 1
    sent_prompt = calls[0]["input"]
    sent_system = calls[0]["system_instruction"]
    assert raw_jwt not in sent_prompt
    assert raw_email not in sent_prompt
    assert secret_api_key not in sent_prompt
    assert secret_api_key not in sent_system
    assert secret_api_key not in caplog.text


def test_fastapi_unified_analyze_routes_network_only_to_specialist(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """15. POST /api/v1/analyze routes network-only include_ai=True through Network Diagnosis Analyst."""
    _, calls = _make_ready_provider(
        monkeypatch,
        handler=lambda **_: _ok_interaction(_valid_network_response(), 15),
    )
    client = TestClient(app)
    payload = _network_request_payload(include_ai=True).model_dump(by_alias=True, mode="json")
    response = client.post("/api/v1/analyze", json=payload)

    assert response.status_code == 200
    body = response.json()
    assert len(calls) == 1
    assert body["aiEnrichment"]["deterministicStatus"] == "completed"
    assert body["aiEnrichmentStatus"] == "successful"
    assert body["aiEnrichment"]["status"] == "successful"
    assert "Network Diagnosis Analyst" in body["aiEnrichment"]["message"]
    assert body["aiEnrichment"]["hypotheses"][0]["relatedFindingIds"] == ["net-issue-1"]
