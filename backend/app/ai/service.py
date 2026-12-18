"""AI pipeline service layer coordinating sanitized DevLens -> LangGraph execution.

Implements Stage 8.4.4 integration between deterministic backend analysis
and the compiled LangGraph workflow:
1. Adapts deterministic analysis into ``DevLensAnalysisState``.
2. Scrubs all remaining unredacted fields via ``sanitize_state_for_langgraph``
   so zero raw telemetry enters LangGraph.
3. Invokes the reusable compiled workflow (``invoke_devlens_workflow``).
4. Validates graph output invariants and preserves deterministic metrics.
5. Returns an ``AIEnrichmentResult`` respecting the provider boundary (no
   Gemini calls or fabricated AI explanations in Stage 8.4.4).
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Mapping
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FuturesTimeoutError
from enum import Enum
from typing import Any, TypeVar

from app.ai import workflow as ai_workflow
from app.ai.adapter import adapt_unified_analysis_to_state
from app.ai.privacy import (
    AIContextLimits,
    sanitize_stack_trace_for_ai,
    sanitize_text_for_ai,
    sanitize_url_for_ai,
)
from app.ai.state import (
    DeterministicFindingsContext,
    DevLensAnalysisState,
)
from app.core.config import get_settings
from app.schemas.analysis import (
    AIEnrichmentContainerStatus,
    AIEnrichmentContextMetadata,
    AIEnrichmentResult,
    AIFailureReason,
    SpecialistStatusesSummary,
    UnifiedAnalysisAIStatus,
    UnifiedAnalysisRequest,
    UnifiedAnalysisResponse,
    UnifiedAnalysisSummary,
)
from app.schemas.issues import (
    DebuggingRecommendation,
    Issue,
    JavaScriptErrorRecord,
    JavaScriptIssueMetadata,
    NetworkIssueMetadata,
    NetworkRequest,
)
from app.schemas.performance import (
    AIRecommendationItem,
    AIVerificationStepItem,
    HypothesisEvidenceItem,
    HypothesisEvidenceSource,
    PerformanceAnalysisRequest,
    PerformanceFinding,
    RootCauseHypothesis,
)


def _scrub_url(raw_url: str, *, max_length: int) -> str:
    cleaned = sanitize_url_for_ai(raw_url, max_length=max_length).text
    return cleaned or "unknown"


def _scrub_text(raw_text: str, *, max_length: int, fallback: str = "[REDACTED]") -> str:
    cleaned = sanitize_text_for_ai(raw_text, max_length=max_length).text
    return cleaned or fallback


def _sanitize_recommendation_for_graph(
    rec: DebuggingRecommendation,
) -> DebuggingRecommendation:
    return rec.model_copy(
        update={
            "fingerprint": _scrub_text(rec.fingerprint, max_length=200),
            "problem_description": _scrub_text(
                rec.problem_description, max_length=1000
            ),
            "possible_causes": [
                _scrub_text(item, max_length=500) for item in rec.possible_causes
            ],
            "potential_impact": _scrub_text(rec.potential_impact, max_length=1000),
            "debugging_actions": [
                _scrub_text(item, max_length=500) for item in rec.debugging_actions
            ],
            "verification_steps": [
                _scrub_text(item, max_length=500) for item in rec.verification_steps
            ],
            "summary": _scrub_text(rec.summary, max_length=500),
        }
    )


def _sanitize_issue_for_graph(issue: Issue, *, limits: AIContextLimits) -> Issue:
    new_meta = issue.metadata
    if isinstance(new_meta, JavaScriptIssueMetadata):
        new_meta = new_meta.model_copy(
            update={
                "error_type": (
                    _scrub_text(new_meta.error_type, max_length=120)
                    if new_meta.error_type
                    else None
                ),
                "filename": (
                    _scrub_url(new_meta.filename, max_length=300)
                    if new_meta.filename
                    else None
                ),
                "stack": (
                    sanitize_stack_trace_for_ai(
                        new_meta.stack,
                        max_length=min(limits.max_stack_trace_length, 2000),
                    ).text
                    or None
                    if new_meta.stack
                    else None
                ),
            }
        )
    elif isinstance(new_meta, NetworkIssueMetadata):
        new_meta = new_meta.model_copy(
            update={
                "url": _scrub_url(new_meta.url, max_length=500),
                "status_text": (
                    _scrub_text(new_meta.status_text, max_length=120, fallback="")
                    if new_meta.status_text is not None
                    else None
                ),
                "error_reason": (
                    _scrub_text(new_meta.error_reason, max_length=120)
                    if new_meta.error_reason
                    else None
                ),
            }
        )

    new_rec = (
        _sanitize_recommendation_for_graph(issue.debugging_recommendation)
        if issue.debugging_recommendation is not None
        else None
    )

    return issue.model_copy(
        update={
            "fingerprint": (
                _scrub_text(issue.fingerprint, max_length=200)
                if issue.fingerprint
                else None
            ),
            "title": _scrub_text(
                issue.title, max_length=min(limits.max_text_length, 300)
            ),
            "message": _scrub_text(
                issue.message, max_length=min(limits.max_text_length, 1000)
            ),
            "recommendation": (
                _scrub_text(issue.recommendation, max_length=1000)
                if issue.recommendation
                else None
            ),
            "debugging_recommendation": new_rec,
            "metadata": new_meta,
        }
    )


def _sanitize_js_record_for_graph(
    record: JavaScriptErrorRecord, *, limits: AIContextLimits
) -> JavaScriptErrorRecord:
    return record.model_copy(
        update={
            "fingerprint": _scrub_text(record.fingerprint, max_length=200),
            "message": _scrub_text(
                record.message, max_length=min(limits.max_text_length, 1000)
            ),
            "error_type": (
                _scrub_text(record.error_type, max_length=120)
                if record.error_type
                else None
            ),
            "filename": (
                _scrub_url(record.filename, max_length=300)
                if record.filename
                else None
            ),
            "stack": (
                sanitize_stack_trace_for_ai(
                    record.stack,
                    max_length=min(limits.max_stack_trace_length, 2000),
                ).text
                or None
                if record.stack
                else None
            ),
        }
    )


def _sanitize_network_request_for_graph(
    req: NetworkRequest,
) -> NetworkRequest:
    return req.model_copy(
        update={
            "url": _scrub_url(req.url, max_length=500),
            "status_text": _scrub_text(req.status_text, max_length=120, fallback=""),
            "error_reason": (
                _scrub_text(req.error_reason, max_length=120)
                if req.error_reason
                else None
            ),
        }
    )


def _sanitize_performance_finding_for_graph(
    finding: PerformanceFinding, *, limits: AIContextLimits
) -> PerformanceFinding:
    return finding.model_copy(
        update={
            "metric_or_resource": _scrub_url(
                _scrub_text(finding.metric_or_resource, max_length=500),
                max_length=500,
            ),
            "observed_value": _scrub_text(finding.observed_value, max_length=120),
            "title": _scrub_text(
                finding.title, max_length=min(limits.max_text_length, 300)
            ),
            "simple_explanation": _scrub_text(
                finding.simple_explanation, max_length=1000
            ),
            "why_it_matters": _scrub_text(finding.why_it_matters, max_length=1000),
            "possible_causes": [
                _scrub_text(item, max_length=500) for item in finding.possible_causes
            ],
            "suggested_next_steps": [
                _scrub_text(item, max_length=500)
                for item in finding.suggested_next_steps
            ],
            "verification_steps": [
                _scrub_text(item, max_length=500) for item in finding.verification_steps
            ],
            "supporting_evidence": [
                _scrub_text(item, max_length=500)
                for item in finding.supporting_evidence[: limits.max_evidence_items]
            ],
        }
    )


def _sanitize_performance_for_graph(
    perf: PerformanceAnalysisRequest, *, limits: AIContextLimits
) -> PerformanceAnalysisRequest:
    nav_limit = min(5, limits.max_resource_records)
    safe_navs = [
        nav.model_copy(update={"url": _scrub_url(nav.url, max_length=500)})
        for nav in perf.measurements.navigations[:nav_limit]
    ]
    safe_resources = [
        res.model_copy(update={"url": _scrub_url(res.url, max_length=500)})
        for res in perf.measurements.slowest_resources[: limits.max_resource_records]
    ]
    safe_findings = [
        _sanitize_performance_finding_for_graph(finding, limits=limits)
        for finding in perf.deterministic_findings[: limits.max_evidence_items]
    ]
    safe_measurements = perf.measurements.model_copy(
        update={
            "navigations": safe_navs,
            "slowest_resources": safe_resources,
        }
    )
    safe_context = perf.page_context.model_copy(
        update={"page_url": _scrub_url(perf.page_context.page_url, max_length=500)}
    )
    return perf.model_copy(
        update={
            "page_context": safe_context,
            "measurements": safe_measurements,
            "deterministic_findings": safe_findings,
        }
    )


def sanitize_state_for_langgraph(
    state: DevLensAnalysisState,
    *,
    limits: AIContextLimits | None = None,
) -> DevLensAnalysisState:
    """Produce a graph-safe DevLensAnalysisState containing zero raw telemetry."""
    effective_limits = limits if limits is not None else AIContextLimits()
    raw_input = state["input_context"]
    raw_req = raw_input["request"]

    safe_issues = [
        _sanitize_issue_for_graph(issue, limits=effective_limits)
        for issue in raw_req.issues[: effective_limits.max_issue_count]
    ]
    safe_js = [
        _sanitize_js_record_for_graph(err, limits=effective_limits)
        for err in raw_req.javascript_errors[: effective_limits.max_issue_count]
    ]
    safe_net = [
        _sanitize_network_request_for_graph(req)
        for req in raw_req.network_requests[: effective_limits.max_issue_count]
    ]
    safe_perf = (
        _sanitize_performance_for_graph(raw_req.performance, limits=effective_limits)
        if raw_req.performance is not None
        else None
    )
    safe_page_url = _scrub_url(raw_req.page_url, max_length=500)
    safe_request = raw_req.model_copy(
        update={
            "page_url": safe_page_url,
            "issues": safe_issues,
            "javascript_errors": safe_js,
            "network_requests": safe_net,
            "performance": safe_perf,
        }
    )

    det = state["deterministic_findings"]
    scrubbed_det_issues = tuple(
        _sanitize_issue_for_graph(issue, limits=effective_limits)
        for issue in det["validated_issues"][: effective_limits.max_issue_count]
    )
    scrubbed_det_recs = tuple(
        _sanitize_recommendation_for_graph(rec)
        for rec in det["deterministic_recommendations"][: effective_limits.max_issue_count]
    )
    scrubbed_det_perf = tuple(
        _sanitize_performance_finding_for_graph(f, limits=effective_limits)
        for f in det["performance_findings"][: effective_limits.max_evidence_items]
    )
    scrubbed_det: DeterministicFindingsContext = {
        "summary": det["summary"].model_copy(deep=True),
        "issue_severity_counts": det["issue_severity_counts"].model_copy(deep=True),
        "validated_issues": scrubbed_det_issues,
        "deterministic_recommendations": scrubbed_det_recs,
        "performance_findings": scrubbed_det_perf,
        "performance_assessment": det["performance_assessment"],
        "correlated_issues_summary": (
            det["correlated_issues_summary"].model_copy(deep=True)
            if det["correlated_issues_summary"] is not None
            else None
        ),
        "baseline_warnings": tuple(
            _scrub_text(w, max_length=500) for w in det["baseline_warnings"]
        ),
    }

    return {
        **state,
        "input_context": {
            "request_id": raw_input["request_id"],
            "captured_at": raw_input["captured_at"],
            "page_url": safe_page_url,
            "explanation_mode": raw_input["explanation_mode"],
            "request": safe_request,
        },
        "deterministic_findings": scrubbed_det,
        "warnings": tuple(_scrub_text(w, max_length=500) for w in state["warnings"]),
    }


class ProviderErrorCategory(str, Enum):
    """Structured internal diagnostic categories for Gemini provider & AI pipeline failures."""

    PROVIDER_DISABLED = "PROVIDER_DISABLED"
    PROVIDER_NOT_CONFIGURED = "PROVIDER_NOT_CONFIGURED"
    AUTHENTICATION_ERROR = "AUTHENTICATION_ERROR"
    RATE_LIMITED = "RATE_LIMITED"
    QUOTA_EXHAUSTED = "QUOTA_EXHAUSTED"
    TIMEOUT = "TIMEOUT"
    NETWORK_ERROR = "NETWORK_ERROR"
    INVALID_RESPONSE = "INVALID_RESPONSE"
    PROVIDER_UNAVAILABLE = "PROVIDER_UNAVAILABLE"
    UNKNOWN_PROVIDER_ERROR = "UNKNOWN_PROVIDER_ERROR"


class DevLensAIError(RuntimeError):
    """Base error carrying safe frontend fallback classification without leaking internals."""

    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "graph-execution-failed"
    error_category: ProviderErrorCategory = ProviderErrorCategory.UNKNOWN_PROVIDER_ERROR
    retryable: bool = True
    public_message: str = (
        "AI enrichment could not complete; local deterministic results remain intact."
    )

    def __init__(
        self,
        internal_detail: str = "",
        *,
        error_category: ProviderErrorCategory | None = None,
        retryable: bool | None = None,
        reason_code: AIFailureReason | None = None,
        status: AIEnrichmentContainerStatus | None = None,
        public_message: str | None = None,
        retry_after_seconds: float | None = None,
    ) -> None:
        if error_category is not None:
            self.error_category = error_category
        if retryable is not None:
            self.retryable = retryable
        if reason_code is not None:
            self.reason_code = reason_code
        if status is not None:
            self.status = status
        if public_message is not None:
            self.public_message = public_message
        self.retry_after_seconds = retry_after_seconds
        super().__init__(internal_detail or self.public_message)


class LangGraphUnavailableError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "unavailable"
    reason_code: AIFailureReason = "langgraph-unavailable"
    error_category: ProviderErrorCategory = ProviderErrorCategory.PROVIDER_UNAVAILABLE
    retryable: bool = True
    public_message: str = (
        "LangGraph runtime is currently unavailable; local deterministic results remain intact."
    )


class GraphExecutionTimeoutError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "graph-timeout"
    error_category: ProviderErrorCategory = ProviderErrorCategory.TIMEOUT
    retryable: bool = True
    public_message: str = (
        "AI workflow timed out before completion; local deterministic results remain intact."
    )


class InvalidGraphOutputError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "invalid-graph-output"
    error_category: ProviderErrorCategory = ProviderErrorCategory.INVALID_RESPONSE
    retryable: bool = True
    public_message: str = (
        "AI workflow returned an invalid structure; local deterministic results remain intact."
    )


class AIOptInRequiredError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "disabled"
    reason_code: AIFailureReason = "disabled"
    error_category: ProviderErrorCategory = ProviderErrorCategory.PROVIDER_DISABLED
    retryable: bool = False
    public_message: str = (
        "AI enrichment is disabled for this request (includeAi=false); local deterministic results remain intact."
    )


class AIProviderUnavailableError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "unavailable"
    reason_code: AIFailureReason = "provider-unavailable"
    error_category: ProviderErrorCategory = ProviderErrorCategory.PROVIDER_UNAVAILABLE
    retryable: bool = True
    public_message: str = (
        "Configured AI provider is temporarily unavailable; local deterministic results remain intact."
    )


class AIProviderDisabledError(AIProviderUnavailableError):
    status: AIEnrichmentContainerStatus = "unavailable"
    reason_code: AIFailureReason = "provider-not-configured"
    error_category: ProviderErrorCategory = ProviderErrorCategory.PROVIDER_DISABLED
    retryable: bool = False
    public_message: str = (
        "AI provider is disabled in backend configuration; local deterministic results remain intact."
    )


class AIProviderNotConfiguredError(AIProviderUnavailableError):
    status: AIEnrichmentContainerStatus = "unavailable"
    reason_code: AIFailureReason = "provider-not-configured"
    error_category: ProviderErrorCategory = ProviderErrorCategory.PROVIDER_NOT_CONFIGURED
    retryable: bool = False
    public_message: str = (
        "AI provider configuration is incomplete or invalid; local deterministic results remain intact."
    )


class AIProviderConnectionError(AIProviderUnavailableError):
    status: AIEnrichmentContainerStatus = "unavailable"
    reason_code: AIFailureReason = "provider-unavailable"
    error_category: ProviderErrorCategory = ProviderErrorCategory.NETWORK_ERROR
    retryable: bool = True
    public_message: str = (
        "Unable to connect to the configured AI provider; local deterministic results remain intact."
    )


class AIProviderTimeoutError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "provider-timeout"
    error_category: ProviderErrorCategory = ProviderErrorCategory.TIMEOUT
    retryable: bool = True
    public_message: str = (
        "AI provider request timed out; local deterministic results remain intact."
    )


class AIProviderRateLimitError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "provider-rate-limited"
    error_category: ProviderErrorCategory = ProviderErrorCategory.RATE_LIMITED
    retryable: bool = True
    public_message: str = (
        "AI provider rate limit was reached; retry shortly. Local deterministic results remain intact."
    )


class AIProviderQuotaExhaustedError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "provider-rate-limited"
    error_category: ProviderErrorCategory = ProviderErrorCategory.QUOTA_EXHAUSTED
    retryable: bool = False
    public_message: str = (
        "AI provider quota has been exhausted; check billing or quota limits. Local deterministic results remain intact."
    )


class AIProviderAuthenticationError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "provider-error"
    error_category: ProviderErrorCategory = ProviderErrorCategory.AUTHENTICATION_ERROR
    retryable: bool = False
    public_message: str = (
        "AI provider authentication failed; verify backend configuration. Local deterministic results remain intact."
    )


class AIProviderError(DevLensAIError):
    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "provider-error"
    error_category: ProviderErrorCategory = ProviderErrorCategory.UNKNOWN_PROVIDER_ERROR
    retryable: bool = True
    public_message: str = (
        "AI provider could not fulfill the request; local deterministic results remain intact."
    )


class AIProviderStructuredOutputError(AIProviderError):
    status: AIEnrichmentContainerStatus = "failed"
    reason_code: AIFailureReason = "provider-error"
    error_category: ProviderErrorCategory = ProviderErrorCategory.INVALID_RESPONSE
    retryable: bool = False
    public_message: str = (
        "AI provider returned malformed or ungrounded structured output; local deterministic results remain intact."
    )


def validate_langgraph_output_state(
    output_state: object,
    *,
    expected_summary: UnifiedAnalysisSummary,
) -> DevLensAnalysisState:
    """Validate LangGraph returned state structure and verify deterministic metrics were not altered."""
    if not isinstance(output_state, Mapping):
        raise InvalidGraphOutputError("LangGraph workflow returned a non-mapping output state.")

    try:
        ai_workflow.validate_devlens_graph_state(output_state)
    except (TypeError, ValueError) as exc:
        raise InvalidGraphOutputError("LangGraph output failed state validation.") from exc

    sanitized_ctx = output_state["sanitized_context"]
    if sanitized_ctx.get("redaction_applied") is not True:
        raise InvalidGraphOutputError("LangGraph output missing required redaction_applied flag.")

    tmeta = sanitized_ctx.get("truncation_metadata")
    if not isinstance(tmeta, Mapping):
        raise InvalidGraphOutputError("LangGraph output missing sanitization truncation_metadata.")
    for required_key in (
        "was_truncated",
        "serialized_size_bytes",
        "max_total_context_bytes",
    ):
        if required_key not in tmeta:
            raise InvalidGraphOutputError(
                f"LangGraph truncation_metadata missing key: {required_key!r}."
            )

    returned_summary = output_state["deterministic_findings"].get("summary")
    if returned_summary != expected_summary:
        raise InvalidGraphOutputError(
            "LangGraph workflow altered deterministic summary counts or severities."
        )

    exec_meta = output_state["execution_metadata"]
    if not isinstance(exec_meta, Mapping) or "processing_duration_ms" not in exec_meta:
        raise InvalidGraphOutputError("LangGraph output missing valid execution_metadata.")

    return output_state  # type: ignore[return-value]


def _invoke_workflow_with_timeout(
    graph_safe_state: DevLensAnalysisState,
    *,
    timeout_seconds: float,
    use_multi_agent: bool = False,
) -> Any:
    """Invoke compiled LangGraph workflow once with bounded wall-clock timeout protection."""
    if timeout_seconds <= 0:
        raise ValueError("timeout_seconds must be positive.")

    invoke_attr = "invoke_multi_agent_workflow" if use_multi_agent else "invoke_devlens_workflow"
    graph_attr = "multi_agent_graph" if use_multi_agent else "devlens_graph"
    invoke_fn = getattr(ai_workflow, invoke_attr, None)
    compiled_graph = getattr(ai_workflow, graph_attr, None)
    if not callable(invoke_fn) or compiled_graph is None:
        raise LangGraphUnavailableError("Compiled LangGraph workflow is unavailable.")

    executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="devlens-ai")
    try:
        future = executor.submit(invoke_fn, graph_safe_state)
    except Exception as exc:
        executor.shutdown(wait=False)
        raise LangGraphUnavailableError("Failed to schedule LangGraph execution.") from exc

    try:
        return future.result(timeout=timeout_seconds)
    except FuturesTimeoutError as exc:
        future.cancel()
        executor.shutdown(wait=False, cancel_futures=True)
        raise GraphExecutionTimeoutError("LangGraph workflow exceeded timeout.") from exc
    except ImportError as exc:
        raise LangGraphUnavailableError("LangGraph dependency is unavailable.") from exc
    finally:
        executor.shutdown(wait=False)


_T = TypeVar("_T")


def _run_async_safely(coro: Awaitable[_T]) -> _T:
    """Execute an async provider coroutine from sync FastAPI or existing-loop callers."""

    async def _runner() -> _T:
        return await coro

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(_runner())

    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="devlens-ai-async") as pool:
        return pool.submit(asyncio.run, _runner()).result()


def _infer_hypothesis_severity(baseline: UnifiedAnalysisResponse) -> str:
    counts = baseline.summary.issue_severity_counts
    if counts.critical > 0 or counts.high > 0:
        return "high"
    if counts.medium > 0:
        return "medium"
    return "low"


def _map_category_to_status_and_reason(
    code: str | None,
) -> tuple[AIEnrichmentContainerStatus, AIFailureReason]:
    mapping: dict[str, tuple[AIEnrichmentContainerStatus, AIFailureReason]] = {
        ProviderErrorCategory.PROVIDER_DISABLED.value: (
            "unavailable",
            "provider-not-configured",
        ),
        ProviderErrorCategory.PROVIDER_NOT_CONFIGURED.value: (
            "unavailable",
            "provider-not-configured",
        ),
        ProviderErrorCategory.PROVIDER_UNAVAILABLE.value: (
            "unavailable",
            "provider-unavailable",
        ),
        ProviderErrorCategory.NETWORK_ERROR.value: (
            "unavailable",
            "provider-unavailable",
        ),
        ProviderErrorCategory.TIMEOUT.value: ("failed", "provider-timeout"),
        ProviderErrorCategory.RATE_LIMITED.value: ("failed", "provider-rate-limited"),
        ProviderErrorCategory.QUOTA_EXHAUSTED.value: (
            "failed",
            "provider-rate-limited",
        ),
        ProviderErrorCategory.AUTHENTICATION_ERROR.value: ("failed", "provider-error"),
        ProviderErrorCategory.INVALID_RESPONSE.value: ("failed", "provider-error"),
    }
    return mapping.get(str(code or ""), ("failed", "provider-error"))


def _extract_specialist_statuses_summary(
    validated_output: Mapping[str, Any],
) -> SpecialistStatusesSummary | None:
    raw = validated_output.get("specialist_statuses")
    if not isinstance(raw, Mapping):
        return None
    js_val = str(raw["javascript"]) if raw.get("javascript") is not None else None
    net_val = str(raw["network"]) if raw.get("network") is not None else None
    perf_val = str(raw["performance"]) if raw.get("performance") is not None else None
    sup_val = str(raw["supervisor"]) if raw.get("supervisor") is not None else None
    if not any((js_val, net_val, perf_val, sup_val)):
        return None
    return SpecialistStatusesSummary(
        javascript=js_val[:32] if js_val else None,
        network=net_val[:32] if net_val else None,
        performance=perf_val[:32] if perf_val else None,
        supervisor=sup_val[:32] if sup_val else None,
    )


def _enrichment_from_completed_specialist_result(
    specialist_res: Mapping[str, Any],
    validated_output: Mapping[str, Any],
    baseline: UnifiedAnalysisResponse,
    context_meta: AIEnrichmentContextMetadata,
    *,
    specialist_label: str,
    default_title: str,
    causes_key: str,
    include_request_ids: bool = False,
) -> tuple[UnifiedAnalysisAIStatus, AIEnrichmentResult, list[str]]:
    raw_causes = specialist_res.get(causes_key, ())
    structured_hyps = [
        item for item in raw_causes if isinstance(item, RootCauseHypothesis)
    ]

    hyp_severity = _infer_hypothesis_severity(baseline)
    related_ids = [
        str(item)[:120] for item in specialist_res.get("related_issue_ids", ())
    ]
    for finding_id in specialist_res.get("related_finding_ids", ()):
        text = str(finding_id)[:120]
        if text and text not in related_ids:
            related_ids.append(text)
    if include_request_ids:
        for req_id in specialist_res.get("related_request_ids", ()):
            text = str(req_id)[:120]
            if text and text not in related_ids:
                related_ids.append(text)
    related_ids = related_ids[:15]
    confirmed_facts = [
        str(item)[:500] for item in specialist_res.get("confirmed_facts", ())
    ][:20]
    actions_source = (
        specialist_res.get("debugging_actions")
        if "debugging_actions" in specialist_res
        else specialist_res.get("optimization_actions", ())
    )
    actions = [str(item)[:500] for item in actions_source][:15]
    verifications = [
        str(item)[:500] for item in specialist_res.get("verification_steps", ())
    ][:15]
    confidence = str(specialist_res.get("confidence", "low"))
    if confidence not in ("high", "medium", "low"):
        confidence = "low"

    hypotheses: list[RootCauseHypothesis] = []
    lower_label = specialist_label.lower()
    if "javascript" in lower_label:
        spec_domain = "javascript"
        spec_source: HypothesisEvidenceSource = "javascript-analyst"
    elif "network" in lower_label:
        spec_domain = "network"
        spec_source = "network-analyst"
    elif "performance" in lower_label:
        spec_domain = "performance"
        spec_source = "performance-analyst"
    else:
        spec_domain = "cross-domain"
        spec_source = "source-not-specified"

    raw_evidence_items = specialist_res.get("supporting_evidence_items")
    preserved_evidence_items: list[HypothesisEvidenceItem] = []
    if isinstance(raw_evidence_items, (list, tuple)):
        for ev in raw_evidence_items[:25]:
            if isinstance(ev, HypothesisEvidenceItem):
                preserved_evidence_items.append(ev)
            elif isinstance(ev, Mapping):
                try:
                    preserved_evidence_items.append(HypothesisEvidenceItem.model_validate(ev))
                except Exception:
                    continue

    spec_counter_notes = [
        str(note).strip()[:500]
        for note in specialist_res.get("counter_evidence_notes", ())
        if str(note).strip()
    ][:15]

    if structured_hyps:
        hypotheses.extend(structured_hyps[:15])
    else:
        possible_causes = [str(item)[:500] for item in raw_causes][:15]
        if possible_causes or confirmed_facts:
            # Prefer structured evidence items when available; otherwise preserve
            # specialist provenance (never infer Deterministic Engine from missing metadata).
            evidence_items = preserved_evidence_items or [
                HypothesisEvidenceItem(
                    source=spec_source,
                    source_type=f"{spec_domain}-observation",
                    domain=spec_domain,
                    observed_finding=fact[:500],
                    associated_issue_id=related_ids[idx] if idx < len(related_ids) else None,
                    relationship=(
                        f"Observation reported by {specialist_label}."
                        if spec_source != "source-not-specified"
                        else "Observation preserved without structured source metadata."
                    ),
                )
                for idx, fact in enumerate(confirmed_facts[:25])
            ]
            hypotheses.append(
                RootCauseHypothesis(
                    related_finding_ids=related_ids,
                    severity=hyp_severity,  # type: ignore[arg-type]
                    confidence=confidence,  # type: ignore[arg-type]
                    confidence_label=confidence,  # type: ignore[arg-type]
                    title=str(specialist_res.get("summary") or default_title)[:300],
                    domains=[spec_domain] if spec_domain != "cross-domain" else [],
                    confirmed_facts=confirmed_facts,
                    possible_causes=possible_causes,
                    counter_evidence_notes=spec_counter_notes[:10],
                    supporting_evidence_items=evidence_items,
                    recommended_actions=actions,
                    verification_steps=verifications,
                )
            )

    raw_rec_items = specialist_res.get("recommended_action_items")
    structured_rec_items: list[AIRecommendationItem] = []
    if isinstance(raw_rec_items, (list, tuple)):
        for rec in raw_rec_items[:20]:
            if isinstance(rec, AIRecommendationItem):
                structured_rec_items.append(rec)
            elif isinstance(rec, Mapping):
                try:
                    structured_rec_items.append(AIRecommendationItem.model_validate(rec))
                except Exception:
                    continue
    if not structured_rec_items and actions:
        first_hyp_title = hypotheses[0].title if hypotheses else None
        for idx, act_text in enumerate(actions[:15]):
            structured_rec_items.append(
                AIRecommendationItem(
                    id=f"{spec_domain}-rec-{idx + 1}",
                    title=act_text[:250],
                    explanation=None,
                    priority=None,
                    related_domain=spec_domain,
                    related_issue_ids=related_ids[:15],
                    supporting_evidence_refs=preserved_evidence_items[:5],
                    debugging_action=act_text[:1000],
                    verification_step=verifications[idx] if idx < len(verifications) else None,
                    related_hypothesis_title=first_hyp_title,
                    source=specialist_label,
                )
            )

    raw_verif_items = specialist_res.get("verification_step_items")
    structured_verif_items: list[AIVerificationStepItem] = []
    if isinstance(raw_verif_items, (list, tuple)):
        for verif in raw_verif_items[:20]:
            if isinstance(verif, AIVerificationStepItem):
                structured_verif_items.append(verif)
            elif isinstance(verif, Mapping):
                try:
                    structured_verif_items.append(AIVerificationStepItem.model_validate(verif))
                except Exception:
                    continue
    if not structured_verif_items and verifications:
        first_hyp_title = hypotheses[0].title if hypotheses else None
        for idx, verif_text in enumerate(verifications[:15]):
            structured_verif_items.append(
                AIVerificationStepItem(
                    id=f"{spec_domain}-verif-{idx + 1}",
                    what_to_check=verif_text[:500],
                    how_to_check=None,
                    expected_observation=None,
                    related_hypothesis_title=first_hyp_title,
                    related_recommendation_title=(
                        structured_rec_items[idx].title if idx < len(structured_rec_items) else None
                    ),
                    source=specialist_label,
                )
            )

    warnings = [str(w) for w in validated_output.get("warnings", ()) if str(w).strip()][:15]
    exec_sum = str(specialist_res.get("summary") or "")[:2500] or None
    beginner_expl = (
        str(specialist_res.get("beginner_explanation") or "")[:2500] or None
    )
    technical_expl = (
        str(specialist_res.get("technical_explanation") or "")[:3500] or None
    )
    is_partial = not (exec_sum and beginner_expl and technical_expl)
    enrichment = AIEnrichmentResult(
        deterministic_status="completed",
        status="successful",
        reason_code=None,
        opted_in=True,
        provider_configured=True,
        sanitized_context_applied=True,
        retryable=False,
        message=(
            f"{specialist_label} generated structured guidance from sanitized context; "
            "deterministic findings remain unchanged."
        ),
        context_metadata=context_meta,
        executive_summary=exec_sum,
        beginner_explanation=beginner_expl,
        technical_explanation=technical_expl,
        is_partial=is_partial,
        specialist_statuses=_extract_specialist_statuses_summary(validated_output),
        hypotheses=hypotheses,
        recommended_actions=structured_rec_items[:20],
        verification_steps=structured_verif_items[:20],
        counter_evidence_notes=spec_counter_notes,
        warnings=warnings,
    )
    return "successful", enrichment, warnings


def _enrichment_from_failed_specialist_result(
    specialist_res: Mapping[str, Any],
    context_meta: AIEnrichmentContextMetadata,
    *,
    specialist_label: str,
) -> tuple[UnifiedAnalysisAIStatus, AIEnrichmentResult, list[str]]:
    err_info = (
        specialist_res.get("error")
        if isinstance(specialist_res.get("error"), Mapping)
        else {}
    )
    err_code = str(err_info.get("code") or "")
    mapped_status, mapped_reason = _map_category_to_status_and_reason(err_code)
    err_msg = str(
        err_info.get("message")
        or f"{specialist_label} could not complete; deterministic results remain intact."
    )[:500]
    is_configured = err_code not in (
        ProviderErrorCategory.PROVIDER_DISABLED.value,
        ProviderErrorCategory.PROVIDER_NOT_CONFIGURED.value,
    )
    enrichment = AIEnrichmentResult(
        deterministic_status="completed",
        status=mapped_status,
        reason_code=mapped_reason,
        opted_in=True,
        provider_configured=is_configured,
        sanitized_context_applied=True,
        retryable=bool(err_info.get("retryable", False)),
        message=err_msg,
        context_metadata=context_meta,
        warnings=[err_msg],
    )
    return mapped_status, enrichment, [err_msg]


def run_langgraph_enrichment(
    payload: UnifiedAnalysisRequest,
    baseline: UnifiedAnalysisResponse,
    *,
    context_limits: AIContextLimits | None = None,
    timeout_seconds: float | None = None,
    orchestrate_multi_agent: bool = False,
) -> tuple[UnifiedAnalysisAIStatus, AIEnrichmentResult, list[str]]:
    """Run adapter -> privacy sanitization -> bounded LangGraph execution -> Gemini provider.

    Preserves deterministic baseline findings across all outcomes. When Gemini is disabled
    or unconfigured, returns ``'unavailable'`` with ``reason_code='provider-not-configured'``
    without calling external SDK endpoints. When Gemini is configured and enabled, invokes
    structured response generation on the sanitized, bounded context and handles provider
    errors with safe deterministic fallback.
    """
    settings_obj = get_settings()
    resolved_timeout = float(
        timeout_seconds
        if timeout_seconds is not None
        else settings_obj.ai_execution_timeout_seconds
    )
    if timeout_seconds is None:
        gemini_cfg = getattr(settings_obj, "gemini", None)
        if gemini_cfg is not None and getattr(gemini_cfg, "enabled", False):
            provider_timeout = float(getattr(gemini_cfg, "timeout_seconds", 0.0))
            if resolved_timeout <= provider_timeout:
                resolved_timeout = min(240.0, provider_timeout + 10.0)

    adapted_state = adapt_unified_analysis_to_state(
        payload,
        deterministic_response=baseline,
        context_limits=context_limits,
    )
    sanitized_context = adapted_state["sanitized_context"]
    if not sanitized_context.get("redaction_applied", False):
        raise DevLensAIError("Privacy sanitization gate rejected AI workflow execution.")

    graph_safe_state = sanitize_state_for_langgraph(
        adapted_state,
        limits=context_limits,
    )
    raw_output = _invoke_workflow_with_timeout(
        graph_safe_state,
        timeout_seconds=resolved_timeout,
        use_multi_agent=orchestrate_multi_agent,
    )
    validated_output = validate_langgraph_output_state(
        raw_output,
        expected_summary=baseline.summary,
    )

    final_sanitized = validated_output["sanitized_context"]
    tmeta = final_sanitized["truncation_metadata"]
    context_meta = AIEnrichmentContextMetadata(
        redacted_fields_count=int(final_sanitized["redacted_fields_count"]),
        redaction_categories=list(final_sanitized["redaction_categories"]),
        was_truncated=bool(tmeta["was_truncated"]),
        serialized_size_bytes=int(tmeta["serialized_size_bytes"]),
        max_total_context_bytes=int(tmeta["max_total_context_bytes"]),
    )

    sup_res = validated_output.get("supervisor_synthesis")
    if isinstance(sup_res, Mapping):
        sup_status = sup_res.get("status")
        if sup_status == "completed":
            prioritized_recs = validated_output.get("prioritized_recommendations", ())
            rec_actions = [
                str(rec.get("action") or "")[:500]
                for rec in prioritized_recs
                if isinstance(rec, Mapping) and rec.get("action")
            ][:15]
            rec_steps = [
                str(rec.get("verification_step") or "")[:500]
                for rec in prioritized_recs
                if isinstance(rec, Mapping) and rec.get("verification_step")
            ][:15]
            hyps: list[RootCauseHypothesis] = []
            for idx, hyp in enumerate(sup_res.get("root_cause_hypotheses", ())):
                if isinstance(hyp, RootCauseHypothesis):
                    hyps.append(
                        hyp.model_copy(
                            update={
                                "recommended_actions": rec_actions if idx == 0 else hyp.recommended_actions,
                                "verification_steps": rec_steps if idx == 0 else hyp.verification_steps,
                            }
                        )
                    )
            if not hyps and (sup_res.get("executive_summary") or rec_actions):
                hyps.append(
                    RootCauseHypothesis(
                        related_finding_ids=[],
                        severity=_infer_hypothesis_severity(baseline),  # type: ignore[arg-type]
                        confidence=str(sup_res.get("confidence") or "low")
                        if str(sup_res.get("confidence")) in ("high", "medium", "low")
                        else "low",  # type: ignore[arg-type]
                        title=str(sup_res.get("executive_summary") or "Supervisor Synthesis")[:300],
                        confirmed_facts=[],
                        possible_causes=[],
                        recommended_actions=rec_actions,
                        verification_steps=rec_steps,
                    )
                )
            warnings = [
                str(w) for w in validated_output.get("warnings", ()) if str(w).strip()
            ][:15]
            exec_sum = str(sup_res.get("executive_summary") or "")[:2500] or None
            beginner_expl = (
                str(sup_res.get("beginner_explanation") or "")[:2500] or None
            )
            technical_expl = (
                str(sup_res.get("technical_explanation") or "")[:3500] or None
            )
            spec_statuses = validated_output.get("specialist_statuses", {})
            has_specialist_gap = any(
                spec_statuses.get(role) in ("failed", "skipped")
                for role in ("javascript", "network", "performance")
            )
            is_partial = (
                has_specialist_gap
                or not (exec_sum and beginner_expl and technical_expl)
            )
            sup_counter_notes = [
                str(item).strip()[:500]
                for item in sup_res.get("counter_evidence_notes", ())
                if str(item).strip()
            ][:20]
            unresolved_issues = [
                str(item).strip()[:500]
                for item in sup_res.get("resolved_conflicts", ())
                if str(item).strip()
            ][:15]
            first_sup_hyp_title = hyps[0].title if hyps else None
            sup_rec_items: list[AIRecommendationItem] = []
            sup_verif_items: list[AIVerificationStepItem] = []
            for idx, rec in enumerate(prioritized_recs):
                if not isinstance(rec, Mapping) or not rec.get("action"):
                    continue
                rec_title = str(rec.get("title") or rec.get("action") or "Recommended step")[:250]
                raw_prio = str(rec.get("priority") or "").lower()
                rec_prio = (
                    raw_prio
                    if raw_prio in ("critical", "high", "medium", "low")
                    else None
                )
                rel_ids = [
                    str(item)[:160]
                    for item in (
                        list(rec.get("related_issue_ids", ()))
                        + list(rec.get("related_finding_ids", ()))
                    )
                    if str(item).strip()
                ][:15]
                raw_refs = rec.get("supporting_evidence_items", ())
                ev_refs: list[HypothesisEvidenceItem] = []
                if isinstance(raw_refs, (list, tuple)):
                    for ev in raw_refs[:15]:
                        if isinstance(ev, HypothesisEvidenceItem):
                            ev_refs.append(ev)
                        elif isinstance(ev, Mapping):
                            try:
                                ev_refs.append(HypothesisEvidenceItem.model_validate(ev))
                            except Exception:
                                continue
                verif_step = str(rec.get("verification_step") or "").strip()[:500] or None
                how_verify = str(rec.get("how_to_verify") or "").strip()[:1000] or None
                exp_obs = str(rec.get("expected_observation") or "").strip()[:500] or None
                src_label = str(rec.get("source") or "supervisor-synthesis")[:60]

                sup_rec_items.append(
                    AIRecommendationItem(
                        id=f"sup-rec-{idx + 1}",
                        title=rec_title,
                        explanation=str(rec.get("rationale") or "")[:1000] or None,
                        priority=rec_prio,  # type: ignore[arg-type]
                        related_domain=str(rec.get("domain") or "")[:40] or None,
                        related_issue_ids=rel_ids,
                        supporting_evidence_refs=ev_refs,
                        debugging_action=str(rec.get("action") or "")[:1000],
                        verification_step=verif_step,
                        related_hypothesis_title=first_sup_hyp_title,
                        source=src_label,
                    )
                )
                if verif_step:
                    sup_verif_items.append(
                        AIVerificationStepItem(
                            id=f"sup-verif-{len(sup_verif_items) + 1}",
                            what_to_check=verif_step,
                            how_to_check=how_verify,
                            expected_observation=exp_obs,
                            related_hypothesis_title=first_sup_hyp_title,
                            related_recommendation_title=rec_title,
                            source=src_label,
                        )
                    )

            enrichment = AIEnrichmentResult(
                deterministic_status="completed",
                status="successful",
                reason_code=None,
                opted_in=True,
                provider_configured=True,
                sanitized_context_applied=True,
                retryable=False,
                message=(
                    "Supervisor Agent synthesized structured multi-domain guidance from sanitized context; "
                    "deterministic findings remain unchanged."
                ),
                context_metadata=context_meta,
                executive_summary=exec_sum,
                beginner_explanation=beginner_expl,
                technical_explanation=technical_expl,
                is_partial=is_partial,
                specialist_statuses=_extract_specialist_statuses_summary(validated_output),
                hypotheses=hyps[:15],
                recommended_actions=sup_rec_items[:20],
                verification_steps=sup_verif_items[:20],
                counter_evidence_notes=sup_counter_notes,
                unresolved_issues=unresolved_issues,
                warnings=warnings,
            )
            return "successful", enrichment, warnings
        if sup_status == "failed":
            return _enrichment_from_failed_specialist_result(
                sup_res,
                context_meta,
                specialist_label="Supervisor Agent",
            )

    for key, label, default_title, causes_key, include_req in (
        (
            "javascript_result",
            "JavaScript Error Analyst",
            "JavaScript Error Analysis",
            "root_cause_hypotheses",
            False,
        ),
        (
            "network_result",
            "Network Diagnosis Analyst",
            "Network Diagnosis Analysis",
            "likely_causes",
            True,
        ),
        (
            "performance_result",
            "Performance Analysis Analyst",
            "Performance Analysis",
            "root_cause_hypotheses",
            False,
        ),
    ):
        specialist_res = validated_output.get(key)
        if not isinstance(specialist_res, Mapping):
            continue
        specialist_status = specialist_res.get("status")
        if specialist_status == "completed":
            return _enrichment_from_completed_specialist_result(
                specialist_res,
                validated_output,
                baseline,
                context_meta,
                specialist_label=label,
                default_title=default_title,
                causes_key=causes_key,
                include_request_ids=include_req,
            )
        if specialist_status == "failed":
            return _enrichment_from_failed_specialist_result(
                specialist_res,
                context_meta,
                specialist_label=label,
            )

    from app.ai.provider import DebuggingExplanationRequest, resolve_ai_provider

    provider = resolve_ai_provider()
    readiness = provider.check_readiness()
    if not readiness.ready:
        reason_code: AIFailureReason = readiness.reason_code or "provider-not-configured"
        ai_warning = (
            "AI opt-in accepted (includeAi=true) and privacy-sanitized bounded context "
            "validated via LangGraph; external Gemini provider is not configured."
        )
        enrichment = AIEnrichmentResult(
            deterministic_status="completed",
            status="unavailable",
            reason_code=reason_code,
            opted_in=True,
            provider_configured=False,
            sanitized_context_applied=True,
            retryable=False,
            message=(
                "Sanitized bounded AI context passed LangGraph validation; external Gemini provider is disabled or unconfigured."
            ),
            context_metadata=context_meta,
            warnings=[ai_warning],
        )
        return "unavailable", enrichment, [ai_warning]

    provider_req = DebuggingExplanationRequest(
        sanitized_context=final_sanitized,
        opted_in=True,
        explanation_mode=payload.explanation_mode,
    )
    try:
        provider_result = _run_async_safely(
            provider.generate_structured_debugging_explanation(provider_req)
        )
    except DevLensAIError as exc:
        is_configured = exc.error_category not in (
            ProviderErrorCategory.PROVIDER_DISABLED,
            ProviderErrorCategory.PROVIDER_NOT_CONFIGURED,
        )
        enrichment = AIEnrichmentResult(
            deterministic_status="completed",
            status=exc.status,
            reason_code=exc.reason_code,
            opted_in=True,
            provider_configured=is_configured,
            sanitized_context_applied=True,
            retryable=exc.retryable,
            message=exc.public_message,
            context_metadata=context_meta,
            warnings=[exc.public_message],
        )
        return exc.status, enrichment, [exc.public_message]

    from app.ai.contracts import build_structured_action_and_verification_items

    structured = provider_result.explanation
    hyp_severity = _infer_hypothesis_severity(baseline)
    limitations_warnings = list(structured.limitations)[:15]
    top_counter_notes = [
        str(note).strip()[:500]
        for note in structured.counter_evidence_notes
        if str(note).strip()
    ][:20]
    mapped_hypotheses = [
        hyp.to_root_cause_hypothesis(
            severity=hyp_severity,  # type: ignore[arg-type]
            limitations=limitations_warnings,
            extra_counter_evidence_notes=top_counter_notes,
        )
        for hyp in structured.root_cause_hypotheses
    ][:15]
    fallback_rec_items, fallback_verif_items = build_structured_action_and_verification_items(
        structured.recommended_actions,
        source_label="structured-ai-provider",
        hypotheses_titles=[hyp.title for hyp in mapped_hypotheses if hyp.title],
    )
    enrichment = AIEnrichmentResult(
        deterministic_status="completed",
        status="successful",
        reason_code=None,
        opted_in=True,
        provider_configured=True,
        sanitized_context_applied=True,
        retryable=False,
        message=(
            "Structured AI debugging explanation generated from sanitized bounded context; "
            "deterministic findings remain unchanged."
        ),
        context_metadata=context_meta,
        executive_summary=structured.issue_explanation,
        beginner_explanation=structured.beginner_explanation,
        technical_explanation=structured.technical_explanation,
        is_partial=not (
            structured.issue_explanation
            and structured.beginner_explanation
            and structured.technical_explanation
        ),
        hypotheses=mapped_hypotheses,
        recommended_actions=fallback_rec_items,
        verification_steps=fallback_verif_items,
        counter_evidence_notes=top_counter_notes,
        warnings=limitations_warnings,
    )
    return "successful", enrichment, limitations_warnings


def run_multi_agent_enrichment(
    payload: UnifiedAnalysisRequest,
    baseline: UnifiedAnalysisResponse,
    *,
    context_limits: AIContextLimits | None = None,
    timeout_seconds: float | None = None,
) -> tuple[UnifiedAnalysisAIStatus, AIEnrichmentResult, list[str]]:
    """Execute the full Stage 8.6.5 conditional/parallel multi-agent workflow with deterministic fallback."""
    return run_langgraph_enrichment(
        payload,
        baseline,
        context_limits=context_limits,
        timeout_seconds=timeout_seconds,
        orchestrate_multi_agent=True,
    )


__all__ = [
    "AIOptInRequiredError",
    "AIProviderAuthenticationError",
    "AIProviderConnectionError",
    "AIProviderDisabledError",
    "AIProviderError",
    "AIProviderNotConfiguredError",
    "AIProviderQuotaExhaustedError",
    "AIProviderRateLimitError",
    "AIProviderStructuredOutputError",
    "AIProviderTimeoutError",
    "AIProviderUnavailableError",
    "DevLensAIError",
    "GraphExecutionTimeoutError",
    "InvalidGraphOutputError",
    "LangGraphUnavailableError",
    "ProviderErrorCategory",
    "run_langgraph_enrichment",
    "run_multi_agent_enrichment",
    "sanitize_state_for_langgraph",
    "validate_langgraph_output_state",
]
