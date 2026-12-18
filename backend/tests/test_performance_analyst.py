"""Stage 8.6.3 tests for the Performance Analysis Analyst LangGraph agent."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.ai import (
    GeminiDiagnosticProvider,
    ProviderErrorCategory,
    analyze_performance_telemetry,
    build_performance_analyst_context,
    collect_missing_cwv_metrics,
    create_initial_analysis_state,
    invoke_performance_analyst_workflow,
    performance_analyst_node,
)
from app.core.config import GeminiConfig, get_settings
from app.main import app
from app.schemas import (
    CoreWebVitalsBundle,
    Issue,
    JavaScriptErrorRecord,
    JavaScriptIssueMetadata,
    LongTaskSummary,
    PerformanceAnalysisRequest,
    PerformanceApiSupportFlags,
    PerformanceFinding,
    PerformanceLongTaskRecord,
    PerformanceMeasurements,
    PerformanceMetricObservation,
    PerformanceNavigationTimingSample,
    PerformancePageContext,
    PerformanceResourceRecord,
    PerformanceResourceSummary,
    ResourceCategorySummary,
    UnifiedAnalysisRequest,
)


def _make_ready_provider(
    monkeypatch: pytest.MonkeyPatch | None = None,
    *,
    handler: Any,
    api_key: str = "AIzaDummyPerfAnalystSecretKey123456",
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


def _cwv_obs(
    value: float | None,
    rating: str,
    *,
    supported: bool = True,
    is_finalized: bool = True,
    sample_count: int = 1,
) -> PerformanceMetricObservation:
    return PerformanceMetricObservation(
        value=value,
        rating=rating,  # type: ignore[arg-type]
        supported=supported,
        is_finalized=is_finalized,
        sample_count=sample_count if value is not None else 0,
        timestamp=1700000005000 if value is not None else None,
    )


def _perf_request_payload(
    *,
    include_ai: bool = True,
    overall: str = "degraded",
    lcp: tuple[float | None, str] = (4600.0, "poor"),
    inp: tuple[float | None, str] = (140.0, "good"),
    cls: tuple[float | None, str] = (0.04, "good"),
    long_tasks: list[PerformanceLongTaskRecord] | None = None,
    long_task_rating: str = "good",
    slowest_resources: list[PerformanceResourceRecord] | None = None,
    resource_categories: list[ResourceCategorySummary] | None = None,
    total_resources: int = 12,
    avg_resource_ms: int | None = 180,
    findings: list[PerformanceFinding] | None = None,
) -> UnifiedAnalysisRequest:
    lt_list = long_tasks or []
    tbt = sum(item.blocking_time_ms for item in lt_list)
    max_lt = max((item.duration_ms for item in lt_list), default=None)
    res_list = slowest_resources or [
        PerformanceResourceRecord(
            id="res-1",
            navigation_id="nav-1",
            url="https://cdn.example.com/assets/app.js",
            category="script",
            raw_initiator_type="script",
            start_time_ms=120,
            duration_ms=420,
            transfer_size=145000,
            has_detailed_timing=True,
            timestamp=1700000002000,
        )
    ]
    cats = resource_categories or [
        ResourceCategorySummary(
            category="script",
            label="Scripts",
            count=max(1, total_resources) if total_resources > 0 else 0,
            percentage=100 if total_resources > 0 else 0,
            avg_duration_ms=avg_resource_ms,
            max_duration_ms=max((r.duration_ms for r in res_list), default=avg_resource_ms),
            total_transfer_bytes=sum(r.transfer_size for r in res_list),
        )
    ]

    perf_req = PerformanceAnalysisRequest(
        captured_at=1700000012000,
        page_context=PerformancePageContext(
            page_url="https://app.example.com/checkout",
            navigation_id="nav-1",
            time_range="session",
            explanation_mode="developer",
            supported_apis=PerformanceApiSupportFlags(
                lcp=lcp[0] is not None,
                inp=inp[0] is not None,
                cls=cls[0] is not None,
                longtask=True,
                resource=True,
                navigation=True,
                paint=True,
            ),
        ),
        measurements=PerformanceMeasurements(
            overall_assessment=overall,  # type: ignore[arg-type]
            core_web_vitals=CoreWebVitalsBundle(
                lcp=_cwv_obs(lcp[0], lcp[1]),
                inp=_cwv_obs(inp[0], inp[1]),
                cls=_cwv_obs(cls[0], cls[1]),
            ),
            long_task_summary=LongTaskSummary(
                count=len(lt_list),
                total_blocking_time_ms=tbt,
                max_duration_ms=max_lt,
                is_repeated=len(lt_list) >= 3,
                rating=long_task_rating,  # type: ignore[arg-type]
            ),
            navigations=[
                PerformanceNavigationTimingSample(
                    id="nav-1",
                    session_id="sess-1",
                    url="https://app.example.com/checkout",
                    timestamp=1700000000000,
                    ttfb_ms=280,
                    dom_interactive_ms=1150,
                    dom_content_loaded_ms=1450,
                    load_event_ms=2300,
                    fcp_ms=920,
                )
            ],
            slowest_resources=res_list,
            long_tasks=lt_list,
            resource_summary=PerformanceResourceSummary(
                total_resources_observed=total_resources,
                avg_resource_duration_ms=avg_resource_ms,
                detailed_timing_resource_count=total_resources,
                by_category=cats if total_resources > 0 else [],
            ),
        ),
        deterministic_findings=findings if findings is not None else [],
    )
    return UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        include_ai=include_ai,
        performance=perf_req,
    )


def _valid_perf_response(
    *,
    ref_id: str = "perf-lcp-poor",
    source_type: str = "performance-finding",
    summary: str = "LCP exceeded the 4000ms poor threshold at 4600ms.",
    beginner: str = "The main content on the page took noticeably longer than recommended to appear.",
    hypothesis_title: str = "Render-blocking script or delayed hero asset load",
    hypothesis_text: str = "Large script execution or hero media delivery may be delaying Largest Contentful Paint.",
    confirmed_facts: list[str] | None = None,
    observation_summary: str | None = None,
    confidence: str = "medium",
    action_title: str = "Defer non-critical JavaScript and prioritize hero asset loading",
    action_desc: str = "Inspect LCP candidate resource timing and render-blocking scripts.",
    opt_step: str = "Use DevTools Performance trace to inspect the LCP element and preload critical resources.",
    verify_step: str = "Re-run the page load trace and verify LCP drops at or below 2500ms.",
    limitations: list[str] | None = None,
    extra_evidence: list[dict[str, Any]] | None = None,
) -> str:
    obs = observation_summary or summary
    primary_ref = {
        "ref_id": ref_id,
        "source_type": source_type,
        "domain": "performance",
        "observation_summary": obs,
    }
    evidence_list = [primary_ref]
    if extra_evidence:
        evidence_list.extend(extra_evidence)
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
                    "supporting_evidence_refs": [primary_ref],
                    "confidence": confidence,
                    "uncertainty_notes": ["Single browser lab session observation."],
                }
            ],
            "supporting_evidence": evidence_list,
            "recommended_actions": [
                {
                    "priority": "high",
                    "title": action_title,
                    "description": action_desc,
                    "related_domain": "performance",
                    "supporting_evidence_refs": [primary_ref],
                    "suggested_debugging_action": opt_step,
                    "verification_step": verify_step,
                }
            ],
            "confidence": confidence,
            "limitations": limitations or ["Lab telemetry from a single session; field CrUX data unavailable."],
        }
    )


def _ok_interaction(payload: str, idx: int = 1) -> SimpleNamespace:
    return SimpleNamespace(
        id=f"inter_perf_{idx}",
        status="completed",
        output_text=payload,
        errors=None,
        usage=SimpleNamespace(total_input_tokens=210, total_output_tokens=110, total_tokens=320),
    )


def _finding(
    finding_id: str,
    *,
    category: str = "core-web-vitals",
    severity: str = "high",
    priority_group: str = "critical-high",
    metric_or_resource: str = "LCP",
    observed_value: str = "4600 ms",
    title: str = "Poor Largest Contentful Paint (LCP)",
    explanation: str = "Largest Contentful Paint measured 4600 ms, exceeding 4000 ms.",
    evidence: list[str] | None = None,
) -> PerformanceFinding:
    return PerformanceFinding(
        id=finding_id,
        category=category,  # type: ignore[arg-type]
        severity=severity,  # type: ignore[arg-type]
        priority_group=priority_group,  # type: ignore[arg-type]
        metric_or_resource=metric_or_resource,
        observed_value=observed_value,
        title=title,
        simple_explanation=explanation,
        why_it_matters="Slow main content rendering degrades user perception of page speed.",
        possible_causes=["Slow hero asset load or render-blocking script."],
        suggested_next_steps=["Inspect DevTools Performance waterfall for the LCP resource."],
        verification_steps=["Confirm LCP <= 2500 ms on reload."],
        supporting_evidence=evidence or [f"{metric_or_resource}: {observed_value}"],
        confidence="high",
    )


def test_poor_lcp_analysis_preserves_deterministic_findings() -> None:
    """1. Poor LCP flows through Performance LangGraph node while keeping deterministic results intact."""
    lcp_finding = _finding("perf-lcp-poor")
    request = _perf_request_payload(
        include_ai=True,
        overall="degraded",
        lcp=(4600.0, "poor"),
        findings=[lcp_finding],
    )
    initial_state = create_initial_analysis_state(request)
    baseline_det = copy.deepcopy(initial_state["deterministic_findings"])
    provider, calls = _make_ready_provider(handler=lambda **_: _ok_interaction(_valid_perf_response(), 1))

    final_state = invoke_performance_analyst_workflow(initial_state, provider=provider)

    assert len(calls) == 1
    assert calls[0]["store"] is False
    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["performance"] == "completed"
    assert final_state["specialist_statuses"]["javascript"] == "pending"
    assert final_state["specialist_statuses"]["network"] == "pending"
    assert final_state["specialist_statuses"]["supervisor"] == "pending"
    assert "performance" in final_state["execution_metadata"]["specialist_timings"]

    perf_res = final_state["performance_result"]
    assert perf_res is not None
    assert perf_res["status"] == "completed"
    assert "4600" in perf_res["summary"]
    assert "perf-lcp-poor" in perf_res["related_finding_ids"]
    assert len(perf_res["bottleneck_summary"]) >= 1
    assert len(perf_res["root_cause_hypotheses"]) == 1
    assert len(perf_res["optimization_actions"]) == 1
    assert len(perf_res["verification_steps"]) == 1


def test_poor_inp_responsiveness_analysis() -> None:
    """2. Poor INP (>500ms) generates responsiveness bottleneck guidance tied to INP."""
    inp_finding = _finding(
        "perf-inp-poor",
        severity="high",
        metric_or_resource="INP",
        observed_value="640 ms",
        title="Poor Interaction to Next Paint (INP)",
        explanation="INP measured 640 ms, exceeding the 500 ms poor threshold.",
    )
    request = _perf_request_payload(
        include_ai=True,
        overall="degraded",
        lcp=(1900.0, "good"),
        inp=(640.0, "poor"),
        cls=(0.03, "good"),
        findings=[inp_finding],
    )
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="perf-inp-poor",
                summary="INP measured 640ms, indicating delayed visual feedback after user input.",
                hypothesis_title="Heavy event handler blocking main thread after interaction",
                hypothesis_text="Expensive JavaScript callbacks during click/input events may delay next paint.",
            ),
            2,
        )
    )
    final_state = invoke_performance_analyst_workflow(request, provider=provider)
    perf_res = final_state["performance_result"]
    assert perf_res["status"] == "completed"
    assert "640" in perf_res["summary"]
    assert "perf-inp-poor" in perf_res["related_finding_ids"]


def test_poor_cls_layout_shift_analysis() -> None:
    """3. Poor CLS (>0.25) explains layout shift risks tied to CLS telemetry."""
    cls_finding = _finding(
        "perf-cls-poor",
        severity="high",
        metric_or_resource="CLS",
        observed_value="0.34",
        title="Poor Cumulative Layout Shift (CLS)",
        explanation="CLS measured 0.34, exceeding the 0.25 poor threshold.",
    )
    request = _perf_request_payload(
        include_ai=True,
        overall="degraded",
        lcp=(2100.0, "good"),
        inp=(120.0, "good"),
        cls=(0.34, "poor"),
        findings=[cls_finding],
    )
    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="perf-cls-poor",
                summary="CLS reached 0.34, indicating noticeable unexpected layout movement.",
                hypothesis_title="Unsized media or late-injected DOM content",
                hypothesis_text="Images/embeds missing explicit dimensions or late banners may trigger layout shifts.",
            ),
            3,
        )
    )
    final_state = invoke_performance_analyst_workflow(request, provider=provider)
    perf_res = final_state["performance_result"]
    assert perf_res["status"] == "completed"
    assert "0.34" in perf_res["summary"]
    assert "perf-cls-poor" in perf_res["related_finding_ids"]


def test_good_core_web_vitals_confirmed_without_inventing_issues() -> None:
    """4. Good Core Web Vitals produce healthy confirmation grounded in CWV metrics."""
    request = _perf_request_payload(
        include_ai=True,
        overall="healthy",
        lcp=(1650.0, "good"),
        inp=(95.0, "good"),
        cls=(0.02, "good"),
        findings=[],
    )
    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="cwv:lcp",
                source_type="performance-metric",
                summary="Observed Core Web Vitals meet healthy targets: LCP 1650ms, INP 95ms, CLS 0.02.",
                beginner="Your observed loading, responsiveness, and layout stability speeds are within healthy targets.",
                hypothesis_title="No Core Web Vitals regressions observed in this session",
                hypothesis_text="Current asset delivery and main-thread work appear balanced within healthy bounds.",
                confidence="medium",
                opt_step="Continue monitoring Core Web Vitals across realistic slower network profiles.",
                verify_step="Confirm LCP <= 2500ms, INP <= 200ms, and CLS <= 0.1 across repeat loads.",
            ),
            4,
        )
    )
    final_state = invoke_performance_analyst_workflow(request, provider=provider)
    assert len(calls) == 1
    assert "HEALTHY BASELINE" in calls[0]["system_instruction"]
    perf_res = final_state["performance_result"]
    assert perf_res["status"] == "completed"
    assert "cwv:lcp" in perf_res["related_finding_ids"]


def test_missing_cwv_never_treated_as_zero_or_healthy() -> None:
    """5. Missing/unavailable CWVs remain null and reject fabricated zeros, numbers, or healthy claims."""
    missing_req = _perf_request_payload(
        include_ai=True,
        overall="insufficient-data",
        lcp=(None, "unavailable"),
        inp=(None, "unavailable"),
        cls=(None, "unavailable"),
        total_resources=0,
        avg_resource_ms=None,
        findings=[],
    )
    initial_state = create_initial_analysis_state(missing_req)
    perf_ctx = initial_state["sanitized_context"]["performance_context"]
    assert collect_missing_cwv_metrics(perf_ctx) == ("lcp", "inp", "cls")
    assert perf_ctx["core_web_vitals"].lcp.value is None
    assert perf_ctx["core_web_vitals"].inp.value is None
    assert perf_ctx["core_web_vitals"].cls.value is None

    # A. Reject interpreting unavailable CWV as zero/healthy or assigning high confidence without signals
    fabricated_zero_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="cwv:lcp",
                source_type="performance-metric",
                summary="LCP is 0ms so page performance looks healthy.",
                observation_summary="LCP measured at 0ms",
                confidence="high",
            ),
            51,
        )
    )
    bad_zero = invoke_performance_analyst_workflow(initial_state, provider=fabricated_zero_provider)
    assert bad_zero["specialist_statuses"]["performance"] == "failed"
    assert bad_zero["performance_result"]["error"]["code"] == ProviderErrorCategory.INVALID_RESPONSE.value

    # B. Reject classifying unavailable CLS as numeric/healthy
    fabricated_cls_provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="cwv:cls",
                source_type="performance-metric",
                summary="CLS status cannot be confirmed.",
                observation_summary="CLS score is 0.05 healthy",
                confidence="low",
            ),
            52,
        )
    )
    bad_cls = invoke_performance_analyst_workflow(initial_state, provider=fabricated_cls_provider)
    assert bad_cls["specialist_statuses"]["performance"] == "failed"

    # C. Honest insufficient-evidence / low confidence acknowledgement succeeds
    honest_provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="cwv:lcp",
                source_type="performance-metric",
                summary="LCP, INP, and CLS telemetry are currently unavailable and cannot be scored.",
                beginner="Core Web Vitals measurements have not been captured yet for this page.",
                hypothesis_title="Insufficient Core Web Vitals observations recorded",
                hypothesis_text="Unsupported browser APIs or lack of user interaction may leave CWV metrics uncollected.",
                observation_summary="LCP metric unavailable (not observed)",
                confidence="low",
                limitations=["LCP, INP, and CLS values are null/unavailable."],
            ),
            53,
        )
    )
    ok_missing = invoke_performance_analyst_workflow(initial_state, provider=honest_provider)
    assert "MISSING METRICS RULE" in calls[0]["system_instruction"]
    assert ok_missing["specialist_statuses"]["performance"] == "completed"
    assert ok_missing["performance_result"]["confidence"] == "low"


def test_multiple_long_tasks_main_thread_blocking() -> None:
    """6. Multiple repeated long tasks (>50ms) report blocking impact grounded in long-task-summary."""
    long_tasks = [
        PerformanceLongTaskRecord(
            id=f"lt-{i}",
            navigation_id="nav-1",
            start_time_ms=300 + i * 250,
            duration_ms=140 + i * 20,
            blocking_time_ms=90 + i * 20,
            container_type="window",
            timestamp=1700000001000 + i * 250,
        )
        for i in range(3)
    ]
    lt_finding = _finding(
        "perf-longtasks",
        category="long-tasks",
        severity="high",
        metric_or_resource="Long Tasks (3 tasks, 330 ms TBT)",
        observed_value="330 ms blocking",
        title="Repeated Main-Thread Long Tasks Detected",
        explanation="3 tasks exceeded 50 ms totaling 330 ms blocking time.",
    )
    request = _perf_request_payload(
        include_ai=True,
        overall="degraded",
        lcp=(2200.0, "good"),
        long_tasks=long_tasks,
        long_task_rating="poor",
        findings=[lt_finding],
    )
    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="long-task-summary",
                source_type="performance-metric",
                summary="3 repeated long tasks caused 330ms of main-thread blocking time (max 180ms).",
                hypothesis_title="Synchronous JavaScript execution monopolizing main thread",
                hypothesis_text="Large bundle evaluation or synchronous loops may cause repeated >50ms tasks.",
                extra_evidence=[
                    {
                        "ref_id": "perf-longtasks",
                        "source_type": "performance-finding",
                        "domain": "performance",
                        "observation_summary": "3 tasks exceeded 50ms totaling 330ms blocking.",
                    }
                ],
            ),
            6,
        )
    )
    final_state = invoke_performance_analyst_workflow(request, provider=provider)
    assert "Main-thread blocking observed" in calls[0]["system_instruction"]
    perf_res = final_state["performance_result"]
    assert perf_res["status"] == "completed"
    assert "perf-longtasks" in perf_res["related_finding_ids"]
    assert "long-task-summary" in perf_res["related_finding_ids"]


def test_slow_resources_timing_analysis() -> None:
    """7. Slow resource loading timings are included in prompt context and analyzed accurately."""
    slow_res = [
        PerformanceResourceRecord(
            id="res-slow-1",
            navigation_id="nav-1",
            url="https://cdn.example.com/bundles/vendor-chart.js",
            category="script",
            raw_initiator_type="script",
            start_time_ms=100,
            duration_ms=1850,
            transfer_size=92000,
            has_detailed_timing=True,
            timestamp=1700000002000,
        )
    ]
    res_finding = _finding(
        "perf-slow-res",
        category="resource-timing",
        severity="medium",
        priority_group="improvement",
        metric_or_resource="https://cdn.example.com/bundles/vendor-chart.js",
        observed_value="1850 ms",
        title="Slow Script Resource",
        explanation="vendor-chart.js took 1850 ms to load.",
    )
    request = _perf_request_payload(
        include_ai=True,
        overall="needs-attention",
        lcp=(2800.0, "needs-improvement"),
        slowest_resources=slow_res,
        findings=[res_finding],
    )
    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="perf-slow-res",
                summary="vendor-chart.js took 1850ms to load, contributing to slower startup.",
                hypothesis_title="High network/CDN latency or non-deferred third-party script",
                hypothesis_text="Slow transfer or uncached bundle fetch may delay execution readiness.",
            ),
            7,
        )
    )
    final_state = invoke_performance_analyst_workflow(request, provider=provider)
    assert "vendor-chart.js: durationMs=1850" in calls[0]["input"]
    assert final_state["performance_result"]["status"] == "completed"


def test_large_resources_transfer_size_analysis() -> None:
    """8. Large resource transfer sizes (transferBytes) flow into resource summaries and optimization advice."""
    large_res = [
        PerformanceResourceRecord(
            id="res-big-1",
            navigation_id="nav-1",
            url="https://cdn.example.com/media/hero-uncompressed.png",
            category="image",
            raw_initiator_type="img",
            start_time_ms=80,
            duration_ms=940,
            transfer_size=2450000,
            has_detailed_timing=True,
            timestamp=1700000002000,
        )
    ]
    cats = [
        ResourceCategorySummary(
            category="image",
            label="Images",
            count=4,
            percentage=100,
            avg_duration_ms=420,
            max_duration_ms=940,
            total_transfer_bytes=2650000,
        )
    ]
    size_finding = _finding(
        "perf-large-img",
        category="resource-timing",
        severity="high",
        metric_or_resource="https://cdn.example.com/media/hero-uncompressed.png",
        observed_value="2450000 bytes",
        title="Large Image Transfer Payload",
        explanation="hero-uncompressed.png transferred 2450000 bytes.",
    )
    request = _perf_request_payload(
        include_ai=True,
        overall="degraded",
        lcp=(3800.0, "needs-improvement"),
        slowest_resources=large_res,
        resource_categories=cats,
        total_resources=4,
        avg_resource_ms=420,
        findings=[size_finding],
    )
    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="resource-summary",
                source_type="performance-metric",
                summary="hero-uncompressed.png transferred 2450000 bytes across 4 image resources (2650000 total bytes).",
                hypothesis_title="Unoptimized media format or missing compression/responsive sizing",
                hypothesis_text="Serving large uncompressed PNG instead of WebP/AVIF increases download time.",
            ),
            8,
        )
    )
    final_state = invoke_performance_analyst_workflow(request, provider=provider)
    assert "transferBytes=2450000" in calls[0]["input"]
    assert final_state["performance_result"]["status"] == "completed"


def test_mixed_performance_findings_preserve_priorities_and_ids() -> None:
    """9. Mixed performance findings (Poor LCP + Repeated Long Tasks + Slow Resource) retain deterministic metadata."""
    f1 = _finding("perf-f1", severity="critical", metric_or_resource="LCP", observed_value="5200 ms")
    f2 = _finding(
        "perf-f2",
        category="long-tasks",
        severity="high",
        metric_or_resource="Long Tasks",
        observed_value="480 ms TBT",
        title="High Total Blocking Time",
        explanation="Main-thread tasks blocked for 480 ms.",
    )
    request = _perf_request_payload(
        include_ai=True,
        overall="degraded",
        lcp=(5200.0, "poor"),
        findings=[f1, f2],
    )
    initial_state = create_initial_analysis_state(request)
    baseline_findings = copy.deepcopy(initial_state["deterministic_findings"]["performance_findings"])

    provider, _ = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="perf-f1",
                summary="Poor LCP (5200ms) alongside 480ms main-thread blocking requires prioritizing critical rendering path.",
                extra_evidence=[
                    {
                        "ref_id": "perf-f2",
                        "source_type": "performance-finding",
                        "domain": "performance",
                        "observation_summary": "Main-thread tasks blocked for 480ms.",
                    }
                ],
            ),
            9,
        )
    )
    final_state = invoke_performance_analyst_workflow(initial_state, provider=provider)
    assert final_state["deterministic_findings"]["performance_findings"] == baseline_findings
    perf_res = final_state["performance_result"]
    assert perf_res["status"] == "completed"
    assert set(perf_res["related_finding_ids"]) == {"perf-f1", "perf-f2"}
    assert perf_res["root_cause_hypotheses"][0].severity == "critical"


def test_missing_performance_telemetry_skips_cleanly() -> None:
    """10. Missing performance payload skips Performance Analyst with zero Gemini calls."""
    provider, calls = _make_ready_provider(handler=lambda **_: _ok_interaction(_valid_perf_response()))
    js_only_req = UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/checkout",
        explanation_mode="developer",
        include_ai=True,
        issues=[
            Issue(
                id="js-1",
                fingerprint="js:Error:app.js:1",
                source="javascript",
                category="runtime-error",
                title="Error in app.js",
                message="Sample JS error",
                severity="low",
                timestamp=1700000001000,
                first_seen=1700000001000,
                last_seen=1700000002000,
                status="open",
                occurrence_count=1,
                metadata=JavaScriptIssueMetadata(
                    kind="javascript",
                    error_type="Error",
                    error_source="uncaught-error",
                    filename="https://app.example.com/app.js",
                    line_number=1,
                    column_number=1,
                    first_seen_at=1700000001000,
                    last_seen_at=1700000002000,
                ),
            )
        ],
        javascript_errors=[
            JavaScriptErrorRecord(
                id="raw-js-1",
                fingerprint="js:Error:app.js:1",
                message="Sample JS error",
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
        performance=None,
    )
    state = create_initial_analysis_state(js_only_req)
    outcome = asyncio.run(
        analyze_performance_telemetry(state["sanitized_context"], opted_in=True, provider=provider)
    )
    assert len(calls) == 0
    assert outcome.specialist_result["status"] == "skipped"
    assert outcome.specialist_result["error"]["code"] == "no_performance_telemetry"


def test_invalid_gemini_output_falls_back_preserving_deterministic_results() -> None:
    """11. Invalid Gemini JSON/grounding falls back safely without altering deterministic findings."""
    lcp_finding = _finding("perf-lcp-poor")
    req = _perf_request_payload(include_ai=True, findings=[lcp_finding])
    initial_state = create_initial_analysis_state(req)
    baseline_det = copy.deepcopy(initial_state["deterministic_findings"])

    provider, _ = _make_ready_provider(handler=lambda **_: _ok_interaction("{broken json", 11))
    final_state = invoke_performance_analyst_workflow(initial_state, provider=provider)

    assert final_state["deterministic_findings"] == baseline_det
    assert final_state["specialist_statuses"]["performance"] == "failed"
    assert (
        final_state["performance_result"]["error"]["code"]
        == ProviderErrorCategory.INVALID_RESPONSE.value
    )


def test_provider_timeout_falls_back_through_fastapi_analyze(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """12. Gemini timeout returns 200 with deterministic findings intact and provider-timeout status."""
    _make_ready_provider(
        monkeypatch,
        handler=lambda **_: TimeoutError("Timed out calling Gemini"),
        max_retries=0,
    )
    lcp_finding = _finding("perf-lcp-poor")
    payload = _perf_request_payload(include_ai=True, findings=[lcp_finding]).model_dump(
        by_alias=True, mode="json"
    )
    client = TestClient(app)
    response = client.post("/api/v1/analyze", json=payload)

    assert response.status_code == 200
    body = response.json()
    assert body["aiEnrichment"]["deterministicStatus"] == "completed"
    assert len(body["deterministicFindings"]) == 1
    assert body["deterministicFindings"][0]["id"] == "perf-lcp-poor"
    assert body["aiEnrichmentStatus"] == "failed"
    assert body["aiEnrichment"]["status"] == "failed"
    assert body["aiEnrichment"]["reasonCode"] == "provider-timeout"


def test_ai_disabled_never_executes_performance_analyst_or_gemini(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """13. When include_ai=False, performance_analyst_node no-ops and Gemini is never called."""
    _, calls = _make_ready_provider(
        monkeypatch,
        handler=lambda **_: _ok_interaction(_valid_perf_response(), 13),
    )
    req = _perf_request_payload(include_ai=False, findings=[_finding("perf-lcp-poor")])
    state = create_initial_analysis_state(req)
    assert performance_analyst_node(state) == {}

    client = TestClient(app)
    response = client.post("/api/v1/analyze", json=req.model_dump(by_alias=True, mode="json"))
    assert response.status_code == 200
    body = response.json()
    assert body["aiEnrichmentStatus"] == "not-configured"
    assert body["aiEnrichment"]["status"] == "disabled"
    assert body["aiEnrichment"]["optedIn"] is False
    assert len(calls) == 0


def test_sensitive_information_redacted_and_js_network_domains_isolated(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """14. Emails, JWTs, API keys, and non-performance domains are excluded from Performance prompt & logs."""
    secret_key = "AIzaSecretPerfAnalystKeyNeverLeak001"
    raw_jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwZXJmIn0.sig99"
    raw_email = "perf.owner@private-corp.example"
    secret_finding = _finding(
        "perf-secret-1",
        metric_or_resource=f"https://cdn.example.com/bundle.js ({raw_email})",
        title=f"Slow asset for {raw_email}",
        explanation=f"Asset load failed auth Bearer {raw_jwt}",
        evidence=[f"Authorization Bearer {raw_jwt} for {raw_email}"],
    )
    req = _perf_request_payload(include_ai=True, findings=[secret_finding])
    state = create_initial_analysis_state(req)

    perf_scoped = build_performance_analyst_context(state["sanitized_context"])
    assert perf_scoped["javascript_items"] == ()
    assert perf_scoped["network_items"] == ()
    assert perf_scoped["performance_context"] is not None
    assert perf_scoped["redacted_fields_count"] >= 1

    provider, calls = _make_ready_provider(
        handler=lambda **_: _ok_interaction(
            _valid_perf_response(
                ref_id="perf-secret-1",
                summary="Slow bundle load impacted LCP timing.",
                observation_summary="Asset exceeded target load timing",
            ),
            14,
        ),
        api_key=secret_key,
    )
    with caplog.at_level(logging.INFO):
        final_state = invoke_performance_analyst_workflow(state, provider=provider)

    assert final_state["performance_result"]["status"] == "completed"
    assert len(calls) == 1
    sent_prompt = calls[0]["input"]
    sent_system = calls[0]["system_instruction"]
    assert raw_jwt not in sent_prompt
    assert raw_email not in sent_prompt
    assert secret_key not in sent_prompt
    assert secret_key not in sent_system
    assert secret_key not in caplog.text


def test_fastapi_unified_analyze_routes_performance_only_to_specialist(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """15. POST /api/v1/analyze routes performance-only include_ai=True to Performance Analysis Analyst."""
    _, calls = _make_ready_provider(
        monkeypatch,
        handler=lambda **_: _ok_interaction(_valid_perf_response(), 15),
    )
    req = _perf_request_payload(include_ai=True, findings=[_finding("perf-lcp-poor")])
    client = TestClient(app)
    response = client.post("/api/v1/analyze", json=req.model_dump(by_alias=True, mode="json"))

    assert response.status_code == 200
    body = response.json()
    assert len(calls) == 1
    assert body["aiEnrichment"]["deterministicStatus"] == "completed"
    assert body["aiEnrichmentStatus"] == "successful"
    assert body["aiEnrichment"]["status"] == "successful"
    assert "Performance Analysis Analyst" in body["aiEnrichment"]["message"]
    assert body["aiEnrichment"]["hypotheses"][0]["relatedFindingIds"] == ["perf-lcp-poor"]
    assert body["aiEnrichment"]["hypotheses"][0]["severity"] == "high"
