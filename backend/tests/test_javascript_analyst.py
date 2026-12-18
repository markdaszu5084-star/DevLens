"""Stage 8.6.1 tests for the JavaScript Error Analyst LangGraph agent."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from types import SimpleNamespace
from typing import Any

import httpx2
import pytest
from fastapi.testclient import TestClient
from google.genai import errors as genai_errors
from pydantic import SecretStr

from app.ai import (
    DevLensAnalysisState,
    GeminiDiagnosticProvider,
    ProviderErrorCategory,
    adapt_unified_analysis_to_state,
    analyze_javascript_errors,
    build_javascript_analyst_context,
    create_initial_analysis_state,
    invoke_javascript_analyst_workflow,
    javascript_analyst_node,
)
from app.core.config import GeminiConfig, get_settings
from app.main import app
from app.schemas import Issue, JavaScriptErrorRecord, JavaScriptIssueMetadata, UnifiedAnalysisRequest


def _make_ready_provider(
    monkeypatch: pytest.MonkeyPatch | None = None,
    *,
    handler: Any,
    api_key: str = "AIzaDummyJsAnalystSecretKey123456",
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


def _js_request(
    *,
    include_ai: bool = True,
    errors_spec: list[dict[str, Any]] | None = None,
) -> UnifiedAnalysisRequest:
    specs = errors_spec or [
        {
            "id": "js-issue-1",
            "fingerprint": "js:TypeError:checkout.js:42",
            "error_type": "TypeError",
            "title": "TypeError in checkout.js",
            "message": "Cannot read properties of null (reading 'total')",
            "filename": "https://app.example.com/checkout.js",
            "line": 42,
            "col": 11,
            "stack": "TypeError: Cannot read properties of null\n    at updateTotal (https://app.example.com/checkout.js:42:11)",
            "severity": "high",
            "count": 3,
            "source": "uncaught-error",
        }
    ]
    issues: list[Issue] = []
    raw_records: list[JavaScriptErrorRecord] = []
    for item in specs:
        issues.append(
            Issue(
                id=item["id"],
                fingerprint=item["fingerprint"],
                source="javascript",
                category="unhandled-rejection"
                if item.get("source") == "unhandled-rejection"
                else "runtime-error",
                title=item["title"],
                message=item["message"],
                severity=item.get("severity", "high"),
                timestamp=1700000001000,
                first_seen=1700000001000,
                last_seen=1700000005000,
                status="open",
                occurrence_count=item.get("count", 1),
                metadata=JavaScriptIssueMetadata(
                    kind="javascript",
                    error_type=item["error_type"],
                    error_source=item.get("source", "uncaught-error"),
                    filename=item.get("filename"),
                    line_number=item.get("line"),
                    column_number=item.get("col"),
                    stack=item.get("stack"),
                    first_seen_at=1700000001000,
                    last_seen_at=1700000005000,
                ),
            )
        )
        raw_records.append(
            JavaScriptErrorRecord(
                id=f"raw-{item['id']}",
                fingerprint=item["fingerprint"],
                message=item["message"],
                error_type=item["error_type"],
                source=item.get("source", "uncaught-error"),
                filename=item.get("filename"),
                line_number=item.get("line"),
                column_number=item.get("col"),
                stack=item.get("stack"),
                timestamp=1700000001000,
                last_seen_at=1700000005000,
                occurrence_count=item.get("count", 1),
                severity=item.get("raw_severity", "High"),
                status="Pending",
            )
        )
    return UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        include_ai=include_ai,
        issues=issues,
        javascript_errors=raw_records,
    )


def _valid_js_response(
    *,
    issue_id: str = "js-issue-1",
    summary: str = "TypeError occurred while reading 'total' in checkout.js.",
    facts: list[str] | None = None,
    location_hint: str = "Observed in checkout.js:42.",
    limitations: list[str] | None = None,
) -> str:
    return json.dumps(
        {
            "issue_explanation": summary,
            "beginner_explanation": "A script tried to read a missing object property.",
            "technical_explanation": summary,
            "root_cause_hypotheses": [
                {
                    "classification": "hypothesis",
                    "title": "Object may be null before render completes",
                    "hypothesis": "Upstream state initialization may leave the target object null.",
                    "confirmed_facts": facts or [summary],
                    "supporting_evidence_refs": [
                        {
                            "ref_id": issue_id,
                            "source_type": "issue",
                            "domain": "javascript",
                            "observation_summary": location_hint,
                        }
                    ],
                    "confidence": "medium",
                    "uncertainty_notes": ["Full runtime variable state is not captured."],
                }
            ],
            "supporting_evidence": [
                {
                    "ref_id": issue_id,
                    "source_type": "issue",
                    "domain": "javascript",
                    "observation_summary": location_hint,
                }
            ],
            "recommended_actions": [
                {
                    "priority": "high",
                    "title": "Add defensive null guard before reading property",
                    "description": "Verify the target object exists before accessing properties.",
                    "related_domain": "javascript",
                    "supporting_evidence_refs": [
                        {
                            "ref_id": issue_id,
                            "source_type": "issue",
                            "domain": "javascript",
                            "observation_summary": location_hint,
                        }
                    ],
                    "suggested_debugging_action": "Inspect the failing execution path in Chrome DevTools Sources.",
                    "verification_step": "Reload checkout and confirm zero runtime errors.",
                }
            ],
            "confidence": "medium",
            "limitations": limitations or ["Source maps and DOM snapshots are unavailable."],
        }
    )


def test_valid_javascript_error_analysis_and_langgraph_node_execution() -> None:
    """Valid JS error flows through sanitized LangGraph node producing structured + specialist output."""
    provider, calls = _make_ready_provider(
        handler=lambda **_: SimpleNamespace(
            id="inter_js_1",
            status="completed",
            output_text=_valid_js_response(),
            errors=None,
            usage=SimpleNamespace(total_input_tokens=180, total_output_tokens=90, total_tokens=270),
        )
    )
    request = _js_request(include_ai=True)
    initial_state = create_initial_analysis_state(request)
    baseline_det = copy.deepcopy(initial_state["deterministic_findings"])

    final_state = invoke_javascript_analyst_workflow(initial_state, provider=provider)

    assert len(calls) == 1
    assert calls[0]["store"] is False
    assert calls[0]["response_format"]["mime_type"] == "application/json"
    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["javascript"] == "completed"
    assert final_state["specialist_statuses"]["network"] == "pending"
    assert final_state["specialist_statuses"]["performance"] == "pending"
    assert final_state["specialist_statuses"]["supervisor"] == "pending"
    assert final_state["execution_metadata"]["model_provider"] == "gemini"
    assert final_state["execution_metadata"]["model_name"] == "gemini-4-hydrogen"
    assert "javascript" in final_state["execution_metadata"]["specialist_timings"]

    js_res = final_state["javascript_result"]
    assert js_res is not None
    assert js_res["status"] == "completed"
    assert "checkout.js" in js_res["summary"]
    assert js_res["related_issue_ids"] == ("js-issue-1",)
    assert js_res["confidence"] == "medium"
    assert len(js_res["root_cause_hypotheses"]) == 1
    assert len(js_res["debugging_actions"]) == 1
    assert len(js_res["verification_steps"]) == 1


@pytest.mark.parametrize(
    ("error_type", "message", "filename", "line"),
    [
        (
            "ReferenceError",
            "cartTotal is not defined",
            "https://app.example.com/cart.js",
            18,
        ),
        (
            "TypeError",
            "Cannot invoke 'apply' on undefined",
            "https://app.example.com/pricing.js",
            73,
        ),
        (
            "SyntaxError",
            "Unexpected token '<' in JSON payload",
            "https://app.example.com/bootstrap.js",
            4,
        ),
    ],
)
def test_handles_reference_type_and_syntax_errors(
    error_type: str,
    message: str,
    filename: str,
    line: int,
) -> None:
    """ReferenceError, TypeError, and SyntaxError are analyzed using sanitized JS evidence."""
    provider, calls = _make_ready_provider(
        handler=lambda _et=error_type, _msg=message, _fn=filename, _ln=line, **_: SimpleNamespace(
            id=f"inter_{_et}",
            status="completed",
            output_text=_valid_js_response(
                issue_id="js-err-param",
                summary=f"{_et}: {_msg}",
                facts=[f"{_et} occurred at {_fn}:{_ln}."],
                location_hint=f"{_et} reported in {_fn}:{_ln}.",
            ),
            errors=None,
        )
    )
    req = _js_request(
        include_ai=True,
        errors_spec=[
            {
                "id": "js-err-param",
                "fingerprint": f"js:{error_type}:file:{line}",
                "error_type": error_type,
                "title": f"{error_type} detected",
                "message": message,
                "filename": filename,
                "line": line,
                "col": 5,
                "stack": f"{error_type}: {message}\n    at {filename}:{line}:5",
            }
        ],
    )
    state = adapt_unified_analysis_to_state(req)
    outcome = asyncio.run(
        analyze_javascript_errors(state["sanitized_context"], opted_in=True, provider=provider)
    )

    assert len(calls) == 1
    assert error_type in calls[0]["input"]
    assert outcome.specialist_result["status"] == "completed"
    assert outcome.structured_explanation is not None
    assert error_type in outcome.structured_explanation.issue_explanation
    assert outcome.structured_explanation.beginner_explanation
    assert outcome.structured_explanation.technical_explanation
    assert outcome.structured_explanation.limitations


def test_missing_stack_trace_and_missing_source_location_prevent_fabrication() -> None:
    """Missing stack trace and source location forbid invented line/frame evidence and document limitations."""
    req = _js_request(
        include_ai=True,
        errors_spec=[
            {
                "id": "js-noloc-1",
                "fingerprint": "js:TypeError:unknown",
                "error_type": "TypeError",
                "title": "TypeError without source metadata",
                "message": "Script error while processing click event",
                "filename": None,
                "line": None,
                "col": None,
                "stack": None,
            }
        ],
    )
    state = adapt_unified_analysis_to_state(req)

    # 1. Mock Gemini fabricates a file:line location despite missing source metadata -> rejected cleanly
    hallucinating_provider, _ = _make_ready_provider(
        handler=lambda **_: SimpleNamespace(
            id="inter_halluc",
            status="completed",
            output_text=_valid_js_response(
                issue_id="js-noloc-1",
                summary="TypeError during click handling.",
                facts=["Observed at secret_handler.js:99 inside stack frame."],
                location_hint="Failed at secret_handler.js:99.",
            ),
            errors=None,
        )
    )
    bad_outcome = asyncio.run(
        analyze_javascript_errors(
            state["sanitized_context"], opted_in=True, provider=hallucinating_provider
        )
    )
    assert bad_outcome.specialist_result["status"] == "failed"
    assert bad_outcome.error_category == ProviderErrorCategory.INVALID_RESPONSE

    # 2. Honest response documenting missing stack trace & source location succeeds
    honest_provider, calls = _make_ready_provider(
        handler=lambda **_: SimpleNamespace(
            id="inter_honest",
            status="completed",
            output_text=_valid_js_response(
                issue_id="js-noloc-1",
                summary="TypeError recorded during click handling without source location.",
                facts=["TypeError message 'Script error while processing click event' observed."],
                location_hint="Source location and stack trace were not provided.",
                limitations=[
                    "Stack trace and source file/line metadata are missing from telemetry."
                ],
            ),
            errors=None,
        )
    )
    ok_outcome = asyncio.run(
        analyze_javascript_errors(
            state["sanitized_context"], opted_in=True, provider=honest_provider
        )
    )
    assert ok_outcome.specialist_result["status"] == "completed"
    assert "NO stack trace" in calls[0]["system_instruction"]
    assert "NO source file/line" in calls[0]["system_instruction"]
    assert ok_outcome.structured_explanation is not None
    assert any("missing" in lim.lower() for lim in ok_outcome.structured_explanation.limitations)


def test_multiple_javascript_errors_analyzed_together() -> None:
    """Multiple JS errors (ReferenceError, TypeError, UnhandledRejection) pass sanitized context cleanly."""
    req = _js_request(
        include_ai=True,
        errors_spec=[
            {
                "id": "js-m-1",
                "fingerprint": "js:ReferenceError:init.js:10",
                "error_type": "ReferenceError",
                "title": "ReferenceError in init.js",
                "message": "config is not defined",
                "filename": "https://app.example.com/init.js",
                "line": 10,
                "col": 2,
                "stack": "ReferenceError: config is not defined\n    at init.js:10:2",
                "severity": "critical",
                "count": 4,
            },
            {
                "id": "js-m-2",
                "fingerprint": "js:TypeError:ui.js:55",
                "error_type": "TypeError",
                "title": "TypeError in ui.js",
                "message": "Cannot read properties of undefined",
                "filename": "https://app.example.com/ui.js",
                "line": 55,
                "col": 9,
                "stack": "TypeError: Cannot read properties of undefined\n    at ui.js:55:9",
                "severity": "high",
                "count": 2,
            },
            {
                "id": "js-m-3",
                "fingerprint": "js:UnhandledRejection:api.js:88",
                "error_type": "Error",
                "title": "Unhandled Promise rejection in api.js",
                "message": "Unhandled promise rejection during profile fetch",
                "filename": "https://app.example.com/api.js",
                "line": 88,
                "col": 4,
                "stack": "Error: fetch failed\n    at api.js:88:4",
                "severity": "medium",
                "count": 1,
                "source": "unhandled-rejection",
            },
        ],
    )
    multi_json = json.dumps(
        {
            "issue_explanation": "Three runtime issues occurred led by ReferenceError in init.js (js-m-1).",
            "beginner_explanation": "Multiple script failures occurred, starting with missing config.",
            "technical_explanation": "ReferenceError (js-m-1), TypeError (js-m-2), and unhandled rejection (js-m-3).",
            "root_cause_hypotheses": [
                {
                    "classification": "hypothesis",
                    "title": "Missing initialization config may cascade into UI and API failures",
                    "hypothesis": "Uninitialized config in init.js may cause downstream undefined state in ui.js and api.js.",
                    "confirmed_facts": [
                        "ReferenceError 'config is not defined' occurred 4 times (js-m-1).",
                        "TypeError occurred in ui.js (js-m-2) and unhandled rejection in api.js (js-m-3).",
                    ],
                    "supporting_evidence_refs": [
                        {"ref_id": "js-m-1", "source_type": "issue", "domain": "javascript"},
                        {"ref_id": "js-m-2", "source_type": "issue", "domain": "javascript"},
                        {"ref_id": "js-m-3", "source_type": "issue", "domain": "javascript"},
                    ],
                    "confidence": "medium",
                    "uncertainty_notes": ["Execution order timestamps between chunks are approximate."],
                }
            ],
            "supporting_evidence": [
                {"ref_id": "js-m-1", "source_type": "issue", "domain": "javascript"},
                {"ref_id": "js-m-2", "source_type": "issue", "domain": "javascript"},
                {"ref_id": "js-m-3", "source_type": "issue", "domain": "javascript"},
            ],
            "recommended_actions": [
                {
                    "priority": "critical",
                    "title": "Ensure global config is initialized before init.js",
                    "description": "Verify initialization script order.",
                    "related_domain": "javascript",
                    "supporting_evidence_refs": [
                        {"ref_id": "js-m-1", "source_type": "issue", "domain": "javascript"}
                    ],
                    "suggested_debugging_action": "Set breakpoint at init.js:10.",
                    "verification_step": "Confirm zero ReferenceError occurrences on reload.",
                }
            ],
            "confidence": "medium",
            "limitations": ["Client-only bundle telemetry without full script load waterfall."],
        }
    )

    provider, calls = _make_ready_provider(
        handler=lambda **_: SimpleNamespace(
            id="inter_multi_js", status="completed", output_text=multi_json, errors=None
        )
    )
    state = adapt_unified_analysis_to_state(req)
    final_state = invoke_javascript_analyst_workflow(state, provider=provider)

    assert len(calls) == 1
    assert "Multiple JavaScript errors are present" in calls[0]["system_instruction"]
    js_res = final_state["javascript_result"]
    assert js_res is not None
    assert js_res["status"] == "completed"
    assert js_res["related_issue_ids"] == ("js-m-1", "js-m-2", "js-m-3")


def test_malformed_response_timeout_and_provider_failures_trigger_safe_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Malformed JSON, timeouts, and HTTP 503 trigger fallback and preserve deterministic results."""
    req = _js_request(include_ai=True)
    baseline_det = copy.deepcopy(adapt_unified_analysis_to_state(req)["deterministic_findings"])

    for failure_output_or_exc, expected_category, expected_reason in (
        (
            SimpleNamespace(id="i1", status="completed", output_text="{not-json", errors=None),
            ProviderErrorCategory.INVALID_RESPONSE,
            "provider-error",
        ),
        (
            httpx2.ReadTimeout("timed out"),
            ProviderErrorCategory.TIMEOUT,
            "provider-timeout",
        ),
        (
            genai_errors.ServerError(503, {"error": {"code": 503, "status": "UNAVAILABLE"}}),
            ProviderErrorCategory.PROVIDER_UNAVAILABLE,
            "provider-unavailable",
        ),
    ):
        provider, _ = _make_ready_provider(
            monkeypatch,
            handler=lambda _r=failure_output_or_exc, **_: _r,
            max_retries=1,
        )
        final_state = invoke_javascript_analyst_workflow(req, provider=provider)
        assert final_state["deterministic_findings"] == baseline_det
        assert final_state["specialist_statuses"]["javascript"] == "failed"
        assert final_state["ai_enrichment_status"] == "fallback"
        js_res = final_state["javascript_result"]
        assert js_res is not None
        assert js_res["status"] == "failed"
        assert js_res["error"] is not None
        assert js_res["error"]["code"] == expected_category.value

        # Also verify end-to-end POST /api/v1/analyze routes JS-only cleanly through LangGraph node
        with TestClient(app) as client:
            resp = client.post("/api/v1/analyze", json=req.model_dump(by_alias=True))
        assert resp.status_code == 200
        body = resp.json()
        assert body["aiEnrichment"]["reasonCode"] == expected_reason
        assert body["aiEnrichment"]["deterministicStatus"] == "completed"
        assert body["summary"]["issueCount"] == 1
        assert body["summary"]["issueSeverityCounts"]["high"] == 1


def test_ai_disabled_never_invokes_gemini_or_mutates_pending_state() -> None:
    """When AI is disabled (includeAi=False or opted_in=False), zero Gemini calls occur."""
    calls = 0

    def _forbid(**_: Any) -> Any:
        nonlocal calls
        calls += 1
        raise AssertionError("Gemini must not execute when AI is disabled.")

    provider, _ = _make_ready_provider(handler=_forbid)
    disabled_req = _js_request(include_ai=False)
    state: DevLensAnalysisState = create_initial_analysis_state(disabled_req)

    # Direct node call with include_ai=False returns empty update and skips Gemini
    node_update = javascript_analyst_node(state, provider=provider)
    assert node_update == {}

    # Direct runner with opted_in=False skips safely
    outcome = asyncio.run(
        analyze_javascript_errors(state["sanitized_context"], opted_in=False, provider=provider)
    )
    assert outcome.specialist_result["status"] == "skipped"
    assert outcome.error_category == ProviderErrorCategory.PROVIDER_DISABLED
    assert calls == 0


def test_sensitive_info_redaction_and_non_js_domain_isolation(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Secrets/paths are redacted before Gemini and logs; Network/Performance domains stay excluded."""
    secret_key = "AIzaSecretJsAnalystKeyNeverLeak001"
    provider, calls = _make_ready_provider(
        api_key=secret_key,
        handler=lambda **_: SimpleNamespace(
            id="inter_priv",
            status="completed",
            output_text=_valid_js_response(
                issue_id="js-priv-1",
                summary=f"TypeError on checkout route (echo check {secret_key})",
                facts=["TypeError observed in checkout.js:42."],
            ),
            errors=None,
        ),
    )

    req = _js_request(
        include_ai=True,
        errors_spec=[
            {
                "id": "js-priv-1",
                "fingerprint": "js:TypeError:checkout.js:42",
                "error_type": "TypeError",
                "title": "TypeError for alice@secret-corp.example",
                "message": (
                    'Failed with Bearer secret_bearer_js_1 "api_key":"secret_json_js_1" '
                    "cookie=secret_cookie_js_1"
                ),
                "filename": "https://app.example.com/checkout.js",
                "line": 42,
                "col": 11,
                "stack": (
                    "TypeError: failed\n"
                    "    at render (C:\\Users\\AlicePrivateJS\\Projects\\app\\checkout.js:42:11)"
                ),
            }
        ],
    )
    state = adapt_unified_analysis_to_state(req)

    # Context helper isolates JS domain only
    scoped_ctx = build_javascript_analyst_context(state["sanitized_context"])
    assert scoped_ctx["network_items"] == ()
    assert scoped_ctx["performance_context"] is None
    assert len(scoped_ctx["javascript_items"]) == 1

    with caplog.at_level(logging.DEBUG):
        final_state = invoke_javascript_analyst_workflow(state, provider=provider)

    assert len(calls) == 1
    sent_payload = calls[0]["input"]
    for forbidden in (
        "alice@secret-corp.example",
        "secret_bearer_js_1",
        "secret_json_js_1",
        "secret_cookie_js_1",
        "AlicePrivateJS",
        secret_key,
    ):
        assert forbidden not in sent_payload
        assert forbidden not in caplog.text
        assert forbidden not in json.dumps(final_state["javascript_result"])
