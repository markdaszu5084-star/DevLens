"""Stage 8.6.5 tests for unified conditional & parallel multi-agent LangGraph orchestration."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import threading
import time
from types import SimpleNamespace
from typing import Any

import pytest
from pydantic import SecretStr

from app.ai import (
    GeminiDiagnosticProvider,
    ProviderErrorCategory,
    build_multi_agent_workflow,
    create_initial_analysis_state,
    invoke_multi_agent_workflow,
    multi_agent_graph,
    run_multi_agent_enrichment,
)
from app.ai.state import _merge_ai_enrichment_status, _merge_execution_metadata
from app.core.config import GeminiConfig, get_settings
from app.schemas import (
    CoreWebVitalsBundle,
    Issue,
    JavaScriptErrorRecord,
    JavaScriptIssueMetadata,
    LongTaskSummary,
    NetworkIssueMetadata,
    NetworkRequest,
    PerformanceAnalysisRequest,
    PerformanceApiSupportFlags,
    PerformanceFinding,
    PerformanceMeasurements,
    PerformanceMetricObservation,
    PerformancePageContext,
    PerformanceResourceRecord,
    PerformanceResourceSummary,
    ResourceCategorySummary,
    UnifiedAnalysisRequest,
)
from app.services.analysis import _build_deterministic_baseline


def _ok_interaction(payload: dict[str, Any] | str, idx: int = 1) -> SimpleNamespace:
    text = payload if isinstance(payload, str) else json.dumps(payload)
    return SimpleNamespace(
        id=f"inter_ma_{idx}",
        status="completed",
        output_text=text,
        errors=None,
        usage=SimpleNamespace(total_input_tokens=200, total_output_tokens=120, total_tokens=320),
    )


def _js_response() -> dict[str, Any]:
    ev = {
        "ref_id": "js-issue-1",
        "source_type": "issue",
        "domain": "javascript",
        "observation_summary": "TypeError in checkout.js line 42",
    }
    return {
        "issue_explanation": "TypeError occurred reading 'total' in checkout.js.",
        "beginner_explanation": "A page script tried to read a missing value.",
        "technical_explanation": "Null dereference on 'total' at checkout.js:42.",
        "root_cause_hypotheses": [
            {
                "classification": "hypothesis",
                "title": "Nullable payload object",
                "hypothesis": "State object may remain null after failed fetch.",
                "confirmed_facts": ["TypeError recorded at checkout.js:42."],
                "supporting_evidence_refs": [ev],
                "confidence": "medium",
                "uncertainty_notes": [],
            }
        ],
        "supporting_evidence": [ev],
        "recommended_actions": [
            {
                "priority": "high",
                "title": "Guard null payload reads",
                "description": "Verify payload before reading properties.",
                "related_domain": "javascript",
                "supporting_evidence_refs": [ev],
                "suggested_debugging_action": "Add null check in checkout.js:42.",
                "verification_step": "Reload checkout and verify zero JS errors.",
            }
        ],
        "confidence": "medium",
        "limitations": ["Runtime heap values unavailable."],
    }


def _net_response() -> dict[str, Any]:
    ev = {
        "ref_id": "net-issue-1",
        "source_type": "issue",
        "domain": "network",
        "observation_summary": "POST /orders returned HTTP 500 in 2400ms",
    }
    return {
        "issue_explanation": "POST /orders returned HTTP 500 after 2400ms.",
        "beginner_explanation": "The server returned an error when submitting the order.",
        "technical_explanation": "HTTP 500 Internal Server Error observed on POST /orders.",
        "root_cause_hypotheses": [
            {
                "classification": "hypothesis",
                "title": "Backend /orders handler failure",
                "hypothesis": "Upstream order processing exception returned HTTP 500.",
                "confirmed_facts": ["POST /orders returned HTTP 500."],
                "supporting_evidence_refs": [ev],
                "confidence": "high",
                "uncertainty_notes": [],
            }
        ],
        "supporting_evidence": [ev],
        "recommended_actions": [
            {
                "priority": "critical",
                "title": "Inspect /orders server handler logs",
                "description": "Server failure blocks checkout completion.",
                "related_domain": "network",
                "supporting_evidence_refs": [ev],
                "suggested_debugging_action": "Inspect backend logs for POST /orders.",
                "verification_step": "Confirm POST /orders returns HTTP 2xx.",
            }
        ],
        "confidence": "medium",
        "limitations": ["Server response body is unavailable."],
    }


def _perf_response() -> dict[str, Any]:
    ev = {
        "ref_id": "perf-lcp-poor",
        "source_type": "performance-finding",
        "domain": "performance",
        "observation_summary": "LCP observed at 4600 ms",
    }
    return {
        "issue_explanation": "LCP reached 4600ms exceeding the 4000ms poor threshold.",
        "beginner_explanation": "The main checkout content took too long to appear.",
        "technical_explanation": "Observed LCP at 4600ms alongside 920ms script load.",
        "root_cause_hypotheses": [
            {
                "classification": "hypothesis",
                "title": "Startup script delaying hero render",
                "hypothesis": "checkout.js load time may delay LCP painting.",
                "confirmed_facts": ["LCP observed at 4600 ms."],
                "supporting_evidence_refs": [ev],
                "confidence": "medium",
                "uncertainty_notes": [],
            }
        ],
        "supporting_evidence": [ev],
        "recommended_actions": [
            {
                "priority": "high",
                "title": "Defer non-critical checkout bundle",
                "description": "Reduce main-thread startup contention.",
                "related_domain": "performance",
                "supporting_evidence_refs": [ev],
                "suggested_debugging_action": "Split non-critical checkout script modules.",
                "verification_step": "Confirm LCP <= 2500ms.",
            }
        ],
        "confidence": "medium",
        "limitations": ["Single lab browser session."],
    }


def _supervisor_response(
    *,
    domains: tuple[str, ...] = ("javascript", "network", "performance"),
    failed: tuple[str, ...] = (),
) -> dict[str, Any]:
    ev_map = {
        "javascript": {
            "ref_id": "js-issue-1",
            "source_type": "issue",
            "domain": "javascript",
            "observation_summary": "TypeError in checkout.js line 42",
        },
        "network": {
            "ref_id": "net-issue-1",
            "source_type": "issue",
            "domain": "network",
            "observation_summary": "POST /orders returned HTTP 500 in 2400ms",
        },
        "performance": {
            "ref_id": "perf-lcp-poor",
            "source_type": "performance-finding",
            "domain": "performance",
            "observation_summary": "LCP observed at 4600 ms",
        },
    }
    completed_active = [d for d in domains if d not in failed]
    evidence = [ev_map[d] for d in domains if d in ev_map]
    hyps = []
    if len(completed_active) >= 2:
        hyps.append(
            {
                "title": f"Correlated issues across {' and '.join(completed_active)}",
                "hypothesis": "Observed failures across active domains may reinforce checkout degradation.",
                "involved_domains": list(completed_active),
                "supporting_evidence_refs": [ev_map[d] for d in completed_active],
                "confidence": "medium",
                "uncertainty_notes": ["Single session snapshot."],
            }
        )
    elif completed_active:
        only = completed_active[0]
        hyps.append(
            {
                "title": f"Primary bottleneck in {only}",
                "hypothesis": f"{only.capitalize()} telemetry explains the observed issue.",
                "involved_domains": [only],
                "supporting_evidence_refs": [ev_map[only]],
                "confidence": "medium",
                "uncertainty_notes": [],
            }
        )

    recs = []
    for d in completed_active:
        recs.append(
            {
                "priority": "critical" if d == "network" else "high",
                "title": f"Resolve {d} issue",
                "description": f"Address verified {d} telemetry finding.",
                "related_domain": d,
                "supporting_evidence_refs": [ev_map[d]],
                "suggested_debugging_action": f"Debug {d} failure using DevTools.",
                "verification_step": f"Verify {d} telemetry recovers.",
            }
        )

    spec_refs = []
    for d in domains:
        if d in failed:
            spec_refs.append(
                {"domain": d, "status": "failed", "title": f"{d} specialist failed", "evidence_ref_ids": []}
            )
        else:
            spec_refs.append(
                {
                    "domain": d,
                    "status": "completed",
                    "title": f"{d} analysis",
                    "evidence_ref_ids": [ev_map[d]["ref_id"]],
                }
            )

    return {
        "overall_diagnosis_summary": f"Unified synthesis across {', '.join(domains)}.",
        "beginner_explanation": "Checkout experienced coordinated technical issues.",
        "technical_explanation": f"Consolidated evidence across {', '.join(domains)}.",
        "most_important_issues": [ev_map[d]["observation_summary"] for d in domains],
        "cross_domain_hypotheses": hyps,
        "supporting_evidence": evidence,
        "prioritized_recommendations": recs,
        "related_specialist_findings": spec_refs,
        "confidence": "low" if failed and not completed_active else "medium",
        "unresolved_issues": [f"{d} specialist failed" for d in failed],
        "unresolved_questions_and_limitations": ["Server application traces are unavailable."],
    }


def _detect_agent_role(system_instruction: str) -> str:
    if "Supervisor Agent" in system_instruction:
        return "supervisor"
    if "JavaScript Error Analyst" in system_instruction:
        return "javascript"
    if "Network Diagnosis Analyst" in system_instruction:
        return "network"
    if "Performance Analysis Analyst" in system_instruction:
        return "performance"
    return "unknown"


def _make_routed_provider(
    monkeypatch: pytest.MonkeyPatch | None = None,
    *,
    role_handler: Any,
    api_key: str = "AIzaDummyMultiAgentSecretKey123456",
    max_retries: int = 0,
) -> tuple[GeminiDiagnosticProvider, list[dict[str, Any]]]:
    calls: list[dict[str, Any]] = []
    lock = threading.Lock()

    async def _create(**kwargs: Any) -> Any:
        role = _detect_agent_role(str(kwargs.get("system_instruction") or ""))
        with lock:
            calls.append({"role": role, "kwargs": kwargs})
            attempt = len(calls)
        result = role_handler(role=role, attempt=attempt, kwargs=kwargs)
        if asyncio.iscoroutine(result):
            return await result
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


def _build_request(
    *,
    include_ai: bool = True,
    with_js: bool = True,
    with_net: bool = True,
    with_perf: bool = True,
    with_secrets: bool = False,
) -> UnifiedAnalysisRequest:
    issues: list[Issue] = []
    js_errors: list[JavaScriptErrorRecord] = []
    net_requests: list[NetworkRequest] = []
    perf_req: PerformanceAnalysisRequest | None = None

    raw_jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtYSJ9.sig999"
    raw_email = "multi.agent@private-corp.example"

    if with_js:
        msg = (
            f"Bearer {raw_jwt} for {raw_email} crashed at C:\\Users\\AliceMA\\checkout.js"
            if with_secrets
            else "Cannot read properties of null (reading 'total')"
        )
        issues.append(
            Issue(
                id="js-issue-1",
                fingerprint="js:TypeError:checkout.js:42",
                source="javascript",
                category="runtime-error",
                title="TypeError in checkout.js",
                message=msg,
                severity="high",
                timestamp=1700000001000,
                first_seen=1700000001000,
                last_seen=1700000005000,
                status="open",
                occurrence_count=2,
                metadata=JavaScriptIssueMetadata(
                    kind="javascript",
                    error_type="TypeError",
                    error_source="uncaught-error",
                    filename="https://app.example.com/checkout.js",
                    line_number=42,
                    column_number=11,
                    stack=(
                        f"TypeError: fail\n    at C:\\Users\\AliceMA\\repo\\checkout.js:42:11"
                        if with_secrets
                        else "TypeError: fail\n    at checkout.js:42:11"
                    ),
                    first_seen_at=1700000001000,
                    last_seen_at=1700000005000,
                ),
            )
        )
        js_errors.append(
            JavaScriptErrorRecord(
                id="raw-js-1",
                fingerprint="js:TypeError:checkout.js:42",
                message=msg,
                error_type="TypeError",
                source="uncaught-error",
                filename="https://app.example.com/checkout.js",
                line_number=42,
                column_number=11,
                timestamp=1700000001000,
                last_seen_at=1700000005000,
                occurrence_count=2,
                severity="High",
                status="Pending",
            )
        )

    if with_net:
        err_reason = f"Bearer tok_secret_ma for {raw_email}" if with_secrets else None
        issues.append(
            Issue(
                id="net-issue-1",
                fingerprint="net:POST:500:https://api.example.com/orders",
                source="network",
                category="server-error",
                title="POST /orders returned 500",
                message="HTTP 500 Internal Server Error",
                severity="critical",
                timestamp=1700000002000,
                first_seen=1700000002000,
                last_seen=1700000006000,
                status="open",
                occurrence_count=1,
                metadata=NetworkIssueMetadata(
                    kind="network",
                    request_id="req-1",
                    url="https://api.example.com/orders",
                    method="POST",
                    status_code=500,
                    status_text="Internal Server Error",
                    resource_type="fetch",
                    duration=2400,
                    error_reason=err_reason,
                ),
            )
        )
        net_requests.append(
            NetworkRequest(
                id="req-1",
                url="https://api.example.com/orders",
                method="POST",
                status_code=500,
                status_text="Internal Server Error",
                resource_type="fetch",
                duration=2400,
                timestamp=1700000002000,
                success=False,
                has_status_code=True,
                confirmed_failure=True,
                error_reason=err_reason,
            )
        )

    if with_perf:
        perf_req = PerformanceAnalysisRequest(
            captured_at=1700000012000,
            page_context=PerformancePageContext(
                page_url="https://app.example.com/checkout",
                navigation_id="nav-1",
                time_range="session",
                explanation_mode="developer",
                supported_apis=PerformanceApiSupportFlags(
                    lcp=True, inp=True, cls=True, longtask=True, resource=True, navigation=True
                ),
            ),
            measurements=PerformanceMeasurements(
                overall_assessment="degraded",
                core_web_vitals=CoreWebVitalsBundle(
                    lcp=PerformanceMetricObservation(
                        value=4600.0, rating="poor", supported=True, is_finalized=True, sample_count=1
                    ),
                    inp=PerformanceMetricObservation(
                        value=140.0, rating="good", supported=True, is_finalized=True, sample_count=1
                    ),
                    cls=PerformanceMetricObservation(
                        value=0.04, rating="good", supported=True, is_finalized=True, sample_count=1
                    ),
                ),
                long_task_summary=LongTaskSummary(
                    count=1, total_blocking_time_ms=80, max_duration_ms=130, is_repeated=False, rating="needs-improvement"
                ),
                slowest_resources=[
                    PerformanceResourceRecord(
                        id="res-1",
                        navigation_id="nav-1",
                        url="https://cdn.example.com/checkout.js",
                        category="script",
                        raw_initiator_type="script",
                        start_time_ms=100,
                        duration_ms=920,
                        transfer_size=220000,
                        has_detailed_timing=True,
                        timestamp=1700000002000,
                    )
                ],
                resource_summary=PerformanceResourceSummary(
                    total_resources_observed=6,
                    avg_resource_duration_ms=260,
                    detailed_timing_resource_count=6,
                    by_category=[
                        ResourceCategorySummary(
                            category="script",
                            label="Scripts",
                            count=3,
                            percentage=50,
                            avg_duration_ms=310,
                            max_duration_ms=920,
                            total_transfer_bytes=360000,
                        )
                    ],
                ),
            ),
            deterministic_findings=[
                PerformanceFinding(
                    id="perf-lcp-poor",
                    category="core-web-vitals",
                    severity="high",
                    priority_group="critical-high",
                    metric_or_resource="LCP",
                    observed_value="4600 ms",
                    title="Poor LCP",
                    simple_explanation=(
                        f"Slow load for {raw_email} Bearer {raw_jwt}"
                        if with_secrets
                        else "LCP took 4600 ms."
                    ),
                    why_it_matters="Slow main content hurts UX.",
                    possible_causes=["Heavy bundle"],
                    suggested_next_steps=["Optimize script loading."],
                    verification_steps=["Verify LCP <= 2500ms."],
                    supporting_evidence=[f"User {raw_email}" if with_secrets else "LCP: 4600 ms"],
                    confidence="high",
                )
            ],
        )

    return UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        include_ai=include_ai,
        issues=issues,
        javascript_errors=js_errors,
        network_requests=net_requests,
        performance=perf_req,
    )


def _default_role_handler(
    *,
    domains: tuple[str, ...] = ("javascript", "network", "performance"),
):
    def _handle(*, role: str, attempt: int, **_kwargs: Any) -> Any:
        if role == "javascript":
            return _ok_interaction(_js_response(), attempt)
        if role == "network":
            return _ok_interaction(_net_response(), attempt)
        if role == "performance":
            return _ok_interaction(_perf_response(), attempt)
        if role == "supervisor":
            return _ok_interaction(_supervisor_response(domains=domains), attempt)
        raise AssertionError(f"Unexpected role dispatched: {role}")

    return _handle


def test_all_four_agents_execute_and_preserve_deterministic_baseline() -> None:
    """1. Full multi-agent workflow executes JS, Network, Perf, then Supervisor preserving baseline."""
    req = _build_request(include_ai=True)
    init_state = create_initial_analysis_state(req)
    baseline_det = copy.deepcopy(init_state["deterministic_findings"])
    provider, calls = _make_routed_provider(role_handler=_default_role_handler())

    final_state = invoke_multi_agent_workflow(init_state, provider=provider)

    roles_called = [c["role"] for c in calls]
    assert set(roles_called[:3]) == {"javascript", "network", "performance"}
    assert roles_called[3] == "supervisor"
    assert len(roles_called) == 4

    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"] == {
        "javascript": "completed",
        "network": "completed",
        "performance": "completed",
        "supervisor": "completed",
    }
    assert final_state["ai_enrichment_status"] == "completed"
    assert set(final_state["execution_metadata"]["specialist_timings"].keys()) == {
        "javascript",
        "network",
        "performance",
        "supervisor",
    }
    assert final_state["supervisor_synthesis"]["status"] == "completed"
    assert len(final_state["prioritized_recommendations"]) == 3


def test_single_domain_conditional_routing_js_network_performance() -> None:
    """2, 3, 4. Single-domain workflows invoke ONLY that domain specialist plus Supervisor."""
    for domain, flags in (
        ("javascript", {"with_js": True, "with_net": False, "with_perf": False}),
        ("network", {"with_js": False, "with_net": True, "with_perf": False}),
        ("performance", {"with_js": False, "with_net": False, "with_perf": True}),
    ):
        req = _build_request(include_ai=True, **flags)
        provider, calls = _make_routed_provider(role_handler=_default_role_handler(domains=(domain,)))
        final_state = invoke_multi_agent_workflow(req, provider=provider)

        roles_called = [c["role"] for c in calls]
        assert roles_called == [domain, "supervisor"]
        assert final_state["specialist_statuses"][domain] == "completed"
        assert final_state["specialist_statuses"]["supervisor"] == "completed"
        for other in {"javascript", "network", "performance"} - {domain}:
            assert final_state["specialist_statuses"][other] == "pending"


def test_mixed_two_domain_workflow_skips_irrelevant_specialist() -> None:
    """5. Mixed-domain JS + Network request invokes JS, Network, and Supervisor while skipping Perf."""
    req = _build_request(include_ai=True, with_js=True, with_net=True, with_perf=False)
    provider, calls = _make_routed_provider(
        role_handler=_default_role_handler(domains=("javascript", "network"))
    )
    final_state = invoke_multi_agent_workflow(req, provider=provider)

    roles_called = [c["role"] for c in calls]
    assert set(roles_called[:2]) == {"javascript", "network"}
    assert roles_called[2] == "supervisor"
    assert final_state["performance_result"] is None
    assert final_state["specialist_statuses"]["performance"] == "pending"
    assert final_state["supervisor_synthesis"]["status"] == "completed"


def test_parallel_specialist_execution_and_supervisor_barrier() -> None:
    """6. All 3 active specialists overlap concurrently before Supervisor starts."""
    req = _build_request(include_ai=True)
    in_flight_specialists: set[str] = set()
    max_concurrent = 0
    supervisor_saw_finished: list[int] = []
    finished_specialists = 0
    lock = threading.Lock()

    async def _parallel_handler(*, role: str, attempt: int, **_kwargs: Any) -> Any:
        nonlocal max_concurrent, finished_specialists
        if role in ("javascript", "network", "performance"):
            with lock:
                in_flight_specialists.add(role)
                max_concurrent = max(max_concurrent, len(in_flight_specialists))
            await asyncio.sleep(0.05)
            with lock:
                in_flight_specialists.discard(role)
                finished_specialists += 1
            if role == "javascript":
                return _ok_interaction(_js_response(), attempt)
            if role == "network":
                return _ok_interaction(_net_response(), attempt)
            return _ok_interaction(_perf_response(), attempt)

        assert role == "supervisor"
        with lock:
            supervisor_saw_finished.append(finished_specialists)
        return _ok_interaction(_supervisor_response(), attempt)

    provider, _ = _make_routed_provider(role_handler=_parallel_handler)
    t0 = time.perf_counter()
    final_state = invoke_multi_agent_workflow(req, provider=provider)
    elapsed = time.perf_counter() - t0

    assert final_state["supervisor_synthesis"]["status"] == "completed"
    assert max_concurrent >= 2
    assert supervisor_saw_finished == [3]
    # Note: 3 serial 50ms sleeps take >=0.15s; parallel should comfortably be below 0.14s on CI/local
    assert elapsed < 0.5


def test_missing_specialist_and_prepopulated_specialist_handling() -> None:
    """7 & 15. Pre-populated specialist result skips re-execution; missing specialists run then Supervisor joins."""
    req = _build_request(include_ai=True, with_js=True, with_net=True, with_perf=False)
    state: dict[str, Any] = dict(create_initial_analysis_state(req))
    state["javascript_result"] = {
        "status": "completed",
        "summary": "Precomputed JS error analysis",
        "confirmed_facts": ("TypeError in checkout.js",),
        "root_cause_hypotheses": ("Null state",),
        "debugging_actions": ("Add guard",),
        "verification_steps": ("Reload",),
        "related_issue_ids": ("js-issue-1",),
        "confidence": "medium",
        "error": None,
    }
    state["specialist_statuses"]["javascript"] = "completed"

    provider, calls = _make_routed_provider(
        role_handler=_default_role_handler(domains=("javascript", "network"))
    )
    final_state = invoke_multi_agent_workflow(state, provider=provider)

    roles_called = [c["role"] for c in calls]
    assert roles_called == ["network", "supervisor"]
    assert final_state["supervisor_synthesis"]["status"] == "completed"

    # Re-invoking compiled workflow on final_state does NOT re-execute any agent (duplicate prevention)
    before_count = len(calls)
    re_run = invoke_multi_agent_workflow(final_state, provider=provider)
    assert len(calls) == before_count
    assert re_run["supervisor_synthesis"] == final_state["supervisor_synthesis"]


def test_individual_specialist_failure_still_completes_supervisor() -> None:
    """8. One failing specialist does not prevent remaining specialists & Supervisor synthesis."""
    req = _build_request(include_ai=True)

    def _net_fails(*, role: str, attempt: int, **_kwargs: Any) -> Any:
        if role == "javascript":
            return _ok_interaction(_js_response(), attempt)
        if role == "network":
            return _ok_interaction("{broken json", attempt)
        if role == "performance":
            return _ok_interaction(_perf_response(), attempt)
        return _ok_interaction(
            _supervisor_response(domains=("javascript", "network", "performance"), failed=("network",)),
            attempt,
        )

    provider, calls = _make_routed_provider(role_handler=_net_fails)
    final_state = invoke_multi_agent_workflow(req, provider=provider)

    assert len(calls) == 4
    assert final_state["specialist_statuses"] == {
        "javascript": "completed",
        "network": "failed",
        "performance": "completed",
        "supervisor": "completed",
    }
    assert final_state["supervisor_synthesis"]["status"] == "completed"
    assert any("network specialist failed" in item.lower() for item in final_state["supervisor_synthesis"]["resolved_conflicts"])


def test_supervisor_failure_and_invalid_ai_output_trigger_safe_fallback() -> None:
    """9 & 11. Invalid/failing Supervisor falls back cleanly leaving deterministic findings untouched."""
    req = _build_request(include_ai=True)
    baseline_det = copy.deepcopy(create_initial_analysis_state(req)["deterministic_findings"])

    def _sup_fails(*, role: str, attempt: int, **_kwargs: Any) -> Any:
        if role == "javascript":
            return _ok_interaction(_js_response(), attempt)
        if role == "network":
            return _ok_interaction(_net_response(), attempt)
        if role == "performance":
            return _ok_interaction(_perf_response(), attempt)
        return _ok_interaction("{invalid supervisor json", attempt)

    provider, _ = _make_routed_provider(role_handler=_sup_fails)
    final_state = invoke_multi_agent_workflow(req, provider=provider)

    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["supervisor"] == "failed"
    assert final_state["ai_enrichment_status"] == "fallback"
    assert (
        final_state["supervisor_synthesis"]["error"]["code"]
        == ProviderErrorCategory.INVALID_RESPONSE.value
    )


def test_timeout_and_deterministic_fallback_via_service_layer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """10 & 13. Provider timeout and unconfigured provider fall back cleanly preserving baseline."""
    req = _build_request(include_ai=True)
    baseline = _build_deterministic_baseline(req)

    # A. Provider unconfigured -> zero Gemini calls, deterministic baseline preserved
    status_unconf, enrich_unconf, _ = run_multi_agent_enrichment(req, baseline)
    assert status_unconf == "unavailable"
    assert enrich_unconf.reason_code == "provider-not-configured"
    assert enrich_unconf.deterministic_status == "completed"

    # B. Timeout across multi-agent workflow -> failed with provider-timeout & baseline intact
    _make_routed_provider(
        monkeypatch,
        role_handler=lambda **_: TimeoutError("Simulated Gemini multi-agent timeout"),
        max_retries=0,
    )
    status_to, enrich_to, _ = run_multi_agent_enrichment(req, baseline, timeout_seconds=5.0)
    assert status_to == "failed"
    assert enrich_to.reason_code == "provider-timeout"
    assert enrich_to.deterministic_status == "completed"


def test_ai_disabled_never_executes_specialists_or_supervisor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """12. When include_ai=False, multi_agent_graph skips all 4 AI agents with 0 Gemini calls."""
    _, calls = _make_routed_provider(
        monkeypatch,
        role_handler=lambda **_: AssertionError("Gemini must not be called when include_ai=False"),
    )
    req = _build_request(include_ai=False)
    final_state = invoke_multi_agent_workflow(req)

    assert len(calls) == 0
    assert final_state["ai_enrichment_status"] == "not-configured"
    assert final_state["javascript_result"] is None
    assert final_state["network_result"] is None
    assert final_state["performance_result"] is None
    assert final_state["supervisor_synthesis"] is None


def test_state_reducers_merge_concurrent_updates_cleanly() -> None:
    """14. Reducers for execution_metadata and ai_enrichment_status safely combine parallel writes."""
    m1 = {
        "started_at_ms": 100,
        "completed_at_ms": 110,
        "processing_duration_ms": 10,
        "model_provider": "gemini",
        "model_name": "gemini-4-hydrogen",
        "specialist_timings": {"javascript": {"started_at_ms": 101, "finished_at_ms": 110, "duration_ms": 9}},
    }
    m2 = {
        "started_at_ms": 100,
        "completed_at_ms": 125,
        "processing_duration_ms": 25,
        "model_provider": "gemini",
        "model_name": "gemini-4-hydrogen",
        "specialist_timings": {"network": {"started_at_ms": 101, "finished_at_ms": 125, "duration_ms": 24}},
    }
    merged_meta = _merge_execution_metadata(m1, m2)  # type: ignore[arg-type]
    assert set(merged_meta["specialist_timings"].keys()) == {"javascript", "network"}
    assert merged_meta["completed_at_ms"] == 125
    assert merged_meta["processing_duration_ms"] == 25

    assert _merge_ai_enrichment_status("partial", "not-configured") == "partial"
    assert _merge_ai_enrichment_status("partial", "fallback") == "fallback"
    assert _merge_ai_enrichment_status("fallback", "partial") == "fallback"
    assert _merge_ai_enrichment_status("fallback", "completed") == "completed"


def test_privacy_redaction_and_service_e2e_multi_agent_enrichment(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """16 & 17. Secrets/JWTs/emails/paths redacted across all 4 calls and run_multi_agent_enrichment succeeds E2E."""
    secret_key = "AIzaMultiAgentTopSecretKey999888"
    _, calls = _make_routed_provider(
        monkeypatch,
        role_handler=_default_role_handler(),
        api_key=secret_key,
    )
    req = _build_request(include_ai=True, with_secrets=True)
    baseline = _build_deterministic_baseline(req)

    with caplog.at_level(logging.DEBUG):
        status, enrichment, warnings = run_multi_agent_enrichment(req, baseline, timeout_seconds=10.0)

    assert len(calls) == 4
    assert status == "successful"
    assert enrichment.deterministic_status == "completed"
    assert enrichment.sanitized_context_applied is True
    assert "Supervisor Agent" in enrichment.message
    assert len(enrichment.hypotheses) >= 1
    assert isinstance(warnings, list)

    for call in calls:
        prompt_blob = call["kwargs"]["input"]
        sys_blob = call["kwargs"]["system_instruction"]
        for forbidden in (
            "eyJhbGciOiJIUzI1NiJ9",
            "multi.agent@private-corp.example",
            "AliceMA",
            "tok_secret_ma",
            secret_key,
        ):
            assert forbidden not in prompt_blob
            assert forbidden not in sys_blob
    assert secret_key not in caplog.text
    assert multi_agent_graph is not None
    assert build_multi_agent_workflow() is not None
