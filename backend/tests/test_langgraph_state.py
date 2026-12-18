"""Unit tests for Stage 8.3.2 typed LangGraph state design."""

from __future__ import annotations

import pytest
from langgraph.graph import END, START, StateGraph

from app.ai import (
    VALID_AI_ENRICHMENT_STATUSES,
    VALID_SPECIALIST_KEYS,
    VALID_SPECIALIST_STATUSES,
    DevLensAnalysisState,
    JavaScriptSpecialistResult,
    NetworkSpecialistResult,
    PerformanceSpecialistResult,
    PrioritizedRecommendation,
    SupervisorSynthesisResult,
    create_initial_analysis_state,
    is_valid_ai_enrichment_status,
    is_valid_specialist_status,
)
from app.ai.state import _merge_specialist_statuses
from app.schemas import (
    CoreWebVitalsBundle,
    CorrelatedIssuesSummary,
    DebuggingRecommendation,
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
    PerformanceNavigationTimingSample,
    PerformancePageContext,
    PerformanceResourceRecord,
    PerformanceResourceSummary,
    ResourceCategorySummary,
    RootCauseHypothesis,
    UnifiedAnalysisRequest,
)


def _build_full_unified_request(
    *,
    include_sensitive_text: bool = False,
) -> UnifiedAnalysisRequest:
    js_message = (
        'Failed with Bearer secret-token-123 and "api_key":"abc987" for alice@example.com '
        "at C:\\Users\\Lenovo\\secret-project\\app.js "
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123"
        if include_sensitive_text
        else "Cannot read properties of null (reading 'total')"
    )
    js_stack = (
        "TypeError: boom\n    at C:\\Users\\Lenovo\\workspace\\src\\checkout.ts:42:11"
        if include_sensitive_text
        else "TypeError: Cannot read properties of null\n    at checkout.js:42:11"
    )
    net_url = (
        "https://api.example.com/reset-password/supersecrettokenvalue123456/alice@example.com"
        if include_sensitive_text
        else "https://api.example.com/orders"
    )

    js_issue = Issue(
        id="issue-js-1",
        fingerprint="js:TypeError:checkout.js:42",
        source="javascript",
        category="runtime-error",
        title="TypeError in checkout.js",
        message=js_message,
        severity="high",
        timestamp=1700000001000,
        first_seen=1700000001000,
        last_seen=1700000005000,
        status="open",
        occurrence_count=3,
        debugging_recommendation=DebuggingRecommendation(
            fingerprint="js:TypeError:checkout.js:42",
            issue_id="issue-js-1",
            source="javascript",
            category="runtime-error",
            severity="high",
            problem_description="Null dereference in checkout total calculation.",
            possible_causes=["Cart item payload missing total field"],
            potential_impact="Checkout fails for users.",
            debugging_actions=["Guard against null cart objects before reading total."],
            verification_steps=["Reload checkout with empty cart and inspect DevLens."],
            summary="Guard null cart total before rendering.",
        ),
        metadata=JavaScriptIssueMetadata(
            kind="javascript",
            error_type="TypeError",
            error_source="uncaught-error",
            filename="https://app.example.com/assets/checkout.js",
            line_number=42,
            column_number=11,
            stack=js_stack,
            first_seen_at=1700000001000,
            last_seen_at=1700000005000,
        ),
    )

    net_issue = Issue(
        id="issue-net-500",
        fingerprint="net:POST:orders:500",
        source="network",
        category="server-error",
        title="POST /orders returned HTTP 500",
        message="Server returned 500 Internal Server Error",
        severity="high",
        timestamp=1700000002000,
        first_seen=1700000002000,
        last_seen=1700000002000,
        status="open",
        occurrence_count=1,
        metadata=NetworkIssueMetadata(
            kind="network",
            request_id="net-3",
            url=net_url,
            method="POST",
            status_code=500,
            status_text="Internal Server Error",
            resource_type="fetch",
            duration=240,
            error_reason="token=rawtokenvalue99" if include_sensitive_text else None,
        ),
    )

    raw_js_record = JavaScriptErrorRecord(
        id="err-raw-1",
        fingerprint="js:TypeError:checkout.js:42",
        message=js_message,
        error_type="TypeError",
        source="uncaught-error",
        filename="https://app.example.com/assets/checkout.js",
        line_number=42,
        column_number=11,
        stack=js_stack,
        timestamp=1700000001000,
        last_seen_at=1700000005000,
        occurrence_count=3,
        severity="High",
        status="Pending",
    )

    raw_net_record = NetworkRequest(
        id="net-3",
        url=net_url,
        method="POST",
        status_code=500,
        status_text="Internal Server Error",
        resource_type="fetch",
        duration=240,
        timestamp=1700000002000,
        success=False,
        has_status_code=True,
        confirmed_failure=True,
        error_reason="token=rawtokenvalue99" if include_sensitive_text else None,
    )

    perf = PerformanceAnalysisRequest(
        captured_at=1700000010000,
        page_context=PerformancePageContext(
            page_url="https://app.example.com/checkout",
            navigation_id="nav-1",
            time_range="session",
            explanation_mode="developer",
            supported_apis=PerformanceApiSupportFlags(
                lcp=True,
                inp=False,
                cls=True,
                longtask=True,
                resource=True,
                navigation=True,
                paint=True,
            ),
        ),
        measurements=PerformanceMeasurements(
            overall_assessment="needs-attention",
            core_web_vitals=CoreWebVitalsBundle(
                lcp=PerformanceMetricObservation(
                    value=3200.0,
                    rating="needs-improvement",
                    supported=True,
                    is_finalized=True,
                    sample_count=1,
                    timestamp=1700000004000,
                ),
                inp=PerformanceMetricObservation(
                    value=None,
                    rating="unavailable",
                    supported=False,
                    is_finalized=False,
                    sample_count=0,
                    timestamp=None,
                ),
                cls=PerformanceMetricObservation(
                    value=0.04,
                    rating="good",
                    supported=True,
                    is_finalized=True,
                    sample_count=2,
                    timestamp=1700000006000,
                ),
            ),
            long_task_summary=LongTaskSummary(
                count=1,
                total_blocking_time_ms=80,
                max_duration_ms=130,
                is_repeated=False,
                rating="needs-improvement",
            ),
            navigations=[
                PerformanceNavigationTimingSample(
                    id="nav-1",
                    session_id="sess-1",
                    url="https://app.example.com/checkout",
                    timestamp=1700000000000,
                    ttfb_ms=220,
                    dom_interactive_ms=900,
                    dom_content_loaded_ms=1200,
                    load_event_ms=2400,
                    fcp_ms=750,
                )
            ],
            slowest_resources=[
                PerformanceResourceRecord(
                    id="res-1",
                    navigation_id="nav-1",
                    url="https://cdn.example.com/bundle.js",
                    category="script",
                    raw_initiator_type="script",
                    start_time_ms=100,
                    duration_ms=850,
                    transfer_size=240000,
                    has_detailed_timing=True,
                    timestamp=1700000001500,
                )
            ],
            long_tasks=[],
            resource_summary=PerformanceResourceSummary(
                total_resources_observed=12,
                avg_resource_duration_ms=145,
                detailed_timing_resource_count=12,
                by_category=[
                    ResourceCategorySummary(
                        category="script",
                        label="JavaScript",
                        count=4,
                        percentage=33,
                        avg_duration_ms=260,
                        max_duration_ms=850,
                        total_transfer_bytes=320000,
                    )
                ],
            ),
        ),
        deterministic_findings=[
            PerformanceFinding(
                id="cwv-lcp-needs-improvement",
                category="core-web-vitals",
                severity="medium",
                priority_group="improvement",
                metric_or_resource="LCP",
                observed_value="3.20 s",
                title="Largest Contentful Paint needs improvement",
                simple_explanation="Main content took 3.20 seconds to render.",
                why_it_matters="Slower initial display delays user interaction.",
                possible_causes=["Large render-blocking script bundle"],
                suggested_next_steps=["Defer non-critical checkout scripts."],
                verification_steps=["Re-measure LCP after script splitting."],
                supporting_evidence=["LCP=3200ms (> 2500ms threshold)"],
                confidence="high",
            )
        ],
        correlated_issues_summary=CorrelatedIssuesSummary(
            js_error_count=1,
            http_4xx_count=0,
            http_5xx_count=1,
            network_failure_count=0,
        ),
    )

    return UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        issues=[js_issue, net_issue],
        javascript_errors=[raw_js_record],
        network_requests=[raw_net_record],
        performance=perf,
    )


def test_state_initialization_from_unified_request() -> None:
    """Initializes typed state sections with unmodified schemas and safe defaults."""
    request = _build_full_unified_request()
    state = create_initial_analysis_state(
        request,
        request_id="anl-stage832test",
        started_at_ms=1700000020000,
    )

    assert state["input_context"]["request_id"] == "anl-stage832test"
    assert state["input_context"]["captured_at"] == 1700000015000
    assert state["input_context"]["page_url"] == "https://app.example.com/checkout"
    assert state["input_context"]["explanation_mode"] == "developer"
    assert state["input_context"]["request"] == request

    det = state["deterministic_findings"]
    assert det["summary"].issue_count == 2
    assert det["summary"].javascript_error_count == 1
    assert det["summary"].network_request_count == 1
    assert det["summary"].failed_network_count == 1
    assert det["summary"].performance_finding_count == 1
    assert det["issue_severity_counts"].high == 2
    assert det["performance_assessment"] == "needs-attention"
    assert len(det["validated_issues"]) == 2
    assert len(det["deterministic_recommendations"]) == 1
    assert len(det["performance_findings"]) == 1
    assert det["correlated_issues_summary"] is not None
    assert det["correlated_issues_summary"].http_5xx_count == 1

    assert state["ai_enrichment_status"] == "not-configured"
    assert state["specialist_statuses"] == {
        "javascript": "pending",
        "network": "pending",
        "performance": "pending",
        "supervisor": "pending",
    }
    assert state["prioritized_recommendations"] == ()
    assert state["execution_metadata"] == {
        "started_at_ms": 1700000020000,
        "completed_at_ms": None,
        "processing_duration_ms": None,
        "model_provider": None,
        "model_name": None,
        "specialist_timings": {},
    }
    assert len(state["warnings"]) >= 1


def test_state_initialization_rejects_non_request_input() -> None:
    """Rejects unvalidated payloads that are not UnifiedAnalysisRequest instances."""
    with pytest.raises(TypeError, match="UnifiedAnalysisRequest"):
        create_initial_analysis_state({"pageUrl": "https://example.com"})  # type: ignore[arg-type]


def test_optional_specialist_and_supervisor_results_default_to_none() -> None:
    """All unexecuted specialist and supervisor fields default to None."""
    state = create_initial_analysis_state(_build_full_unified_request())

    assert state["javascript_result"] is None
    assert state["network_result"] is None
    assert state["performance_result"] is None
    assert state["supervisor_synthesis"] is None


def test_langgraph_state_updates_in_parallel_and_sequential_nodes() -> None:
    """StateGraph compiles DevLensAnalysisState and merges parallel updates cleanly."""
    initial_state = create_initial_analysis_state(_build_full_unified_request())

    def js_stub(state: DevLensAnalysisState) -> dict[str, object]:
        js_items = state["sanitized_context"]["javascript_items"]
        result: JavaScriptSpecialistResult = {
            "status": "completed",
            "summary": f"Observed {len(js_items)} sanitized JS item(s).",
            "confirmed_facts": ("TypeError occurred 3 times in checkout.js.",),
            "root_cause_hypotheses": ("Cart object is null prior to rendering total.",),
            "debugging_actions": ("Add null check before reading total.",),
            "verification_steps": ("Re-run checkout flow with empty state.",),
            "related_issue_ids": (js_items[0]["issue_id"],),
            "confidence": "high",
            "error": None,
        }
        return {
            "javascript_result": result,
            "specialist_statuses": {"javascript": "completed"},
            "warnings": ("JS warning note",),
        }

    def net_stub(state: DevLensAnalysisState) -> dict[str, object]:
        net_items = state["sanitized_context"]["network_items"]
        result: NetworkSpecialistResult = {
            "status": "completed",
            "summary": f"Observed {len(net_items)} sanitized network failure(s).",
            "confirmed_facts": ("POST /orders returned HTTP 500 in 240 ms.",),
            "likely_causes": ("Backend order creation endpoint threw an unhandled error.",),
            "debugging_actions": ("Inspect backend /orders error logs.",),
            "verification_steps": ("Replay POST /orders and confirm 2xx response.",),
            "related_issue_ids": ("issue-net-500",),
            "related_request_ids": ("net-3",),
            "confidence": "high",
            "error": None,
        }
        return {
            "network_result": result,
            "specialist_statuses": {"network": "completed"},
            "warnings": ("Network warning note",),
        }

    def perf_stub(state: DevLensAnalysisState) -> dict[str, object]:
        perf = state["sanitized_context"]["performance_context"]
        assert perf is not None
        hypothesis = RootCauseHypothesis(
            related_finding_ids=["cwv-lcp-needs-improvement"],
            severity="medium",
            confidence="high",
            title="Script bundle delays LCP",
            confirmed_facts=["LCP measured at 3.20 s; INP unavailable (null)."],
            possible_causes=["Large JS bundle blocks initial paint."],
            recommended_actions=["Code-split checkout bundle."],
            verification_steps=["Confirm LCP <= 2500 ms."],
        )
        result: PerformanceSpecialistResult = {
            "status": "completed",
            "summary": "LCP needs improvement; INP remains unavailable.",
            "bottleneck_summary": ("LCP at 3200 ms with 850 ms bundle download.",),
            "confirmed_facts": ("INP was null and not fabricated.",),
            "root_cause_hypotheses": (hypothesis,),
            "optimization_actions": ("Code-split non-critical checkout scripts.",),
            "verification_steps": ("Re-run Performance Monitor navigation.",),
            "related_finding_ids": ("cwv-lcp-needs-improvement",),
            "confidence": "high",
            "error": None,
        }
        return {
            "performance_result": result,
            "specialist_statuses": {"performance": "completed"},
        }

    def supervisor_stub(state: DevLensAnalysisState) -> dict[str, object]:
        recommendation: PrioritizedRecommendation = {
            "rank": 1,
            "priority": "high",
            "domain": "cross-domain",
            "title": "Resolve /orders HTTP 500 and guard checkout null dereference",
            "action": "Fix server 500 first, then defensively guard cart response handling.",
            "rationale": "Backend failure can trigger missing payload fields in checkout JS.",
            "verification_step": "Submit test order and inspect DevLens Network + Console.",
            "related_issue_ids": ("issue-net-500", "issue-js-1"),
            "related_finding_ids": (),
            "source": "supervisor-synthesis",
        }
        synthesis: SupervisorSynthesisResult = {
            "status": "completed",
            "executive_summary": "Checkout error correlates with POST /orders 500 response.",
            "correlations": (),
            "root_cause_hypotheses": (),
            "resolved_conflicts": (),
            "confidence": "high",
            "error": None,
        }
        return {
            "supervisor_synthesis": synthesis,
            "prioritized_recommendations": (recommendation,),
            "specialist_statuses": {"supervisor": "completed"},
            "ai_enrichment_status": "completed",
            "execution_metadata": {
                **state["execution_metadata"],
                "completed_at_ms": 1700000020150,
                "processing_duration_ms": 150,
                "model_provider": None,
                "model_name": None,
            },
        }

    builder = StateGraph(DevLensAnalysisState)
    builder.add_node("js_stub", js_stub)
    builder.add_node("net_stub", net_stub)
    builder.add_node("perf_stub", perf_stub)
    builder.add_node("supervisor_stub", supervisor_stub)

    builder.add_edge(START, "js_stub")
    builder.add_edge(START, "net_stub")
    builder.add_edge(START, "perf_stub")
    builder.add_edge(["js_stub", "net_stub", "perf_stub"], "supervisor_stub")
    builder.add_edge("supervisor_stub", END)

    graph = builder.compile()
    final_state = graph.invoke(initial_state)

    assert final_state["specialist_statuses"] == {
        "javascript": "completed",
        "network": "completed",
        "performance": "completed",
        "supervisor": "completed",
    }
    assert final_state["ai_enrichment_status"] == "completed"
    assert final_state["javascript_result"] is not None
    assert final_state["network_result"] is not None
    assert final_state["performance_result"] is not None
    assert final_state["supervisor_synthesis"] is not None
    assert len(final_state["prioritized_recommendations"]) == 1
    assert final_state["execution_metadata"]["processing_duration_ms"] == 150
    assert "JS warning note" in final_state["warnings"]
    assert "Network warning note" in final_state["warnings"]


def test_deterministic_findings_preserved_as_read_only_evidence() -> None:
    """Mutating caller inputs or executing graph updates cannot alter deterministic evidence."""
    request = _build_full_unified_request()
    initial_state = create_initial_analysis_state(request)

    # Snapshot baseline deterministic facts
    baseline_summary = initial_state["deterministic_findings"]["summary"].model_copy(deep=True)
    baseline_issue_severities = [
        (issue.id, issue.severity, issue.occurrence_count)
        for issue in initial_state["deterministic_findings"]["validated_issues"]
    ]
    baseline_cwv_inp = initial_state["sanitized_context"]["performance_context"][
        "core_web_vitals"
    ].inp.model_copy(deep=True)

    # Mutate original caller request objects after state creation
    request.issues[0].severity = "low"
    request.issues[0].occurrence_count = 999
    assert request.performance is not None
    request.performance.measurements.core_web_vitals.inp.value = 123.0

    # State deterministic snapshot & sanitized CWV copy remain completely unaffected
    det = initial_state["deterministic_findings"]
    assert det["summary"] == baseline_summary
    assert [
        (issue.id, issue.severity, issue.occurrence_count)
        for issue in det["validated_issues"]
    ] == baseline_issue_severities
    assert initial_state["sanitized_context"]["performance_context"] is not None
    assert (
        initial_state["sanitized_context"]["performance_context"]["core_web_vitals"].inp
        == baseline_cwv_inp
    )
    assert baseline_cwv_inp.value is None
    assert baseline_cwv_inp.rating == "unavailable"
    assert isinstance(det["validated_issues"], tuple)
    assert isinstance(det["performance_findings"], tuple)
    assert isinstance(det["deterministic_recommendations"], tuple)


def test_raw_input_separated_from_sanitized_ai_context() -> None:
    """Sanitized AI context isolates raw telemetry and redacts credentials/PII/paths."""
    request = _build_full_unified_request(include_sensitive_text=True)
    state = create_initial_analysis_state(request)

    raw_request = state["input_context"]["request"]
    sanitized = state["sanitized_context"]

    # Raw input keeps original validated Pydantic request intact
    assert "secret-token-123" in raw_request.issues[0].message

    # Sanitized AI context contains no raw Pydantic telemetry entities
    assert sanitized["redaction_applied"] is True
    assert sanitized["redacted_fields_count"] >= 1
    assert "request" not in sanitized
    assert "validated_issues" not in sanitized

    js_item = sanitized["javascript_items"][0]
    assert "secret-token-123" not in js_item["redacted_message"]
    assert "abc987" not in js_item["redacted_message"]
    assert "alice@example.com" not in js_item["redacted_message"]
    assert "Lenovo" not in js_item["redacted_message"]
    assert "signature123" not in js_item["redacted_message"]
    assert "[REDACTED]" in js_item["redacted_message"]
    assert "[REDACTED_EMAIL]" in js_item["redacted_message"]
    assert "[REDACTED_JWT]" in js_item["redacted_message"]
    assert "[REDACTED_USER_PATH]" in js_item["redacted_message"]
    assert js_item["redacted_stack_excerpt"] is not None
    assert "Lenovo" not in js_item["redacted_stack_excerpt"]

    net_item = sanitized["network_items"][0]
    assert "supersecrettokenvalue123456" not in net_item["redacted_url"]
    assert "alice@example.com" not in net_item["redacted_url"]
    assert net_item["redacted_error_reason"] is not None
    assert "rawtokenvalue99" not in net_item["redacted_error_reason"]
    assert "[REDACTED]" in net_item["redacted_error_reason"]


@pytest.mark.parametrize("status_value", VALID_SPECIALIST_STATUSES)
def test_valid_specialist_execution_statuses(status_value: str) -> None:
    """All supported specialist statuses validate and merge cleanly."""
    assert is_valid_specialist_status(status_value) is True
    merged = _merge_specialist_statuses(None, {"javascript": status_value})  # type: ignore[dict-item]
    assert merged["javascript"] == status_value
    assert set(merged.keys()) == set(VALID_SPECIALIST_KEYS)


@pytest.mark.parametrize("overall_status", VALID_AI_ENRICHMENT_STATUSES)
def test_valid_overall_ai_enrichment_statuses(overall_status: str) -> None:
    """All supported overall AI enrichment statuses are accepted."""
    assert is_valid_ai_enrichment_status(overall_status) is True


def test_invalid_execution_statuses_and_keys_are_rejected() -> None:
    """Unsupported specialist names or status strings fail validation explicitly."""
    assert is_valid_specialist_status("running") is False
    assert is_valid_specialist_status(None) is False
    assert is_valid_ai_enrichment_status("unknown") is False

    with pytest.raises(ValueError, match="Unsupported specialist status"):
        _merge_specialist_statuses(None, {"javascript": "running"})  # type: ignore[dict-item]

    with pytest.raises(ValueError, match="Unsupported specialist key"):
        _merge_specialist_statuses(None, {"unknown_agent": "completed"})  # type: ignore[dict-item]
