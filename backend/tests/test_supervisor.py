"""Stage 8.6.4 tests for the Supervisor Agent LangGraph synthesis node."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from types import SimpleNamespace
from typing import Any

import pytest
from pydantic import SecretStr

from app.ai import (
    DevLensAIError,
    GeminiDiagnosticProvider,
    ProviderErrorCategory,
    adapt_unified_analysis_to_state,
    build_supervisor_context,
    create_initial_analysis_state,
    invoke_devlens_workflow,
    invoke_supervisor_workflow,
    supervisor_node,
    synthesize_with_supervisor,
)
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
    RootCauseHypothesis,
    UnifiedAnalysisRequest,
)


def _make_ready_provider(
    monkeypatch: pytest.MonkeyPatch | None = None,
    *,
    handler: Any,
    api_key: str = "AIzaDummySupervisorSecretKey123456",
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


def _ok_interaction(payload: str, idx: int = 1) -> SimpleNamespace:
    return SimpleNamespace(
        id=f"inter_sup_{idx}",
        status="completed",
        output_text=payload,
        errors=None,
        usage=SimpleNamespace(total_input_tokens=320, total_output_tokens=190, total_tokens=510),
    )


def _build_js_parts(
    *,
    issue_id: str = "js-issue-1",
    message: str = "Cannot read properties of null (reading 'total')",
    title: str = "TypeError in checkout.js",
) -> tuple[Issue, JavaScriptErrorRecord]:
    issue = Issue(
        id=issue_id,
        fingerprint="js:TypeError:checkout.js:42",
        source="javascript",
        category="runtime-error",
        title=title,
        message=message,
        severity="high",
        timestamp=1700000001000,
        first_seen=1700000001000,
        last_seen=1700000005000,
        status="open",
        occurrence_count=3,
        metadata=JavaScriptIssueMetadata(
            kind="javascript",
            error_type="TypeError",
            error_source="uncaught-error",
            filename="https://app.example.com/checkout.js",
            line_number=42,
            column_number=11,
            stack="TypeError: fail\n    at render (https://app.example.com/checkout.js:42:11)",
            first_seen_at=1700000001000,
            last_seen_at=1700000005000,
        ),
    )
    record = JavaScriptErrorRecord(
        id="raw-js-1",
        fingerprint="js:TypeError:checkout.js:42",
        message=message,
        error_type="TypeError",
        source="uncaught-error",
        filename="https://app.example.com/checkout.js",
        line_number=42,
        column_number=11,
        timestamp=1700000001000,
        last_seen_at=1700000005000,
        occurrence_count=3,
        severity="High",
        status="Pending",
    )
    return issue, record


def _build_net_parts(
    *,
    issue_id: str = "net-issue-1",
    req_id: str = "req-1",
    status_code: int = 500,
    duration: int = 2400,
    error_reason: str | None = None,
) -> tuple[Issue, NetworkRequest]:
    issue = Issue(
        id=issue_id,
        fingerprint=f"net:POST:{status_code}:https://api.example.com/orders",
        source="network",
        category="server-error" if status_code >= 500 else "client-error",
        title=f"POST /orders returned {status_code}",
        message=f"HTTP {status_code} on POST /orders",
        severity="critical" if status_code >= 500 else "medium",
        timestamp=1700000002000,
        first_seen=1700000002000,
        last_seen=1700000006000,
        status="open",
        occurrence_count=2,
        metadata=NetworkIssueMetadata(
            kind="network",
            request_id=req_id,
            url="https://api.example.com/orders",
            method="POST",
            status_code=status_code,
            status_text="Internal Server Error" if status_code >= 500 else "Error",
            resource_type="fetch",
            duration=duration,
            error_reason=error_reason,
        ),
    )
    req = NetworkRequest(
        id=req_id,
        url="https://api.example.com/orders",
        method="POST",
        status_code=status_code,
        status_text="Internal Server Error" if status_code >= 500 else "Error",
        resource_type="fetch",
        duration=duration,
        timestamp=1700000002000,
        success=False,
        has_status_code=status_code > 0,
        confirmed_failure=True,
        error_reason=error_reason,
    )
    return issue, req


def _build_perf_payload(*, finding_id: str = "perf-lcp-poor") -> PerformanceAnalysisRequest:
    finding = PerformanceFinding(
        id=finding_id,
        category="core-web-vitals",
        severity="high",
        priority_group="critical-high",
        metric_or_resource="LCP",
        observed_value="4600 ms",
        title="Poor Largest Contentful Paint (LCP)",
        simple_explanation="LCP took 4600 ms, exceeding 4000 ms.",
        why_it_matters="Slow main content rendering degrades startup usability.",
        possible_causes=["Heavy checkout bundle or slow API response."],
        suggested_next_steps=["Inspect DevTools Performance waterfall."],
        verification_steps=["Confirm LCP <= 2500 ms."],
        supporting_evidence=["LCP: 4600 ms"],
        confidence="high",
    )
    return PerformanceAnalysisRequest(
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
                    value=160.0, rating="good", supported=True, is_finalized=True, sample_count=1
                ),
                cls=PerformanceMetricObservation(
                    value=0.05, rating="good", supported=True, is_finalized=True, sample_count=1
                ),
            ),
            long_task_summary=LongTaskSummary(
                count=2, total_blocking_time_ms=190, max_duration_ms=135, is_repeated=False, rating="needs-improvement"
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
                    transfer_size=240000,
                    has_detailed_timing=True,
                    timestamp=1700000002000,
                )
            ],
            resource_summary=PerformanceResourceSummary(
                total_resources_observed=8,
                avg_resource_duration_ms=260,
                detailed_timing_resource_count=8,
                by_category=[
                    ResourceCategorySummary(
                        category="script",
                        label="Scripts",
                        count=4,
                        percentage=50,
                        avg_duration_ms=340,
                        max_duration_ms=920,
                        total_transfer_bytes=420000,
                    )
                ],
            ),
        ),
        deterministic_findings=[finding],
    )


def _full_multi_state(
    *,
    include_ai: bool = True,
    with_js: bool = True,
    with_net: bool = True,
    with_perf: bool = True,
    js_status: str = "completed",
    net_status: str = "completed",
    perf_status: str = "completed",
) -> dict[str, Any]:
    issues: list[Issue] = []
    js_errors: list[JavaScriptErrorRecord] = []
    net_reqs: list[NetworkRequest] = []
    perf_req: PerformanceAnalysisRequest | None = None

    if with_js:
        ji, jr = _build_js_parts()
        issues.append(ji)
        js_errors.append(jr)
    if with_net:
        ni, nr = _build_net_parts()
        issues.append(ni)
        net_reqs.append(nr)
    if with_perf:
        perf_req = _build_perf_payload()

    request = UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        include_ai=include_ai,
        issues=issues,
        javascript_errors=js_errors,
        network_requests=net_reqs,
        performance=perf_req,
    )
    state: dict[str, Any] = dict(adapt_unified_analysis_to_state(request))

    if with_js:
        if js_status == "completed":
            state["javascript_result"] = {
                "status": "completed",
                "summary": "TypeError in checkout.js when reading 'total'.",
                "confirmed_facts": ("TypeError observed at checkout.js:42",),
                "root_cause_hypotheses": ("Nullable checkout object when reading 'total'",),
                "debugging_actions": ("Add defensive null check before accessing cart.total.",),
                "verification_steps": ("Reload checkout and confirm zero JS errors.",),
                "related_issue_ids": ("js-issue-1",),
                "confidence": "medium",
                "error": None,
            }
        elif js_status == "failed":
            state["javascript_result"] = {
                "status": "failed",
                "summary": "JS analyst failed.",
                "confirmed_facts": (),
                "root_cause_hypotheses": (),
                "debugging_actions": (),
                "verification_steps": (),
                "related_issue_ids": (),
                "confidence": "low",
                "error": {"code": "TIMEOUT", "message": "JS specialist timed out.", "retryable": True},
            }
        state["specialist_statuses"]["javascript"] = js_status

    if with_net:
        if net_status == "completed":
            state["network_result"] = {
                "status": "completed",
                "summary": "POST /orders returned HTTP 500 in 2400ms.",
                "confirmed_facts": ("POST /orders returned HTTP 500",),
                "likely_causes": ("Backend order handler failure delayed response and returned 500.",),
                "debugging_actions": ("Inspect backend /orders logs for the 500 exception.",),
                "verification_steps": ("Confirm POST /orders returns HTTP 2xx.",),
                "related_issue_ids": ("net-issue-1",),
                "related_request_ids": ("req-1",),
                "confidence": "high",
                "error": None,
            }
        elif net_status == "failed":
            state["network_result"] = {
                "status": "failed",
                "summary": "Network analyst failed.",
                "confirmed_facts": (),
                "likely_causes": (),
                "debugging_actions": (),
                "verification_steps": (),
                "related_issue_ids": (),
                "related_request_ids": (),
                "confidence": "low",
                "error": {"code": "TIMEOUT", "message": "Network specialist timed out.", "retryable": True},
            }
        state["specialist_statuses"]["network"] = net_status

    if with_perf:
        if perf_status == "completed":
            state["performance_result"] = {
                "status": "completed",
                "summary": "LCP measured 4600ms (poor) alongside slow script/blocking activity.",
                "bottleneck_summary": ("Poor LCP (4600ms)",),
                "confirmed_facts": ("LCP observed at 4600 ms",),
                "root_cause_hypotheses": (
                    RootCauseHypothesis(
                        related_finding_ids=["perf-lcp-poor"],
                        severity="high",
                        confidence="medium",
                        title="Main-thread and script startup overhead",
                        confirmed_facts=["LCP observed at 4600 ms"],
                        possible_causes=["checkout.js load (920ms) and blocking tasks delayed LCP"],
                        recommended_actions=["Defer non-critical checkout modules."],
                        verification_steps=["Confirm LCP <= 2500ms."],
                    ),
                ),
                "optimization_actions": ("Defer non-critical checkout modules.",),
                "verification_steps": ("Confirm LCP <= 2500ms.",),
                "related_finding_ids": ("perf-lcp-poor", "cwv:lcp"),
                "confidence": "medium",
                "error": None,
            }
        elif perf_status == "failed":
            state["performance_result"] = {
                "status": "failed",
                "summary": "Performance analyst failed.",
                "bottleneck_summary": (),
                "confirmed_facts": (),
                "root_cause_hypotheses": (),
                "optimization_actions": (),
                "verification_steps": (),
                "related_finding_ids": (),
                "confidence": "low",
                "error": {"code": "INVALID_RESPONSE", "message": "Performance specialist failed.", "retryable": False},
            }
        state["specialist_statuses"]["performance"] = perf_status

    return state


def _valid_supervisor_json(
    *,
    summary: str = "Checkout exhibits a backend /orders 500 error, unguarded checkout.js TypeError, and poor 4600ms LCP.",
    beginner: str = "The checkout page hit a server error, a script crash, and slow loading.",
    technical: str = "POST /orders returned HTTP 500 (2400ms), checkout.js threw a TypeError, and LCP reached 4600ms.",
    important: list[str] | None = None,
    hyps: list[dict[str, Any]] | None = None,
    evidence: list[dict[str, Any]] | None = None,
    recs: list[dict[str, Any]] | None = None,
    specialist_refs: list[dict[str, Any]] | None = None,
    confidence: str = "medium",
    unresolved: list[str] | None = None,
    limitations: list[str] | None = None,
) -> str:
    default_ev = evidence if evidence is not None else [
        {
            "ref_id": "net-issue-1",
            "source_type": "issue",
            "domain": "network",
            "observation_summary": "POST /orders returned HTTP 500 (2400ms).",
        },
        {
            "ref_id": "js-issue-1",
            "source_type": "issue",
            "domain": "javascript",
            "observation_summary": "TypeError in checkout.js line 42.",
        },
        {
            "ref_id": "perf-lcp-poor",
            "source_type": "performance-finding",
            "domain": "performance",
            "observation_summary": "LCP observed at 4600 ms.",
        },
    ]
    default_hyps = hyps if hyps is not None else [
        {
            "title": "Failed /orders HTTP 500 may leave client checkout payload null",
            "hypothesis": "HTTP 500 on POST /orders likely omits expected fields read by checkout.js.",
            "involved_domains": ["network", "javascript"],
            "supporting_evidence_refs": [default_ev[0], default_ev[1]],
            "confidence": "medium",
            "uncertainty_notes": ["Response body was not captured."],
        }
    ]
    default_recs = recs if recs is not None else [
        {
            "priority": "critical",
            "title": "Resolve /orders HTTP 500 failure",
            "description": "Server 500 blocks checkout completion and precedes client errors.",
            "related_domain": "network",
            "supporting_evidence_refs": [default_ev[0]],
            "suggested_debugging_action": "Inspect backend /orders exception logs and fix server handler.",
            "verification_step": "Verify POST /orders returns HTTP 2xx.",
        },
        {
            "priority": "high",
            "title": "Add null guard in checkout.js and reduce LCP bundle",
            "description": "Guard null state reads and optimize critical rendering path.",
            "related_domain": "cross-domain",
            "supporting_evidence_refs": [default_ev[1], default_ev[2]],
            "suggested_debugging_action": "Validate API payload before accessing total and split non-critical JS.",
            "verification_step": "Confirm zero TypeErrors and LCP <= 2500ms.",
        },
    ]
    default_spec_refs = specialist_refs if specialist_refs is not None else [
        {"domain": "javascript", "status": "completed", "title": "checkout.js TypeError", "evidence_ref_ids": ["js-issue-1"]},
        {"domain": "network", "status": "completed", "title": "POST /orders 500", "evidence_ref_ids": ["net-issue-1"]},
        {"domain": "performance", "status": "completed", "title": "Poor LCP 4600ms", "evidence_ref_ids": ["perf-lcp-poor"]},
    ]
    return json.dumps(
        {
            "overall_diagnosis_summary": summary,
            "beginner_explanation": beginner,
            "technical_explanation": technical,
            "most_important_issues": important or ["POST /orders HTTP 500", "TypeError in checkout.js", "LCP 4600ms"],
            "cross_domain_hypotheses": default_hyps,
            "supporting_evidence": default_ev,
            "prioritized_recommendations": default_recs,
            "related_specialist_findings": default_spec_refs,
            "confidence": confidence,
            "unresolved_issues": unresolved or [],
            "unresolved_questions_and_limitations": limitations or ["Backend logs and response bodies unavailable."],
        }
    )


def test_all_three_specialists_consolidated_into_unified_synthesis() -> None:
    """1. All three specialists returning valid outputs produce complete Supervisor state update."""
    state = _full_multi_state(include_ai=True)
    baseline_det = copy.deepcopy(state["deterministic_findings"])
    provider, calls = _make_ready_provider(handler=lambda **_: _ok_interaction(_valid_supervisor_json(), 1))

    final_state = invoke_supervisor_workflow(state, provider=provider)

    assert len(calls) == 1
    assert calls[0]["store"] is False
    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["supervisor"] == "completed"
    assert final_state["ai_enrichment_status"] == "completed"
    assert "supervisor" in final_state["execution_metadata"]["specialist_timings"]

    sup = final_state["supervisor_synthesis"]
    assert sup is not None
    assert sup["status"] == "completed"
    assert "500" in sup["executive_summary"]
    assert len(sup["correlations"]) == 1
    assert sup["correlations"][0]["domains"] == ("network", "javascript")
    assert len(final_state["prioritized_recommendations"]) == 2
    assert final_state["prioritized_recommendations"][0]["priority"] == "critical"
    assert final_state["prioritized_recommendations"][0]["rank"] == 1


def test_javascript_only_supervisor_synthesis() -> None:
    """2. JavaScript-only state consolidates JS specialist cleanly without absent-domain claims."""
    state = _full_multi_state(include_ai=True, with_js=True, with_net=False, with_perf=False)
    js_ev = [{"ref_id": "js-issue-1", "source_type": "issue", "domain": "javascript", "observation_summary": "TypeError in checkout.js"}]
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                summary="Single-domain JavaScript issue: TypeError in checkout.js.",
                hyps=[
                    {
                        "title": "Nullable state read in checkout.js",
                        "hypothesis": "Client state may be null before data load completes.",
                        "involved_domains": ["javascript"],
                        "supporting_evidence_refs": js_ev,
                        "confidence": "medium",
                        "uncertainty_notes": [],
                    }
                ],
                evidence=js_ev,
                recs=[
                    {
                        "priority": "high",
                        "title": "Add null check in checkout.js",
                        "description": "TypeError occurs repeatedly on checkout.",
                        "related_domain": "javascript",
                        "supporting_evidence_refs": js_ev,
                        "suggested_debugging_action": "Guard null payload before reading total.",
                        "verification_step": "Reload checkout with zero console errors.",
                    }
                ],
                specialist_refs=[
                    {"domain": "javascript", "status": "completed", "title": "JS TypeError", "evidence_ref_ids": ["js-issue-1"]},
                ],
            ),
            2,
        )
    )
    final_state = invoke_supervisor_workflow(state, provider=provider)
    assert final_state["supervisor_synthesis"]["status"] == "completed"
    assert final_state["prioritized_recommendations"][0]["domain"] == "javascript"


def test_network_only_supervisor_synthesis() -> None:
    """3. Network-only state synthesizes Network specialist findings without inventing JS/Perf issues."""
    state = _full_multi_state(include_ai=True, with_js=False, with_net=True, with_perf=False)
    net_ev = [{"ref_id": "net-issue-1", "source_type": "issue", "domain": "network", "observation_summary": "POST /orders returned 500."}]
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                summary="Network failure: POST /orders returned HTTP 500.",
                hyps=[
                    {
                        "title": "Server handler error on /orders",
                        "hypothesis": "Upstream backend failed during order processing.",
                        "involved_domains": ["network"],
                        "supporting_evidence_refs": net_ev,
                        "confidence": "high",
                        "uncertainty_notes": [],
                    }
                ],
                evidence=net_ev,
                recs=[
                    {
                        "priority": "critical",
                        "title": "Inspect /orders 500 failure",
                        "description": "Backend returned 500.",
                        "related_domain": "network",
                        "supporting_evidence_refs": net_ev,
                        "suggested_debugging_action": "Check server application logs for /orders.",
                        "verification_step": "Verify HTTP 2xx on /orders.",
                    }
                ],
                specialist_refs=[
                    {"domain": "network", "status": "completed", "title": "POST /orders 500", "evidence_ref_ids": ["net-issue-1"]},
                ],
            ),
            3,
        )
    )
    final_state = invoke_supervisor_workflow(state, provider=provider)
    assert final_state["supervisor_synthesis"]["status"] == "completed"
    assert final_state["prioritized_recommendations"][0]["related_issue_ids"] == ("net-issue-1",)


def test_performance_only_supervisor_synthesis() -> None:
    """4. Performance-only state synthesizes Performance specialist findings and optimization priorities."""
    state = _full_multi_state(include_ai=True, with_js=False, with_net=False, with_perf=True)
    perf_ev = [{"ref_id": "perf-lcp-poor", "source_type": "performance-finding", "domain": "performance", "observation_summary": "LCP observed at 4600 ms."}]
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                summary="Performance issue: LCP exceeded 4000ms at 4600ms.",
                hyps=[
                    {
                        "title": "Startup script and asset delay impact LCP",
                        "hypothesis": "Large script transfer may delay LCP.",
                        "involved_domains": ["performance"],
                        "supporting_evidence_refs": perf_ev,
                        "confidence": "medium",
                        "uncertainty_notes": [],
                    }
                ],
                evidence=perf_ev,
                recs=[
                    {
                        "priority": "high",
                        "title": "Optimize LCP critical path",
                        "description": "LCP measured 4600ms.",
                        "related_domain": "performance",
                        "supporting_evidence_refs": perf_ev,
                        "suggested_debugging_action": "Defer non-critical checkout scripts.",
                        "verification_step": "Verify LCP <= 2500ms.",
                    }
                ],
                specialist_refs=[
                    {"domain": "performance", "status": "completed", "title": "Poor LCP", "evidence_ref_ids": ["perf-lcp-poor"]},
                ],
            ),
            4,
        )
    )
    final_state = invoke_supervisor_workflow(state, provider=provider)
    assert final_state["supervisor_synthesis"]["status"] == "completed"
    assert final_state["prioritized_recommendations"][0]["related_finding_ids"] == ("perf-lcp-poor",)


def test_multiple_correlated_findings_across_all_three_domains() -> None:
    """5. Cross-domain JS<->Network, JS<->Perf, and Network<->Perf correlations are validated cleanly."""
    state = _full_multi_state(include_ai=True)
    ev_net = {"ref_id": "net-issue-1", "source_type": "issue", "domain": "network", "observation_summary": "POST /orders 500 in 2400ms"}
    ev_js = {"ref_id": "js-issue-1", "source_type": "issue", "domain": "javascript", "observation_summary": "TypeError in checkout.js"}
    ev_perf = {"ref_id": "perf-lcp-poor", "source_type": "performance-finding", "domain": "performance", "observation_summary": "LCP 4600ms with 920ms script"}

    multi_corr = _valid_supervisor_json(
        evidence=[ev_net, ev_js, ev_perf],
        hyps=[
            {
                "title": "Network 500 error triggers frontend null dereference",
                "hypothesis": "HTTP 500 on /orders precedes unguarded TypeError in checkout.js.",
                "involved_domains": ["network", "javascript"],
                "supporting_evidence_refs": [ev_net, ev_js],
                "confidence": "medium",
                "uncertainty_notes": [],
            },
            {
                "title": "Slow endpoint latency and blocking script elevate LCP",
                "hypothesis": "2400ms backend latency plus checkout script work may contribute to 4600ms LCP.",
                "involved_domains": ["network", "performance", "javascript"],
                "supporting_evidence_refs": [ev_net, ev_perf, ev_js],
                "confidence": "medium",
                "uncertainty_notes": [],
            },
        ],
    )
    provider, _ = _make_ready_provider(handler=lambda **_: _ok_interaction(multi_corr, 5))
    final_state = invoke_supervisor_workflow(state, provider=provider)
    assert len(final_state["supervisor_synthesis"]["correlations"]) == 2

    # Absent-domain relationship MUST be rejected safely
    js_only_state = _full_multi_state(include_ai=True, with_js=True, with_net=False, with_perf=False)
    invented_domain_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                evidence=[ev_js],
                hyps=[
                    {
                        "title": "Invented network link",
                        "hypothesis": "Network error caused JS crash.",
                        "involved_domains": ["javascript", "network"],
                        "supporting_evidence_refs": [ev_js],
                        "confidence": "low",
                        "uncertainty_notes": [],
                    }
                ],
                recs=[],
                specialist_refs=[],
            ),
            51,
        )
    )
    bad = invoke_supervisor_workflow(js_only_state, provider=invented_domain_provider)
    assert bad["supervisor_synthesis"]["status"] == "failed"


def test_conflicting_specialist_hypotheses_preserved_transparently() -> None:
    """6. Conflicting specialist hypotheses are recorded in resolved_conflicts/warnings."""
    state = _full_multi_state(include_ai=True)
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                unresolved=[
                    "JS specialist attributes crash to client null initialization whereas Network specialist flags HTTP 500 response payload."
                ],
                limitations=["Client timing order between /orders failure and render was not directly recorded."],
            ),
            6,
        )
    )
    final_state = invoke_supervisor_workflow(state, provider=provider)
    sup = final_state["supervisor_synthesis"]
    assert sup["status"] == "completed"
    assert any("conflicting" in c.lower() or "whereas" in c.lower() for c in sup["resolved_conflicts"])


def test_missing_specialist_results_cannot_be_fabricated() -> None:
    """7. Missing network/performance specialists succeed cleanly when omitted, rejecting fabricated completed refs."""
    state = _full_multi_state(include_ai=True, with_js=True, with_net=False, with_perf=False)
    js_ev = [{"ref_id": "js-issue-1", "source_type": "issue", "domain": "javascript", "observation_summary": "TypeError"}]

    fabricated_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                evidence=js_ev,
                hyps=[],
                recs=[],
                specialist_refs=[
                    {"domain": "javascript", "status": "completed", "title": "JS ok", "evidence_ref_ids": ["js-issue-1"]},
                    {"domain": "network", "status": "completed", "title": "Invented network result", "evidence_ref_ids": []},
                ],
            ),
            7,
        )
    )
    rejected = invoke_supervisor_workflow(state, provider=fabricated_provider)
    assert rejected["supervisor_synthesis"]["status"] == "failed"


def test_one_specialist_failing_preserves_failure_and_consolidates_others() -> None:
    """8. One failed specialist does not block synthesis of working specialists and preserves failure details."""
    state = _full_multi_state(
        include_ai=True, with_js=True, with_net=True, with_perf=True, net_status="failed"
    )
    ev_js = {"ref_id": "js-issue-1", "source_type": "issue", "domain": "javascript", "observation_summary": "TypeError"}
    ev_perf = {"ref_id": "perf-lcp-poor", "source_type": "performance-finding", "domain": "performance", "observation_summary": "LCP 4600ms"}

    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                summary="Consolidated JS and Performance analyses while Network analyst timed out.",
                evidence=[ev_js, ev_perf],
                hyps=[
                    {
                        "title": "JS runtime error and poor LCP observed",
                        "hypothesis": "Script work may contribute to both TypeError and slow LCP.",
                        "involved_domains": ["javascript", "performance"],
                        "supporting_evidence_refs": [ev_js, ev_perf],
                        "confidence": "medium",
                        "uncertainty_notes": [],
                    }
                ],
                recs=[
                    {
                        "priority": "high",
                        "title": "Guard checkout.js and reduce bundle impact",
                        "description": "Address client TypeError and LCP simultaneously.",
                        "related_domain": "cross-domain",
                        "supporting_evidence_refs": [ev_js, ev_perf],
                        "suggested_debugging_action": "Fix null check and defer non-critical scripts.",
                        "verification_step": "Verify zero JS errors and LCP <= 2500ms.",
                    }
                ],
                specialist_refs=[
                    {"domain": "javascript", "status": "completed", "title": "JS TypeError", "evidence_ref_ids": ["js-issue-1"]},
                    {"domain": "network", "status": "failed", "title": "Network analyst failed", "evidence_ref_ids": []},
                    {"domain": "performance", "status": "completed", "title": "Poor LCP", "evidence_ref_ids": ["perf-lcp-poor"]},
                ],
                unresolved=["Network Diagnosis Analyst timed out."],
            ),
            8,
        )
    )
    final_state = invoke_supervisor_workflow(state, provider=provider)
    assert "SPECIALIST FAILURES PRESENT (network)" in calls[0]["system_instruction"]
    sup = final_state["supervisor_synthesis"]
    assert sup["status"] == "completed"
    assert any("network specialist failed" in note.lower() or "timed out" in note.lower() for note in sup["resolved_conflicts"])


def test_all_specialists_failing_rejects_high_confidence_and_preserves_notes() -> None:
    """9. When all specialists fail, high confidence is rejected and low-confidence deterministic fallback succeeds."""
    state = _full_multi_state(
        include_ai=True, js_status="failed", net_status="failed", perf_status="failed"
    )
    ev_js = {"ref_id": "js-issue-1", "source_type": "issue", "domain": "javascript", "observation_summary": "TypeError in deterministic telemetry"}

    high_conf_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                evidence=[ev_js],
                hyps=[],
                recs=[],
                specialist_refs=[],
                confidence="high",
            ),
            91,
        )
    )
    rejected = invoke_supervisor_workflow(state, provider=high_conf_provider)
    assert rejected["supervisor_synthesis"]["status"] == "failed"
    assert len(rejected["supervisor_synthesis"]["resolved_conflicts"]) == 3

    low_conf_provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                summary="All specialists failed; summarizing deterministic findings cautiously.",
                evidence=[ev_js],
                hyps=[],
                recs=[],
                specialist_refs=[
                    {"domain": "javascript", "status": "failed", "title": "JS failed", "evidence_ref_ids": []},
                    {"domain": "network", "status": "failed", "title": "Network failed", "evidence_ref_ids": []},
                    {"domain": "performance", "status": "failed", "title": "Perf failed", "evidence_ref_ids": []},
                ],
                confidence="low",
                unresolved=["All three specialist agents failed before synthesis."],
            ),
            92,
        )
    )
    accepted = invoke_supervisor_workflow(state, provider=low_conf_provider)
    assert "ALL SPECIALISTS FAILED" in calls[0]["system_instruction"]
    assert accepted["supervisor_synthesis"]["status"] == "completed"
    assert accepted["supervisor_synthesis"]["confidence"] == "low"
    assert any("javascript specialist failed" in item.lower() for item in accepted["supervisor_synthesis"]["resolved_conflicts"])


def test_duplicate_recommendations_consolidated_without_duplication() -> None:
    """10. Duplicate findings/recommendations emitted in Supervisor payload are deduplicated cleanly."""
    state = _full_multi_state(include_ai=True)
    ev = [{"ref_id": "net-issue-1", "source_type": "issue", "domain": "network", "observation_summary": "POST /orders 500"}]
    dup_rec = {
        "priority": "critical",
        "title": "Fix /orders HTTP 500",
        "description": "Resolves primary backend blocker.",
        "related_domain": "network",
        "supporting_evidence_refs": ev,
        "suggested_debugging_action": "Inspect backend /orders error logs.",
        "verification_step": "Confirm HTTP 200 on /orders.",
    }
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(evidence=ev, hyps=[], recs=[dup_rec, dict(dup_rec)], specialist_refs=[]),
            10,
        )
    )
    final_state = invoke_supervisor_workflow(state, provider=provider)
    assert len(final_state["prioritized_recommendations"]) == 1
    assert final_state["prioritized_recommendations"][0]["rank"] == 1


def test_invalid_supervisor_response_falls_back_safely() -> None:
    """11. Malformed JSON or ungrounded Supervisor response triggers safe fallback preserving baseline."""
    state = _full_multi_state(include_ai=True)
    baseline_det = copy.deepcopy(state["deterministic_findings"])
    provider, _ = _make_ready_provider(handler=lambda **_: _ok_interaction("{malformed json", 11))

    final_state = invoke_supervisor_workflow(state, provider=provider)
    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["supervisor"] == "failed"
    assert (
        final_state["supervisor_synthesis"]["error"]["code"]
        == ProviderErrorCategory.INVALID_RESPONSE.value
    )


def test_gemini_timeout_triggers_supervisor_fallback_preserving_baseline() -> None:
    """12. Timeout from Gemini falls back safely while keeping deterministic findings untouched."""
    state = _full_multi_state(include_ai=True)
    baseline_det = copy.deepcopy(state["deterministic_findings"])
    provider, _ = _make_ready_provider(
        handler=lambda **_: TimeoutError("Gemini Supervisor timeout"),
        max_retries=0,
    )

    final_state = invoke_supervisor_workflow(state, provider=provider)
    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["supervisor"] == "failed"
    assert final_state["supervisor_synthesis"]["error"]["code"] == ProviderErrorCategory.TIMEOUT.value


def test_ai_disabled_never_invokes_supervisor_or_gemini() -> None:
    """13. When include_ai=False, supervisor_node no-ops and synthesize_with_supervisor skips without Gemini."""
    state = _full_multi_state(include_ai=False)
    provider, calls = _make_ready_provider(handler=lambda **_: _ok_interaction(_valid_supervisor_json(), 13))

    assert supervisor_node(state, provider=provider) == {}
    outcome = asyncio.run(synthesize_with_supervisor(state, opted_in=False, provider=provider))
    assert outcome.supervisor_synthesis["status"] == "skipped"
    assert outcome.error_category == ProviderErrorCategory.PROVIDER_DISABLED
    assert len(calls) == 0


def test_privacy_sanitisation_blocks_unredacted_context_and_redacts_secrets(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """14. Unredacted state is refused and JWTs/emails/API keys in telemetry & specialists never reach Gemini."""
    secret_key = "AIzaSupervisorSecretNeverLeak001"
    raw_jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzdXAifQ.sigsup99"
    raw_email = "supervisor.lead@private-corp.example"

    ji, jr = _build_js_parts(
        message=f"Auth Bearer {raw_jwt} failed for {raw_email}",
        title=f"JS crash for {raw_email}",
    )
    req = UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        include_ai=True,
        issues=[ji],
        javascript_errors=[jr],
    )
    state: dict[str, Any] = dict(create_initial_analysis_state(req))
    # Inject an unsanitized string directly into javascript_result to verify supervisor defense-in-depth
    state["javascript_result"] = {
        "status": "completed",
        "summary": f"Crash affecting {raw_email} with Bearer {raw_jwt}",
        "confirmed_facts": (f"Token Bearer {raw_jwt}",),
        "root_cause_hypotheses": ("Null state",),
        "debugging_actions": ("Add guard",),
        "verification_steps": ("Reload",),
        "related_issue_ids": ("js-issue-1",),
        "confidence": "medium",
        "error": None,
    }
    state["specialist_statuses"]["javascript"] = "completed"

    tampered_state = {**state, "sanitized_context": {**state["sanitized_context"], "redaction_applied": False}}
    with pytest.raises(DevLensAIError, match="unredacted"):
        build_supervisor_context(tampered_state)

    js_ev = [{"ref_id": "js-issue-1", "source_type": "issue", "domain": "javascript", "observation_summary": "TypeError in checkout.js"}]
    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_supervisor_json(
                summary=f"Sanitized summary (echo guard {secret_key})",
                evidence=js_ev,
                hyps=[],
                recs=[],
                specialist_refs=[
                    {"domain": "javascript", "status": "completed", "title": "JS TypeError", "evidence_ref_ids": ["js-issue-1"]}
                ],
            ),
            14,
        ),
        api_key=secret_key,
    )
    with caplog.at_level(logging.DEBUG):
        final_state = invoke_supervisor_workflow(state, provider=provider)

    assert final_state["supervisor_synthesis"]["status"] == "completed"
    assert len(calls) == 1
    prompt_blob = calls[0]["input"]
    system_blob = calls[0]["system_instruction"]
    for forbidden in (raw_jwt, raw_email, secret_key):
        assert forbidden not in prompt_blob
        assert forbidden not in system_blob
        assert forbidden not in final_state["supervisor_synthesis"]["executive_summary"]
        assert forbidden not in caplog.text


def test_deterministic_findings_unchanged_via_devlens_workflow(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """15. invoke_devlens_workflow routes precomputed specialist state to Supervisor leaving deterministic findings untouched."""
    state = _full_multi_state(include_ai=True)
    baseline_det = copy.deepcopy(state["deterministic_findings"])
    _, calls = _make_ready_provider(
        monkeypatch,
        handler=lambda **_: _ok_interaction(_valid_supervisor_json(), 15),
    )

    final_state = invoke_devlens_workflow(state)

    assert len(calls) == 1
    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["deterministic_findings"]["summary"].issue_count == 2
    assert final_state["deterministic_findings"]["performance_assessment"] == "degraded"
    assert final_state["supervisor_synthesis"]["status"] == "completed"


def test_supervisor_preserves_specialist_counter_evidence_and_structured_actions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """10 & 11. Supervisor preserves specialist counter-evidence alongside structured recommendations/verifications."""
    from app.ai.service import _enrichment_from_completed_specialist_result
    from app.schemas.analysis import AIEnrichmentContextMetadata
    from app.services.analysis import _build_deterministic_baseline

    state = _full_multi_state(include_ai=True)
    state["javascript_result"] = {
        **state["javascript_result"],
        "counter_evidence_notes": (
            "Other JS modules on /checkout executed cleanly without null-read errors.",
        ),
    }
    state["network_result"] = {
        **state["network_result"],
        "counter_evidence_notes": (
            "GET /cart returned HTTP 200 OK in 45ms, weakening global outage hypotheses.",
        ),
    }

    recs = [
        {
            "priority": "critical",
            "title": "Resolve /orders HTTP 500 failure",
            "description": "Server 500 blocks checkout completion.",
            "related_domain": "network",
            "supporting_evidence_refs": [
                {
                    "ref_id": "net-issue-1",
                    "source_type": "issue",
                    "domain": "network",
                    "observation_summary": "POST /orders returned HTTP 500.",
                }
            ],
            "suggested_debugging_action": "Inspect backend /orders exception logs.",
            "verification_step": "Confirm POST /orders returns HTTP 2xx.",
            "how_to_verify": "Submit checkout form while watching DevTools Network tab.",
            "expected_observation": "POST /orders responds with HTTP 200 or 201 and valid JSON.",
        }
    ]
    _, calls = _make_ready_provider(
        monkeypatch,
        handler=lambda **_: _ok_interaction(_valid_supervisor_json(recs=recs), 16),
    )

    final_state = invoke_supervisor_workflow(state)
    assert len(calls) == 1
    sup = final_state["supervisor_synthesis"]
    assert sup["status"] == "completed"
    counter_notes = sup["counter_evidence_notes"]
    assert any("JavaScript Error Analyst:" in note and "executed cleanly" in note for note in counter_notes)
    assert any("Network Diagnosis Analyst:" in note and "HTTP 200 OK" in note for note in counter_notes)
    assert final_state["prioritized_recommendations"][0]["how_to_verify"] == (
        "Submit checkout form while watching DevTools Network tab."
    )
    assert final_state["prioritized_recommendations"][0]["expected_observation"] == (
        "POST /orders responds with HTTP 200 or 201 and valid JSON."
    )

    # Verify unknown-provenance legacy specialist fallback never infers deterministic-engine
    req = state["input_context"]["request"]
    baseline = _build_deterministic_baseline(req)
    _, fallback_enrichment, _ = _enrichment_from_completed_specialist_result(
        {
            "status": "completed",
            "summary": "Legacy summary",
            "confirmed_facts": ("Observed unexpected state transition",),
            "root_cause_hypotheses": ("State transition race condition",),
            "debugging_actions": ("Add state transition guard",),
            "verification_steps": ("Re-run checkout action",),
            "related_issue_ids": (),
            "confidence": "medium",
            "error": None,
        },
        {"warnings": ()},
        baseline,
        AIEnrichmentContextMetadata(),
        specialist_label="External Legacy Analyst",
        default_title="Legacy Analysis",
        causes_key="root_cause_hypotheses",
    )
    ev_items = fallback_enrichment.hypotheses[0].supporting_evidence_items
    assert ev_items[0].source == "source-not-specified"
    assert fallback_enrichment.recommended_actions[0].priority is None
    assert fallback_enrichment.recommended_actions[0].debugging_action == "Add state transition guard"
    assert fallback_enrichment.verification_steps[0].what_to_check == "Re-run checkout action"
