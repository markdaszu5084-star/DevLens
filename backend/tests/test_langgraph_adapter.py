"""Unit tests for Stage 8.4.1 actual DevLens telemetry -> LangGraph state adapter."""

from __future__ import annotations

import pytest

from app.ai import (
    adapt_domain_events_to_state,
    adapt_javascript_events_to_state,
    adapt_network_events_to_state,
    adapt_performance_events_to_state,
    adapt_unified_analysis_to_state,
    invoke_devlens_workflow,
)
from app.schemas import (
    DebuggingRecommendation,
    Issue,
    JavaScriptEventsRequest,
    NetworkEventsRequest,
    PerformanceAnalysisRequest,
    SeverityCounts,
    UnifiedAnalysisRequest,
    UnifiedAnalysisResponse,
    UnifiedAnalysisSummary,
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


def test_adapt_actual_unified_deterministic_response_preserves_findings_verbatim() -> None:
    """Actual process_unified_analysis output maps to state without recalculation or overwrite."""
    request = _build_full_unified_request(include_sensitive_text=True)
    det_response = process_unified_analysis(request)

    state = adapt_unified_analysis_to_state(
        request,
        deterministic_response=det_response,
        started_at_ms=1700000099000,
    )

    assert state["input_context"]["request_id"] == det_response.request_id
    assert state["input_context"]["request"] == request
    assert state["execution_metadata"]["started_at_ms"] == 1700000099000
    assert state["ai_enrichment_status"] == "not-configured"

    det = state["deterministic_findings"]
    assert det["summary"] == det_response.summary
    assert det["issue_severity_counts"] == det_response.summary.issue_severity_counts
    assert list(det["validated_issues"]) == det_response.validated_issues
    assert list(det["performance_findings"]) == det_response.deterministic_findings
    assert list(det["baseline_warnings"]) == det_response.warnings
    assert det["correlated_issues_summary"] is not None
    assert det["correlated_issues_summary"].http_5xx_count == 1
    assert len(det["deterministic_recommendations"]) == 1

    # Raw secrets stay out of sanitized_context
    sanitized_js = state["sanitized_context"]["javascript_items"][0]
    assert "secret-token-123" not in sanitized_js["redacted_message"]
    assert "secret-token-123" in state["input_context"]["request"].issues[0].message


def test_adapter_preserves_caller_supplied_deterministic_counts_and_order() -> None:
    """Precomputed UnifiedAnalysisResponse counts/severities are preserved without re-sorting."""
    request = _build_full_unified_request()
    js_issue = request.issues[0].model_copy(update={"severity": "low"})
    net_issue = request.issues[1].model_copy(update={"severity": "critical"})
    custom_response = UnifiedAnalysisResponse(
        request_id="anl-custom-preserved",
        generated_at=1700000100000,
        page_url=request.page_url,
        explanation_mode=request.explanation_mode,
        summary=UnifiedAnalysisSummary(
            issue_count=2,
            javascript_error_count=1,
            network_request_count=1,
            failed_network_count=1,
            performance_finding_count=1,
            issue_severity_counts=SeverityCounts(critical=1, high=0, medium=0, low=1),
            overall_performance_assessment="degraded",
        ),
        validated_issues=[js_issue, net_issue],  # preserve exact order & severities
        deterministic_findings=request.performance.deterministic_findings,  # type: ignore[union-attr]
        warnings=["Custom preserved deterministic warning."],
    )

    state = adapt_unified_analysis_to_state(
        request, deterministic_response=custom_response
    )

    det = state["deterministic_findings"]
    assert state["input_context"]["request_id"] == "anl-custom-preserved"
    assert det["summary"] == custom_response.summary
    assert det["issue_severity_counts"] == SeverityCounts(
        critical=1, high=0, medium=0, low=1
    )
    assert [i.severity for i in det["validated_issues"]] == ["low", "critical"]
    assert det["baseline_warnings"] == ("Custom preserved deterministic warning.",)


def test_adapt_javascript_only_telemetry() -> None:
    """JavaScriptEventsRequest + process_javascript_events adapts cleanly into state."""
    js_req = JavaScriptEventsRequest.model_validate(_sample_js_events_payload())
    js_resp = process_javascript_events(js_req)
    js_issue = Issue.model_validate(_sample_js_issue()).model_copy(
        update={
            "debugging_recommendation": DebuggingRecommendation(
                fingerprint="js:TypeError:main.js:42",
                issue_id="err-1",
                source="javascript",
                category="runtime-error",
                severity="high",
                problem_description="Null dereference.",
                possible_causes=["Uninitialized value"],
                potential_impact="Script exception.",
                debugging_actions=["Add null check."],
                verification_steps=["Reload page."],
                summary="Add null check in main.js.",
            )
        }
    )

    state = adapt_javascript_events_to_state(
        js_req, response=js_resp, issues=[js_issue]
    )

    assert state["input_context"]["request_id"] == js_resp.request_id
    assert state["deterministic_findings"]["summary"].javascript_error_count == 2
    assert state["deterministic_findings"]["summary"].network_request_count == 0
    assert state["deterministic_findings"]["summary"].issue_count == 1
    assert state["deterministic_findings"]["performance_assessment"] is None
    assert len(state["deterministic_findings"]["deterministic_recommendations"]) == 1
    assert state["sanitized_context"]["network_items"] == ()
    assert state["sanitized_context"]["performance_context"] is None
    assert state["javascript_result"] is None
    assert state["network_result"] is None
    assert state["performance_result"] is None


def test_adapt_network_only_telemetry() -> None:
    """NetworkEventsRequest + process_network_events adapts cleanly into state."""
    net_req = NetworkEventsRequest.model_validate(_sample_network_events_payload())
    net_resp = process_network_events(net_req)
    net_issue = Issue.model_validate(_sample_network_issue())

    state = adapt_network_events_to_state(
        net_req, response=net_resp, issues=[net_issue]
    )

    assert state["input_context"]["request_id"] == net_resp.request_id
    assert state["deterministic_findings"]["summary"].network_request_count == 4
    assert state["deterministic_findings"]["summary"].failed_network_count == 3
    assert state["deterministic_findings"]["summary"].javascript_error_count == 0
    # 1 distinct network issue (req-1) + 3 failed network requests (net-2, net-3, net-4)
    assert len(state["sanitized_context"]["network_items"]) == 4
    assert state["sanitized_context"]["javascript_items"] == ()
    assert state["sanitized_context"]["performance_context"] is None

    # When Issue.metadata.request_id matches a raw NetworkRequest id, sanitized_context deduplicates cleanly
    matching_issue = net_issue.model_copy(
        update={
            "metadata": net_issue.metadata.model_copy(update={"request_id": "net-3"})  # type: ignore[union-attr]
        }
    )
    dedup_state = adapt_network_events_to_state(
        net_req, response=net_resp, issues=[matching_issue]
    )
    assert len(dedup_state["sanitized_context"]["network_items"]) == 3


def test_adapt_performance_only_telemetry() -> None:
    """PerformanceAnalysisRequest + process_performance_events preserves null INP and findings."""
    perf_req = PerformanceAnalysisRequest.model_validate(_sample_performance_payload())
    perf_resp = process_performance_events(perf_req)

    state = adapt_performance_events_to_state(perf_req, response=perf_resp)

    assert state["input_context"]["request_id"] == perf_resp.request_id
    assert state["deterministic_findings"]["summary"].performance_finding_count == 1
    assert state["deterministic_findings"]["performance_assessment"] == "degraded"
    assert state["sanitized_context"]["javascript_items"] == ()
    assert state["sanitized_context"]["network_items"] == ()

    perf_ctx = state["sanitized_context"]["performance_context"]
    assert perf_ctx is not None
    assert perf_ctx["core_web_vitals"].inp.value is None
    assert perf_ctx["core_web_vitals"].inp.rating == "unavailable"


def test_adapt_combined_domain_events_and_run_through_workflow() -> None:
    """Combined JS, Network, and Performance inputs map to state and invoke cleanly."""
    js_req = JavaScriptEventsRequest.model_validate(_sample_js_events_payload())
    net_req = NetworkEventsRequest.model_validate(_sample_network_events_payload())
    perf_req = PerformanceAnalysisRequest.model_validate(_sample_performance_payload())
    issues = [
        Issue.model_validate(_sample_js_issue()),
        Issue.model_validate(_sample_network_issue()),
    ]

    adapted_state = adapt_domain_events_to_state(
        javascript_request=js_req,
        network_request=net_req,
        performance_request=perf_req,
        issues=issues,
        page_url="https://app.example.com/checkout",
    )

    assert adapted_state["deterministic_findings"]["summary"].issue_count == 2
    assert adapted_state["deterministic_findings"]["summary"].javascript_error_count == 2
    assert adapted_state["deterministic_findings"]["summary"].network_request_count == 4
    assert adapted_state["deterministic_findings"]["summary"].failed_network_count == 3
    assert adapted_state["deterministic_findings"]["summary"].performance_finding_count == 1

    final_state = invoke_devlens_workflow(adapted_state)
    assert final_state["deterministic_findings"] == adapted_state["deterministic_findings"]
    assert final_state["execution_metadata"]["processing_duration_ms"] is not None
    assert final_state["execution_metadata"]["processing_duration_ms"] >= 0


def test_adapt_missing_optional_data_safely() -> None:
    """Partial domain input without raw JS/Network responses or correlated issues adapts safely."""
    perf_req = PerformanceAnalysisRequest.model_validate(_sample_performance_payload())
    state = adapt_domain_events_to_state(
        performance_request=perf_req,
        issues=[],
    )

    assert state["deterministic_findings"]["summary"].issue_count == 0
    assert state["deterministic_findings"]["correlated_issues_summary"] is None
    assert state["sanitized_context"]["javascript_items"] == ()
    assert state["sanitized_context"]["network_items"] == ()
    assert state["sanitized_context"]["performance_context"] is not None


def test_adapter_rejects_invalid_or_incomplete_inputs() -> None:
    """Invalid types, empty domain bundles, domain mismatches, and unsanitized URLs fail explicitly."""
    with pytest.raises(TypeError, match="UnifiedAnalysisRequest"):
        adapt_unified_analysis_to_state({"pageUrl": "https://example.com"})  # type: ignore[arg-type]

    request = _build_full_unified_request()
    with pytest.raises(TypeError, match="UnifiedAnalysisResponse"):
        adapt_unified_analysis_to_state(request, deterministic_response={"bad": True})  # type: ignore[arg-type]

    with pytest.raises(ValueError, match="At least one"):
        adapt_domain_events_to_state()

    js_req = JavaScriptEventsRequest.model_validate(_sample_js_events_payload())
    net_issue = Issue.model_validate(_sample_network_issue())
    with pytest.raises(ValueError, match="JavaScript issue source"):
        adapt_javascript_events_to_state(js_req, issues=[net_issue])

    net_req = NetworkEventsRequest.model_validate(_sample_network_events_payload())
    js_issue = Issue.model_validate(_sample_js_issue())
    with pytest.raises(ValueError, match="Network issue source"):
        adapt_network_events_to_state(net_req, issues=[js_issue])

    # Mismatched precomputed response accepted_count raises ValueError
    js_resp = process_javascript_events(js_req).model_copy(update={"accepted_count": 99})
    with pytest.raises(ValueError, match="accepted_count"):
        adapt_javascript_events_to_state(js_req, response=js_resp)

    # Unsanitized explicit page_url raises ValueError
    with pytest.raises(ValueError, match="sanitized"):
        adapt_domain_events_to_state(
            javascript_request=js_req,
            page_url="https://app.example.com/checkout?token=secret",
        )
