"""Regression tests replacing the legacy smoke graph for DevLensAnalysisState workflow."""

from __future__ import annotations

import copy

import pytest
from langgraph.graph import END, START, StateGraph
from pydantic import ValidationError

from app.ai import (
    DevLensAnalysisState,
    adapt_javascript_events_to_state,
    adapt_network_events_to_state,
    adapt_performance_events_to_state,
    adapt_unified_analysis_to_state,
    build_devlens_graph,
    create_initial_analysis_state,
    devlens_graph,
    finalize_baseline_node,
    invoke_devlens_workflow,
    validate_devlens_graph_state,
)
from app.schemas import (
    CoreWebVitalsBundle,
    Issue,
    JavaScriptErrorRecord,
    JavaScriptEventsRequest,
    LongTaskSummary,
    NetworkEventsRequest,
    NetworkRequest,
    PerformanceAnalysisRequest,
    PerformanceApiSupportFlags,
    PerformanceMeasurements,
    PerformanceMetricObservation,
    PerformancePageContext,
    PerformanceResourceSummary,
    SeverityCounts,
    UnifiedAnalysisRequest,
)
from app.services.analysis import process_unified_analysis
from app.services.events import (
    process_javascript_events,
    process_network_events,
    process_performance_events,
)
from tests.test_endpoints import (
    _sample_js_events_payload,
    _sample_network_events_payload,
)
from tests.test_langgraph_state import _build_full_unified_request
from tests.test_schemas import (
    _sample_js_issue,
    _sample_network_issue,
    _sample_performance_payload,
)


def test_langgraph_state_graph_imports_and_compiles_devlens_workflow() -> None:
    """LangGraph StateGraph compiles DevLensAnalysisState with START -> node -> END."""
    assert START == "__start__"
    assert END == "__end__"

    compiled = build_devlens_graph()
    graph_repr = compiled.get_graph()

    assert "finalize_baseline" in graph_repr.nodes
    edge_pairs = {(edge.source, edge.target) for edge in graph_repr.edges}
    assert ("__start__", "finalize_baseline") in edge_pairs
    assert ("finalize_baseline", "__end__") in edge_pairs

    # Also verify a custom StateGraph(DevLensAnalysisState) builds cleanly
    custom_builder = StateGraph(DevLensAnalysisState)
    custom_builder.add_node("finalize_baseline", finalize_baseline_node)
    custom_builder.add_edge(START, "finalize_baseline")
    custom_builder.add_edge("finalize_baseline", END)
    assert custom_builder.compile() is not None


def test_workflow_invokes_with_representative_unified_request_and_state() -> None:
    """Workflow invokes cleanly from UnifiedAnalysisRequest and initialized state."""
    request = _build_full_unified_request()

    output_from_request = invoke_devlens_workflow(request)
    assert output_from_request["input_context"]["request"] == request
    assert output_from_request["input_context"]["page_url"] == "https://app.example.com/checkout"
    assert output_from_request["deterministic_findings"]["summary"].issue_count == 2
    assert output_from_request["sanitized_context"]["redaction_applied"] is True
    assert output_from_request["ai_enrichment_status"] == "not-configured"
    assert output_from_request["javascript_result"] is None
    assert output_from_request["network_result"] is None
    assert output_from_request["performance_result"] is None
    assert output_from_request["supervisor_synthesis"] is None
    assert output_from_request["execution_metadata"]["completed_at_ms"] is not None
    assert output_from_request["execution_metadata"]["processing_duration_ms"] is not None
    assert output_from_request["execution_metadata"]["processing_duration_ms"] >= 0

    initial_state = create_initial_analysis_state(request)
    output_from_compiled = devlens_graph.invoke(initial_state)
    assert output_from_compiled["deterministic_findings"] == initial_state["deterministic_findings"]


def test_workflow_preserves_required_fields_and_deterministic_findings() -> None:
    """All required state sections and read-only deterministic evidence stay untouched."""
    js_batch = _sample_js_events_payload()["events"]
    net_batch = _sample_network_events_payload()["requests"]
    assert isinstance(js_batch, list)
    assert isinstance(net_batch, list)

    request = UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        issues=[
            Issue.model_validate(_sample_js_issue()),
            Issue.model_validate(_sample_network_issue()),
        ],
        javascript_errors=[JavaScriptErrorRecord.model_validate(item) for item in js_batch],
        network_requests=[NetworkRequest.model_validate(item) for item in net_batch],
        performance=PerformanceAnalysisRequest.model_validate(_sample_performance_payload()),
    )

    initial_state = create_initial_analysis_state(request)
    baseline_deterministic = copy.deepcopy(initial_state["deterministic_findings"])
    baseline_input = copy.deepcopy(initial_state["input_context"])
    baseline_sanitized = copy.deepcopy(initial_state["sanitized_context"])

    final_state = invoke_devlens_workflow(initial_state)

    assert final_state["input_context"] == baseline_input
    assert final_state["deterministic_findings"] == baseline_deterministic
    assert final_state["sanitized_context"] == baseline_sanitized
    assert final_state["specialist_statuses"] == {
        "javascript": "pending",
        "network": "pending",
        "performance": "pending",
        "supervisor": "pending",
    }
    assert final_state["prioritized_recommendations"] == ()
    assert len(final_state["warnings"]) >= 1


def test_workflow_handles_missing_optional_domain_data() -> None:
    """Missing network/performance domains and null CWV metrics execute without fabrication."""
    js_only_request = UnifiedAnalysisRequest(
        captured_at=1700000010000,
        page_url="https://app.example.com/checkout",
        issues=[Issue.model_validate(_sample_js_issue())],
        javascript_errors=[],
        network_requests=[],
        performance=None,
    )
    js_only_output = invoke_devlens_workflow(js_only_request)
    assert js_only_output["sanitized_context"]["performance_context"] is None
    assert js_only_output["sanitized_context"]["network_items"] == ()
    assert js_only_output["deterministic_findings"]["performance_assessment"] is None

    # Performance with unavailable CWV metrics stays null (not 0)
    unavailable_perf_request = UnifiedAnalysisRequest(
        captured_at=1700000011000,
        page_url="https://app.example.com/empty",
        issues=[],
        javascript_errors=[],
        network_requests=[],
        performance=PerformanceAnalysisRequest(
            captured_at=1700000011000,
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
        ),
    )

    perf_output = invoke_devlens_workflow(unavailable_perf_request)
    perf_ctx = perf_output["sanitized_context"]["performance_context"]
    assert perf_ctx is not None
    assert perf_ctx["core_web_vitals"].lcp.value is None
    assert perf_ctx["core_web_vitals"].inp.value is None
    assert perf_ctx["core_web_vitals"].cls.value is None


def test_workflow_rejects_invalid_and_incomplete_state() -> None:
    """Missing keys, invalid statuses, bad types, and invalid requests raise explicitly."""
    with pytest.raises(TypeError, match="UnifiedAnalysisRequest"):
        invoke_devlens_workflow("not-a-valid-payload")  # type: ignore[arg-type]

    with pytest.raises(TypeError, match="mapping"):
        validate_devlens_graph_state(None)  # type: ignore[arg-type]

    with pytest.raises(ValueError, match="missing required"):
        invoke_devlens_workflow({})

    with pytest.raises(ValueError, match="missing required"):
        devlens_graph.invoke({"input_context": {}})  # type: ignore[arg-type]

    # Invalid input_context['request'] type
    valid_state = create_initial_analysis_state(_build_full_unified_request())
    bad_request_state = copy.deepcopy(valid_state)
    bad_request_state["input_context"]["request"] = {"raw": "dict"}  # type: ignore[typeddict-item]
    with pytest.raises(TypeError, match="UnifiedAnalysisRequest"):
        invoke_devlens_workflow(bad_request_state)

    # Invalid specialist status
    bad_status_state = copy.deepcopy(valid_state)
    bad_status_state["specialist_statuses"]["javascript"] = "running"  # type: ignore[typeddict-item]
    with pytest.raises(ValueError, match="Unsupported specialist status"):
        invoke_devlens_workflow(bad_status_state)

    # Invalid ai_enrichment_status
    bad_ai_status_state = copy.deepcopy(valid_state)
    bad_ai_status_state["ai_enrichment_status"] = "unknown"  # type: ignore[typeddict-item]
    with pytest.raises(ValueError, match="ai_enrichment_status"):
        invoke_devlens_workflow(bad_ai_status_state)

    # Empty UnifiedAnalysisRequest still fails Pydantic schema validation
    with pytest.raises(ValidationError):
        UnifiedAnalysisRequest(
            captured_at=1700000010000,
            page_url="https://app.example.com/checkout",
        )


def test_workflow_integrates_stage_8_4_1_adapter_and_preserves_severity_counts() -> None:
    """Actual Stage 8.4.1 adapters feed DevLens workflow preserving findings and severity counts."""
    # Unified adapter + real deterministic response
    unified_request = _build_full_unified_request()
    det_response = process_unified_analysis(unified_request)
    adapted_unified = adapt_unified_analysis_to_state(
        unified_request, deterministic_response=det_response
    )

    executed_unified = invoke_devlens_workflow(adapted_unified)
    assert executed_unified["deterministic_findings"]["issue_severity_counts"] == SeverityCounts(
        critical=0, high=2, medium=0, low=0
    )
    assert executed_unified["deterministic_findings"]["summary"] == det_response.summary
    assert list(executed_unified["deterministic_findings"]["validated_issues"]) == (
        det_response.validated_issues
    )
    assert list(executed_unified["deterministic_findings"]["performance_findings"]) == (
        det_response.deterministic_findings
    )

    # Single-domain adapters (JS, Network, Performance) also execute cleanly
    js_req = JavaScriptEventsRequest.model_validate(_sample_js_events_payload())
    js_state = adapt_javascript_events_to_state(
        js_req,
        response=process_javascript_events(js_req),
        issues=[Issue.model_validate(_sample_js_issue())],
    )
    js_final = invoke_devlens_workflow(js_state)
    assert js_final["deterministic_findings"]["issue_severity_counts"].high == 1
    assert js_final["sanitized_context"]["network_items"] == ()
    assert js_final["sanitized_context"]["performance_context"] is None

    net_req = NetworkEventsRequest.model_validate(_sample_network_events_payload())
    net_state = adapt_network_events_to_state(
        net_req,
        response=process_network_events(net_req),
        issues=[Issue.model_validate(_sample_network_issue())],
    )
    net_final = invoke_devlens_workflow(net_state)
    assert net_final["deterministic_findings"]["summary"].failed_network_count == 3
    assert net_final["sanitized_context"]["javascript_items"] == ()

    perf_req = PerformanceAnalysisRequest.model_validate(_sample_performance_payload())
    perf_state = adapt_performance_events_to_state(
        perf_req, response=process_performance_events(perf_req)
    )
    perf_final = invoke_devlens_workflow(perf_state)
    assert perf_final["deterministic_findings"]["performance_assessment"] == "degraded"
    assert len(perf_final["deterministic_findings"]["performance_findings"]) == 1
