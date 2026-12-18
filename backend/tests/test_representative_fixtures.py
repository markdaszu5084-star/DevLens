"""Stage 8.3.4 representative fixture tests across DevLens schemas, LangGraph state, and AI contracts."""

from __future__ import annotations

import copy

import pytest
from langgraph.graph import END, START, StateGraph
from pydantic import ValidationError

from app.ai import (
    AIRecommendation,
    CrossDomainHypothesis,
    DevLensAnalysisState,
    EvidenceReference,
    SpecialistAnalysisOutput,
    SpecialistFindingRef,
    SupervisorSynthesisOutput,
    collect_known_evidence_ids,
    create_initial_analysis_state,
    specialist_output_to_javascript_state,
    specialist_output_to_network_state,
    specialist_output_to_performance_state,
    supervisor_output_to_state_update,
)
from app.schemas import (
    CoreWebVitalsBundle,
    DebuggingRecommendation,
    Issue,
    JavaScriptErrorRecord,
    LongTaskSummary,
    NetworkIssueMetadata,
    NetworkRequest,
    PerformanceAnalysisRequest,
    PerformanceApiSupportFlags,
    PerformanceMeasurements,
    PerformanceMetricObservation,
    PerformancePageContext,
    PerformanceResourceSummary,
    UnifiedAnalysisRequest,
)
from app.services.analysis import process_unified_analysis
from tests.test_endpoints import (
    _sample_js_events_payload,
    _sample_network_events_payload,
)
from tests.test_schemas import (
    _sample_js_issue,
    _sample_network_issue,
    _sample_performance_payload,
)


def _deterministic_rec_for_js(issue: Issue) -> DebuggingRecommendation:
    return DebuggingRecommendation(
        fingerprint=issue.fingerprint or issue.id,
        issue_id=issue.id,
        source="javascript",
        category=issue.category,
        severity=issue.severity,
        problem_description="Uncaught TypeError occurred while reading 'total' on null.",
        possible_causes=["Expected object was null at execution time."],
        potential_impact="Checkout calculation fails in client script.",
        debugging_actions=["Add null check prior to property access."],
        verification_steps=["Replay action with empty state and inspect DevLens."],
        summary="Guard null object before reading property.",
    )


def _deterministic_rec_for_network(issue: Issue) -> DebuggingRecommendation:
    return DebuggingRecommendation(
        fingerprint=issue.fingerprint or issue.id,
        issue_id=issue.id,
        source="network",
        category=issue.category,
        severity=issue.severity,
        problem_description="HTTP 500 Internal Server Error returned by backend endpoint.",
        possible_causes=["Unhandled server-side exception on /orders handler."],
        potential_impact="Order submission request fails.",
        debugging_actions=["Check server logs and response status on POST/GET /orders."],
        verification_steps=["Replay request and verify 2xx status."],
        summary="Investigate HTTP 500 response from /orders.",
    )


@pytest.fixture()
def js_records_fixture() -> list[JavaScriptErrorRecord]:
    raw_batch = _sample_js_events_payload()["events"]
    assert isinstance(raw_batch, list)
    return [JavaScriptErrorRecord.model_validate(item) for item in raw_batch]


@pytest.fixture()
def js_issue_fixture() -> Issue:
    base = Issue.model_validate(_sample_js_issue())
    return base.model_copy(update={"debugging_recommendation": _deterministic_rec_for_js(base)})


@pytest.fixture()
def network_requests_fixture() -> list[NetworkRequest]:
    raw_requests = _sample_network_events_payload()["requests"]
    assert isinstance(raw_requests, list)
    return [NetworkRequest.model_validate(item) for item in raw_requests]


@pytest.fixture()
def network_issues_fixture() -> list[Issue]:
    http_500_base = Issue.model_validate(_sample_network_issue())
    http_500 = http_500_base.model_copy(
        update={"debugging_recommendation": _deterministic_rec_for_network(http_500_base)}
    )
    dns_failure = Issue(
        id="issue-net-dns",
        fingerprint="net:GET:https://down.example.com/ping:dns-resolution",
        source="network",
        category="network-failure",
        title="DNS resolution failure on down.example.com",
        message="Request failed before HTTP response (net::ERR_NAME_NOT_RESOLVED).",
        severity="high",
        timestamp=1700000004000,
        first_seen=1700000004000,
        last_seen=1700000004000,
        status="open",
        occurrence_count=1,
        metadata=NetworkIssueMetadata(
            kind="network",
            request_id="net-4",
            url="https://down.example.com/ping",
            method="GET",
            status_code=None,
            status_text="Failed",
            resource_type="fetch",
            duration=145,
            failure_subtype="dns-resolution",
            error_reason="net::ERR_NAME_NOT_RESOLVED",
        ),
    )
    return [http_500, dns_failure]


@pytest.fixture()
def performance_request_fixture() -> PerformanceAnalysisRequest:
    return PerformanceAnalysisRequest.model_validate(_sample_performance_payload())


# ---------------------------------------------------------------------------
# A. JavaScript-only scenario
# ---------------------------------------------------------------------------


def test_scenario_a_javascript_only(
    js_records_fixture: list[JavaScriptErrorRecord],
    js_issue_fixture: Issue,
) -> None:
    """JS-only request validates deterministically, initializes state, and fits JS output contract."""
    request = UnifiedAnalysisRequest(
        captured_at=1700000010000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        issues=[js_issue_fixture],
        javascript_errors=js_records_fixture,
        network_requests=[],
        performance=None,
    )

    # Round-trip existing Pydantic serialization
    rehydrated = UnifiedAnalysisRequest.model_validate_json(
        request.model_dump_json(by_alias=True)
    )
    assert rehydrated == request

    det_response = process_unified_analysis(rehydrated)
    assert det_response.summary.issue_count == 1
    assert det_response.summary.javascript_error_count == 2
    assert det_response.summary.network_request_count == 0
    assert det_response.summary.overall_performance_assessment is None

    state = create_initial_analysis_state(
        rehydrated, deterministic_response=det_response
    )
    assert len(state["deterministic_findings"]["validated_issues"]) == 1
    assert len(state["deterministic_findings"]["deterministic_recommendations"]) == 1
    assert state["sanitized_context"]["performance_context"] is None
    assert len(state["sanitized_context"]["network_items"]) == 0
    assert len(state["sanitized_context"]["javascript_items"]) >= 1

    known_ids = collect_known_evidence_ids(state)
    assert {"err-1", "err-2", "js:TypeError:main.js:42"}.issubset(known_ids)

    js_output = SpecialistAnalysisOutput(
        domain="javascript",
        status="completed",
        title="Null dereference in main.js",
        explanation="TypeError repeats on null read while an unhandled promise rejection also occurred.",
        evidence_refs=[
            EvidenceReference(
                ref_id="err-1",
                source_type="issue",
                domain="javascript",
                observation_summary="TypeError in main.js line 42 (3 occurrences)",
            ),
            EvidenceReference(
                ref_id="err-2",
                source_type="javascript-error",
                domain="javascript",
                observation_summary="Unhandled promise rejection in api.js",
            ),
        ],
        possible_causes=["Nullable state read before asynchronous data resolves."],
        recommended_debugging_actions=[
            "Validate null state before reading 'total' in main.js.",
            "Attach rejection handling for the async request in api.js.",
        ],
        verification_steps=["Re-run checkout flow and confirm zero DevLens JS errors."],
        confidence="high",
    )

    assert {ref.ref_id for ref in js_output.evidence_refs}.issubset(known_ids)
    js_roundtrip = SpecialistAnalysisOutput.model_validate_json(
        js_output.model_dump_json(by_alias=True)
    )
    assert js_roundtrip == js_output

    js_state_result = specialist_output_to_javascript_state(js_roundtrip)
    assert js_state_result["status"] == "completed"
    assert js_state_result["related_issue_ids"] == ("err-1",)
    assert state["network_result"] is None
    assert state["performance_result"] is None


# ---------------------------------------------------------------------------
# B. Network-only scenario
# ---------------------------------------------------------------------------


def test_scenario_b_network_only(
    network_requests_fixture: list[NetworkRequest],
    network_issues_fixture: list[Issue],
) -> None:
    """Network-only request validates deterministically and maps failed requests without inventing HTTP codes."""
    request = UnifiedAnalysisRequest(
        captured_at=1700000011000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        issues=network_issues_fixture,
        javascript_errors=[],
        network_requests=network_requests_fixture,
        performance=None,
    )

    rehydrated = UnifiedAnalysisRequest.model_validate_json(
        request.model_dump_json(by_alias=True)
    )
    det_response = process_unified_analysis(rehydrated)
    assert det_response.summary.issue_count == 2
    assert det_response.summary.network_request_count == 4
    assert det_response.summary.failed_network_count == 3
    assert det_response.summary.javascript_error_count == 0

    state = create_initial_analysis_state(
        rehydrated, deterministic_response=det_response
    )
    known_ids = collect_known_evidence_ids(state)
    assert {"net-1", "issue-net-dns", "net-3", "net-2", "net-4"}.issubset(known_ids)

    # DNS failure issue preserved status_code=None without inventing an HTTP status code
    dns_sanitized = [
        item
        for item in state["sanitized_context"]["network_items"]
        if item["request_id"] == "net-4"
    ]
    assert len(dns_sanitized) == 1
    assert dns_sanitized[0]["status_code"] is None
    assert dns_sanitized[0]["failure_subtype"] == "dns-resolution"

    net_output = SpecialistAnalysisOutput(
        domain="network",
        status="completed",
        title="Backend HTTP 500 and DNS resolution failures",
        explanation="Observed HTTP 500 on /orders, HTTP 404 on /missing, and DNS failure on down.example.com.",
        evidence_refs=[
            EvidenceReference(
                ref_id="net-1",
                source_type="issue",
                domain="network",
                observation_summary="HTTP 500 Internal Server Error on /orders",
            ),
            EvidenceReference(
                ref_id="issue-net-dns",
                source_type="issue",
                domain="network",
                observation_summary="net::ERR_NAME_NOT_RESOLVED on down.example.com",
            ),
            EvidenceReference(
                ref_id="net-2",
                source_type="network-request",
                domain="network",
                observation_summary="GET /missing returned 404",
            ),
        ],
        possible_causes=[
            "Origin server exception on /orders.",
            "Unreachable or misconfigured DNS host down.example.com.",
        ],
        recommended_debugging_actions=[
            "Inspect backend logs for /orders 500 errors.",
            "Verify hostname and DNS configuration for down.example.com.",
        ],
        confidence="high",
    )

    assert {ref.ref_id for ref in net_output.evidence_refs}.issubset(known_ids)
    net_state_result = specialist_output_to_network_state(net_output)
    assert net_state_result["status"] == "completed"
    assert net_state_result["related_issue_ids"] == ("net-1", "issue-net-dns")
    assert net_state_result["related_request_ids"] == ("net-2",)


# ---------------------------------------------------------------------------
# C. Performance-only scenario
# ---------------------------------------------------------------------------


def test_scenario_c_performance_only(
    performance_request_fixture: PerformanceAnalysisRequest,
) -> None:
    """Performance-only request preserves null INP honestly and maps Performance specialist output."""
    request = UnifiedAnalysisRequest(
        captured_at=1700000012000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        issues=[],
        javascript_errors=[],
        network_requests=[],
        performance=performance_request_fixture,
    )

    rehydrated = UnifiedAnalysisRequest.model_validate_json(
        request.model_dump_json(by_alias=True)
    )
    det_response = process_unified_analysis(rehydrated)
    assert det_response.summary.overall_performance_assessment == "degraded"
    assert det_response.summary.performance_finding_count == 1
    assert any("INP" in w for w in det_response.warnings)

    state = create_initial_analysis_state(
        rehydrated, deterministic_response=det_response
    )
    perf_ctx = state["sanitized_context"]["performance_context"]
    assert perf_ctx is not None
    # Unavailable INP must stay null / "unavailable" (never 0)
    assert perf_ctx["core_web_vitals"].inp.value is None
    assert perf_ctx["core_web_vitals"].inp.rating == "unavailable"
    assert perf_ctx["core_web_vitals"].lcp.value == 4160.0
    assert perf_ctx["core_web_vitals"].lcp.rating == "poor"

    known_ids = collect_known_evidence_ids(state)
    assert {"cwv:lcp", "cwv:inp", "long-task-summary"}.issubset(known_ids)

    perf_output = SpecialistAnalysisOutput(
        domain="performance",
        status="completed",
        title="Poor LCP and CLS with unavailable INP",
        explanation=(
            "LCP (4.16 s) and CLS (0.33) are poor, alongside one 124 ms long task; "
            "INP was not captured in this session."
        ),
        evidence_refs=[
            EvidenceReference(
                ref_id="cwv:lcp",
                source_type="performance-finding",
                domain="performance",
                observation_summary="Deterministic finding flagged LCP at 4.16 s",
            ),
            EvidenceReference(
                ref_id="cwv:inp",
                source_type="performance-metric",
                domain="performance",
                observation_summary="INP observation is unavailable (null)",
            ),
        ],
        possible_causes=["Slow hero SVG/script loading and unreserved layout height."],
        recommended_debugging_actions=["Inline/preload critical hero assets and reserve dimensions."],
        confidence="medium",
        limitations_or_uncertainty=["INP telemetry is null because no interaction was finalized."],
    )

    assert {ref.ref_id for ref in perf_output.evidence_refs}.issubset(known_ids)
    perf_state_result = specialist_output_to_performance_state(perf_output)
    assert perf_state_result["status"] == "completed"
    assert perf_state_result["related_finding_ids"] == ("cwv:lcp",)
    assert len(perf_state_result["root_cause_hypotheses"]) == 1
    assert state["deterministic_findings"]["performance_findings"][0].id == "cwv:lcp"


# ---------------------------------------------------------------------------
# D. Unified scenario (JS + Network + Performance)
# ---------------------------------------------------------------------------


def test_scenario_d_unified_multi_domain_and_supervisor_synthesis(
    js_records_fixture: list[JavaScriptErrorRecord],
    js_issue_fixture: Issue,
    network_requests_fixture: list[NetworkRequest],
    network_issues_fixture: list[Issue],
    performance_request_fixture: PerformanceAnalysisRequest,
) -> None:
    """Unified request flows through LangGraph state with all specialists + supervisor synthesis."""
    request = UnifiedAnalysisRequest(
        captured_at=1700000020000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        issues=[js_issue_fixture, *network_issues_fixture],
        javascript_errors=js_records_fixture,
        network_requests=network_requests_fixture,
        performance=performance_request_fixture,
    )

    det_response = process_unified_analysis(request)
    assert det_response.summary.issue_count == 3
    assert det_response.summary.javascript_error_count == 2
    assert det_response.summary.network_request_count == 4
    assert det_response.summary.failed_network_count == 3
    assert det_response.summary.performance_finding_count == 1
    assert det_response.summary.overall_performance_assessment == "degraded"

    initial_state = create_initial_analysis_state(
        request, deterministic_response=det_response
    )
    baseline_det = copy.deepcopy(initial_state["deterministic_findings"])
    known_ids = collect_known_evidence_ids(initial_state)

    js_output = SpecialistAnalysisOutput(
        domain="javascript",
        status="completed",
        title="Checkout TypeError on null total",
        explanation="Client read null payload during checkout.",
        evidence_refs=[EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript")],
        possible_causes=["Server error omitted cart total field."],
        recommended_debugging_actions=["Guard cart.total access."],
        confidence="high",
    )
    net_output = SpecialistAnalysisOutput(
        domain="network",
        status="completed",
        title="HTTP 500 on /orders and DNS error",
        explanation="API failure prevented normal checkout payload.",
        evidence_refs=[
            EvidenceReference(ref_id="net-1", source_type="issue", domain="network"),
            EvidenceReference(ref_id="issue-net-dns", source_type="issue", domain="network"),
        ],
        possible_causes=["Backend exception on /orders."],
        recommended_debugging_actions=["Fix /orders 500 handler."],
        confidence="high",
    )
    perf_output = SpecialistAnalysisOutput(
        domain="performance",
        status="completed",
        title="Degraded LCP (4.16 s) and CLS (0.33)",
        explanation="Slow initial paint and layout instability; INP unavailable.",
        evidence_refs=[
            EvidenceReference(ref_id="cwv:lcp", source_type="performance-finding", domain="performance")
        ],
        possible_causes=["Slow hero asset load."],
        recommended_debugging_actions=["Preload hero asset."],
        confidence="medium",
        limitations_or_uncertainty=["INP value is null (unavailable)."],
    )

    supervisor_output = SupervisorSynthesisOutput(
        overall_diagnosis_summary=(
            "Checkout fails primarily due to backend HTTP 500 on /orders triggering a client TypeError, "
            "compounded by degraded LCP and CLS."
        ),
        cross_domain_hypotheses=[
            CrossDomainHypothesis(
                title="API 500 causes unguarded frontend null error",
                hypothesis="POST/GET /orders 500 returns empty body leading main.js to read total on null.",
                involved_domains=["network", "javascript"],
                supporting_evidence_refs=[
                    EvidenceReference(ref_id="net-1", source_type="issue", domain="network"),
                    EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript"),
                ],
                confidence="high",
            )
        ],
        prioritized_recommendations=[
            AIRecommendation(
                priority="medium",
                title="Improve LCP resource delivery",
                description="Hero asset and script timing contributed to poor LCP.",
                related_domain="performance",
                supporting_evidence_refs=[
                    EvidenceReference(
                        ref_id="cwv:lcp",
                        source_type="performance-finding",
                        domain="performance",
                    )
                ],
                suggested_debugging_action="Optimize hero asset and defer non-critical scripts.",
            ),
            AIRecommendation(
                priority="critical",
                title="Fix /orders HTTP 500 failure and guard frontend state",
                description="Eliminates the primary checkout failure path.",
                related_domain="cross-domain",
                supporting_evidence_refs=[
                    EvidenceReference(ref_id="net-1", source_type="issue", domain="network"),
                    EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript"),
                ],
                suggested_debugging_action="Restore 2xx /orders responses and add client null checks.",
                verification_step="Verify HTTP 200 and zero console errors on checkout.",
            ),
        ],
        related_specialist_findings=[
            SpecialistFindingRef(
                domain="javascript",
                status="completed",
                title=js_output.title,
                evidence_ref_ids=["err-1"],
            ),
            SpecialistFindingRef(
                domain="network",
                status="completed",
                title=net_output.title,
                evidence_ref_ids=["net-1", "issue-net-dns"],
            ),
            SpecialistFindingRef(
                domain="performance",
                status="completed",
                title=perf_output.title,
                evidence_ref_ids=["cwv:lcp"],
            ),
        ],
        confidence="high",
        unresolved_questions_and_limitations=["INP measurement remains unavailable (null)."],
    )

    # Verify all cited evidence references correspond to available state evidence
    cited_ids = (
        {r.ref_id for r in js_output.evidence_refs}
        | {r.ref_id for r in net_output.evidence_refs}
        | {r.ref_id for r in perf_output.evidence_refs}
        | {
            r.ref_id
            for hyp in supervisor_output.cross_domain_hypotheses
            for r in hyp.supporting_evidence_refs
        }
        | {
            r.ref_id
            for rec in supervisor_output.prioritized_recommendations
            for r in rec.supporting_evidence_refs
        }
        | {
            ref_id
            for sf in supervisor_output.related_specialist_findings
            for ref_id in sf.evidence_ref_ids
        }
    )
    assert cited_ids.issubset(known_ids)

    builder = StateGraph(DevLensAnalysisState)
    builder.add_node(
        "js",
        lambda _s: {
            "javascript_result": specialist_output_to_javascript_state(js_output),
            "specialist_statuses": {"javascript": js_output.status},
        },
    )
    builder.add_node(
        "net",
        lambda _s: {
            "network_result": specialist_output_to_network_state(net_output),
            "specialist_statuses": {"network": net_output.status},
        },
    )
    builder.add_node(
        "perf",
        lambda _s: {
            "performance_result": specialist_output_to_performance_state(perf_output),
            "specialist_statuses": {"performance": perf_output.status},
        },
    )
    builder.add_node(
        "supervisor",
        lambda _s: {
            **supervisor_output_to_state_update(supervisor_output),
            "ai_enrichment_status": "completed",
        },
    )
    builder.add_edge(START, "js")
    builder.add_edge(START, "net")
    builder.add_edge(START, "perf")
    builder.add_edge(["js", "net", "perf"], "supervisor")
    builder.add_edge("supervisor", END)

    final_state = builder.compile().invoke(initial_state)

    assert final_state["ai_enrichment_status"] == "completed"
    assert all(v == "completed" for v in final_state["specialist_statuses"].values())
    assert [r["priority"] for r in final_state["prioritized_recommendations"]] == [
        "critical",
        "medium",
    ]
    assert final_state["deterministic_findings"] == baseline_det


# ---------------------------------------------------------------------------
# E. Partial-data scenario
# ---------------------------------------------------------------------------


def test_scenario_e_partial_domains_and_unavailable_cwv_metrics(
    js_issue_fixture: Issue,
) -> None:
    """Absent domains remain optional/skipped, and missing metrics stay null rather than 0."""
    unavailable_cwv_perf = PerformanceAnalysisRequest(
        captured_at=1700000030000,
        page_context=PerformancePageContext(
            page_url="https://app.example.com/empty",
            supported_apis=PerformanceApiSupportFlags(),
        ),
        measurements=PerformanceMeasurements(
            overall_assessment="insufficient-data",
            core_web_vitals=CoreWebVitalsBundle(
                lcp=PerformanceMetricObservation(
                    value=None,
                    rating="unavailable",
                    supported=False,
                    is_finalized=False,
                    sample_count=0,
                ),
                inp=PerformanceMetricObservation(
                    value=None,
                    rating="unavailable",
                    supported=False,
                    is_finalized=False,
                    sample_count=0,
                ),
                cls=PerformanceMetricObservation(
                    value=None,
                    rating="unavailable",
                    supported=False,
                    is_finalized=False,
                    sample_count=0,
                ),
            ),
            long_task_summary=LongTaskSummary(
                count=0,
                total_blocking_time_ms=0,
                max_duration_ms=None,
                is_repeated=False,
                rating="unavailable",
            ),
            navigations=[],
            slowest_resources=[],
            long_tasks=[],
            resource_summary=PerformanceResourceSummary(
                total_resources_observed=0,
                avg_resource_duration_ms=None,
                detailed_timing_resource_count=0,
                by_category=[],
            ),
        ),
        deterministic_findings=[],
    )

    partial_request = UnifiedAnalysisRequest(
        captured_at=1700000030000,
        page_url="https://app.example.com/empty",
        issues=[js_issue_fixture],
        javascript_errors=[],
        network_requests=[],  # network domain absent
        performance=unavailable_cwv_perf,
    )

    state = create_initial_analysis_state(partial_request)
    perf_ctx = state["sanitized_context"]["performance_context"]
    assert perf_ctx is not None
    assert perf_ctx["core_web_vitals"].lcp.value is None
    assert perf_ctx["core_web_vitals"].inp.value is None
    assert perf_ctx["core_web_vitals"].cls.value is None
    assert perf_ctx["long_task_summary"].max_duration_ms is None

    # Network skipped output fits SpecialistAnalysisOutput & state cleanly
    net_skipped = SpecialistAnalysisOutput(
        domain="network",
        status="skipped",
        title="Network specialist skipped",
        explanation="No network failures or requests were captured in this session.",
        confidence="insufficient-evidence",
        limitations_or_uncertainty=["No network telemetry present in sanitized context."],
    )
    js_completed = SpecialistAnalysisOutput(
        domain="javascript",
        status="completed",
        title="TypeError in main.js",
        explanation="Single JS runtime error observed with zero network context.",
        evidence_refs=[EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript")],
        recommended_debugging_actions=["Guard null property access in main.js."],
        confidence="medium",
    )

    builder = StateGraph(DevLensAnalysisState)
    builder.add_node(
        "partial_update",
        lambda _s: {
            "javascript_result": specialist_output_to_javascript_state(js_completed),
            "network_result": specialist_output_to_network_state(net_skipped),
            "specialist_statuses": {
                "javascript": "completed",
                "network": "skipped",
                # performance stays "pending" & performance_result stays None
            },
            "ai_enrichment_status": "partial",
        },
    )
    builder.add_edge(START, "partial_update")
    builder.add_edge("partial_update", END)
    result = builder.compile().invoke(state)

    assert result["ai_enrichment_status"] == "partial"
    assert result["specialist_statuses"] == {
        "javascript": "completed",
        "network": "skipped",
        "performance": "pending",
        "supervisor": "pending",
    }
    assert result["javascript_result"] is not None
    assert result["network_result"] is not None
    assert result["network_result"]["status"] == "skipped"
    assert result["performance_result"] is None
    assert result["supervisor_synthesis"] is None


# ---------------------------------------------------------------------------
# F. Invalid-data scenario
# ---------------------------------------------------------------------------


def test_scenario_f_invalid_data_rejected_strictly(
    js_issue_fixture: Issue,
) -> None:
    """Invalid enums, missing fields, oversized data, unsanitized URLs, and bad recommendations fail cleanly."""
    # 1. Invalid telemetry enum & unsanitized URL
    bad_issue = _sample_js_issue()
    bad_issue["severity"] = "urgent"
    with pytest.raises(ValidationError):
        Issue.model_validate(bad_issue)

    unsanitized_url_issue = _sample_network_issue()
    unsanitized_url_issue["metadata"]["url"] = "https://api.example.com/orders?token=secret"
    with pytest.raises(ValidationError, match="sanitized"):
        Issue.model_validate(unsanitized_url_issue)

    # 2. Missing required fields on UnifiedAnalysisRequest (no signals at all)
    with pytest.raises(ValidationError):
        UnifiedAnalysisRequest(
            captured_at=1700000000000,
            page_url="https://app.example.com",
        )

    # 3. Invalid AI enums (domain, priority, numeric confidence)
    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="database",  # type: ignore[arg-type]
            status="completed",
            title="Invalid domain",
            explanation="Unsupported specialist domain.",
            evidence_refs=[EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript")],
            confidence="high",
        )

    with pytest.raises(ValidationError):
        AIRecommendation(
            priority="p0",  # type: ignore[arg-type]
            title="Invalid priority",
            description="Unsupported priority label.",
            related_domain="javascript",
            supporting_evidence_refs=[
                EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript")
            ],
            suggested_debugging_action="Check logs.",
        )

    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="javascript",
            status="completed",
            title="Numeric confidence",
            explanation="Attempts numeric confidence probability.",
            evidence_refs=[EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript")],
            confidence=0.92,  # type: ignore[arg-type]
        )

    # 4. Oversized text & evidence lists
    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="javascript",
            status="completed",
            title="Valid title",
            explanation="a" * 2001,
            evidence_refs=[EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript")],
            confidence="medium",
        )

    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="javascript",
            status="completed",
            title="Oversized evidence refs",
            explanation="Exceeds max_length=20 evidence items.",
            evidence_refs=[
                EvidenceReference(ref_id=f"err-{i}", source_type="issue", domain="javascript")
                for i in range(21)
            ],
            confidence="medium",
        )

    # 5. Invalid recommendation structures (no evidence, blank action, blank verificationStep)
    with pytest.raises(ValidationError):
        AIRecommendation(
            priority="high",
            title="Missing evidence",
            description="Recommendation without supporting refs.",
            related_domain="javascript",
            supporting_evidence_refs=[],
            suggested_debugging_action="Fix bug.",
        )

    with pytest.raises(ValidationError):
        AIRecommendation(
            priority="high",
            title="Blank verification step",
            description="Verification step whitespace only.",
            related_domain="javascript",
            supporting_evidence_refs=[
                EvidenceReference(ref_id="err-1", source_type="issue", domain="javascript")
            ],
            suggested_debugging_action="Fix bug.",
            verification_step="   ",
        )

    # 6. Unknown fabricated ref_id detectable against known state evidence IDs
    state = create_initial_analysis_state(
        UnifiedAnalysisRequest(
            captured_at=1700000010000,
            page_url="https://app.example.com/checkout",
            issues=[js_issue_fixture],
        )
    )
    known_ids = collect_known_evidence_ids(state)
    fabricated_ref = EvidenceReference(
        ref_id="invented-issue-999",
        source_type="issue",
        domain="javascript",
    )
    assert fabricated_ref.ref_id not in known_ids
