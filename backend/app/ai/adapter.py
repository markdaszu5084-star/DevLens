"""Actual DevLens telemetry & deterministic analysis adapter for LangGraph state.

Converts validated Stage 7.2/7.3 DevLens Pydantic payloads and real outputs
from ``app.services.analysis.process_unified_analysis`` / ``app.services.events``
into ``DevLensAnalysisState`` without recalculating severities, counts,
findings, or recommendations, and without exposing raw telemetry inside
``sanitized_context``.
"""

from __future__ import annotations

from collections.abc import Sequence

from app.ai.privacy import AIContextLimits
from app.ai.state import (
    DevLensAnalysisState,
    create_initial_analysis_state,
)
from app.schemas.analysis import (
    JavaScriptEventResponse,
    JavaScriptEventsRequest,
    NetworkEventResponse,
    NetworkEventsRequest,
    PerformanceEventResponse,
    UnifiedAnalysisRequest,
    UnifiedAnalysisResponse,
)
from app.schemas.issues import (
    Issue,
    JavaScriptIssueMetadata,
    NetworkIssueMetadata,
    validate_sanitized_url,
)
from app.schemas.performance import ExplanationMode, PerformanceAnalysisRequest
from app.services.analysis import _build_deterministic_baseline
from app.services.events import is_failed_network_request
from app.services.sanitization import sanitize_url


def _resolve_adapter_page_url(
    *,
    page_url: str | None = None,
    performance_request: PerformanceAnalysisRequest | None = None,
    javascript_request: JavaScriptEventsRequest | None = None,
    network_request: NetworkEventsRequest | None = None,
    issues: Sequence[Issue] = (),
) -> str:
    """Resolve a sanitized page URL from available domain inputs without altering schemas."""
    if page_url is not None:
        validate_sanitized_url(page_url)

    candidates: list[str | None] = [
        page_url,
        performance_request.page_context.page_url
        if performance_request is not None
        else None,
        javascript_request.page_url if javascript_request is not None else None,
        network_request.page_url if network_request is not None else None,
    ]
    for issue in issues:
        if isinstance(issue.metadata, JavaScriptIssueMetadata) and issue.metadata.filename:
            candidates.append(issue.metadata.filename)
        elif isinstance(issue.metadata, NetworkIssueMetadata):
            candidates.append(issue.metadata.url)

    for candidate in candidates:
        if candidate:
            cleaned = sanitize_url(candidate)
            if cleaned:
                return cleaned

    raise ValueError("Unable to resolve a valid pageUrl from provided inputs.")


def _resolve_captured_at(
    *,
    captured_at: int | None = None,
    javascript_request: JavaScriptEventsRequest | None = None,
    network_request: NetworkEventsRequest | None = None,
    performance_request: PerformanceAnalysisRequest | None = None,
    issues: Sequence[Issue] = (),
) -> int:
    if captured_at is not None:
        if captured_at < 0:
            raise ValueError("captured_at must be a non-negative integer.")
        return captured_at

    timestamps = [
        item.captured_at
        for item in (javascript_request, network_request, performance_request)
        if item is not None
    ]
    timestamps.extend(issue.timestamp for issue in issues)
    return max(timestamps) if timestamps else 0


def _validate_domain_response_consistency(
    *,
    javascript_request: JavaScriptEventsRequest | None,
    javascript_response: JavaScriptEventResponse | None,
    network_request: NetworkEventsRequest | None,
    network_response: NetworkEventResponse | None,
    performance_request: PerformanceAnalysisRequest | None,
    performance_response: PerformanceEventResponse | None,
) -> None:
    if javascript_response is not None:
        if not isinstance(javascript_response, JavaScriptEventResponse):
            raise TypeError(
                "javascript_response must be a JavaScriptEventResponse instance."
            )
        if javascript_request is None:
            raise ValueError(
                "javascript_request is required when javascript_response is provided."
            )
        if javascript_response.accepted_count != len(javascript_request.events):
            raise ValueError(
                "javascript_response.accepted_count does not match javascript_request.events length."
            )

    if network_response is not None:
        if not isinstance(network_response, NetworkEventResponse):
            raise TypeError(
                "network_response must be a NetworkEventResponse instance."
            )
        if network_request is None:
            raise ValueError(
                "network_request is required when network_response is provided."
            )
        if network_response.accepted_count != len(network_request.requests):
            raise ValueError(
                "network_response.accepted_count does not match network_request.requests length."
            )
        actual_failed = sum(
            1 for req in network_request.requests if is_failed_network_request(req)
        )
        if network_response.summary.failed_count != actual_failed:
            raise ValueError(
                "network_response.summary.failed_count does not match network_request failures."
            )

    if performance_response is not None:
        if not isinstance(performance_response, PerformanceEventResponse):
            raise TypeError(
                "performance_response must be a PerformanceEventResponse instance."
            )
        if performance_request is None:
            raise ValueError(
                "performance_request is required when performance_response is provided."
            )
        if performance_response.summary.findings_count != len(
            performance_request.deterministic_findings
        ):
            raise ValueError(
                "performance_response.summary.findings_count does not match deterministic_findings length."
            )


def adapt_unified_analysis_to_state(
    request: UnifiedAnalysisRequest,
    *,
    deterministic_response: UnifiedAnalysisResponse | None = None,
    request_id: str | None = None,
    started_at_ms: int | None = None,
    context_limits: AIContextLimits | None = None,
) -> DevLensAnalysisState:
    """Adapt a validated UnifiedAnalysisRequest and deterministic output into DevLensAnalysisState.

    When ``deterministic_response`` is provided, its validated issues,
    severity counts, performance findings, and warnings are preserved verbatim
    without recalculation. Otherwise ``process_unified_analysis(request)`` is
    invoked to produce the authoritative deterministic result.
    """
    if not isinstance(request, UnifiedAnalysisRequest):
        raise TypeError("request must be a validated UnifiedAnalysisRequest instance.")
    if deterministic_response is not None and not isinstance(
        deterministic_response, UnifiedAnalysisResponse
    ):
        raise TypeError(
            "deterministic_response must be a validated UnifiedAnalysisResponse instance."
        )

    authoritative_response = (
        deterministic_response
        if deterministic_response is not None
        else _build_deterministic_baseline(request)
    )
    resolved_request_id = request_id or authoritative_response.request_id

    return create_initial_analysis_state(
        request,
        request_id=resolved_request_id,
        deterministic_response=authoritative_response,
        started_at_ms=started_at_ms,
        context_limits=context_limits,
    )


def adapt_domain_events_to_state(
    *,
    javascript_request: JavaScriptEventsRequest | None = None,
    javascript_response: JavaScriptEventResponse | None = None,
    network_request: NetworkEventsRequest | None = None,
    network_response: NetworkEventResponse | None = None,
    performance_request: PerformanceAnalysisRequest | None = None,
    performance_response: PerformanceEventResponse | None = None,
    issues: Sequence[Issue] = (),
    page_url: str | None = None,
    captured_at: int | None = None,
    explanation_mode: ExplanationMode | None = None,
    request_id: str | None = None,
    started_at_ms: int | None = None,
    context_limits: AIContextLimits | None = None,
) -> DevLensAnalysisState:
    """Adapt any combination of JS, Network, Performance, and Issue telemetry into DevLensAnalysisState."""
    if javascript_request is not None and not isinstance(
        javascript_request, JavaScriptEventsRequest
    ):
        raise TypeError(
            "javascript_request must be a JavaScriptEventsRequest instance."
        )
    if network_request is not None and not isinstance(
        network_request, NetworkEventsRequest
    ):
        raise TypeError("network_request must be a NetworkEventsRequest instance.")
    if performance_request is not None and not isinstance(
        performance_request, PerformanceAnalysisRequest
    ):
        raise TypeError(
            "performance_request must be a PerformanceAnalysisRequest instance."
        )

    validated_issues: list[Issue] = []
    for item in issues:
        if not isinstance(item, Issue):
            raise TypeError("Every item in issues must be a validated Issue instance.")
        validated_issues.append(item.model_copy(deep=True))

    _validate_domain_response_consistency(
        javascript_request=javascript_request,
        javascript_response=javascript_response,
        network_request=network_request,
        network_response=network_response,
        performance_request=performance_request,
        performance_response=performance_response,
    )

    js_errors = (
        [event.model_copy(deep=True) for event in javascript_request.events]
        if javascript_request is not None
        else []
    )
    net_requests = (
        [req.model_copy(deep=True) for req in network_request.requests]
        if network_request is not None
        else []
    )
    perf_copy = (
        performance_request.model_copy(deep=True)
        if performance_request is not None
        else None
    )

    if not (validated_issues or js_errors or net_requests or perf_copy is not None):
        raise ValueError(
            "At least one JavaScript, Network, Performance, or Issue input must be provided."
        )

    resolved_page_url = _resolve_adapter_page_url(
        page_url=page_url,
        performance_request=perf_copy,
        javascript_request=javascript_request,
        network_request=network_request,
        issues=validated_issues,
    )
    resolved_captured_at = _resolve_captured_at(
        captured_at=captured_at,
        javascript_request=javascript_request,
        network_request=network_request,
        performance_request=perf_copy,
        issues=validated_issues,
    )
    resolved_mode: ExplanationMode = (
        explanation_mode
        if explanation_mode is not None
        else (
            perf_copy.page_context.explanation_mode
            if perf_copy is not None
            else "developer"
        )
    )

    unified_request = UnifiedAnalysisRequest(
        captured_at=resolved_captured_at,
        page_url=resolved_page_url,
        explanation_mode=resolved_mode,
        issues=validated_issues,
        javascript_errors=js_errors,
        network_requests=net_requests,
        performance=perf_copy,
    )

    resolved_request_id = request_id or next(
        (
            resp.request_id
            for resp in (
                performance_response,
                network_response,
                javascript_response,
            )
            if resp is not None
        ),
        None,
    )

    return adapt_unified_analysis_to_state(
        unified_request,
        request_id=resolved_request_id,
        started_at_ms=started_at_ms,
        context_limits=context_limits,
    )


def adapt_javascript_events_to_state(
    request: JavaScriptEventsRequest,
    *,
    response: JavaScriptEventResponse | None = None,
    issues: Sequence[Issue] = (),
    explanation_mode: ExplanationMode = "developer",
    started_at_ms: int | None = None,
    context_limits: AIContextLimits | None = None,
) -> DevLensAnalysisState:
    """Adapt JavaScript error telemetry into a typed DevLensAnalysisState."""
    for issue in issues:
        if not isinstance(issue, Issue):
            raise TypeError("Every item in issues must be a validated Issue instance.")
        if issue.source != "javascript":
            raise ValueError(
                f"Expected JavaScript issue source for JS adapter, received {issue.source!r}."
            )

    return adapt_domain_events_to_state(
        javascript_request=request,
        javascript_response=response,
        issues=issues,
        explanation_mode=explanation_mode,
        started_at_ms=started_at_ms,
        context_limits=context_limits,
    )


def adapt_network_events_to_state(
    request: NetworkEventsRequest,
    *,
    response: NetworkEventResponse | None = None,
    issues: Sequence[Issue] = (),
    explanation_mode: ExplanationMode = "developer",
    started_at_ms: int | None = None,
    context_limits: AIContextLimits | None = None,
) -> DevLensAnalysisState:
    """Adapt Network request telemetry into a typed DevLensAnalysisState."""
    for issue in issues:
        if not isinstance(issue, Issue):
            raise TypeError("Every item in issues must be a validated Issue instance.")
        if issue.source != "network":
            raise ValueError(
                f"Expected Network issue source for Network adapter, received {issue.source!r}."
            )

    return adapt_domain_events_to_state(
        network_request=request,
        network_response=response,
        issues=issues,
        explanation_mode=explanation_mode,
        started_at_ms=started_at_ms,
        context_limits=context_limits,
    )


def adapt_performance_events_to_state(
    request: PerformanceAnalysisRequest,
    *,
    response: PerformanceEventResponse | None = None,
    started_at_ms: int | None = None,
    context_limits: AIContextLimits | None = None,
) -> DevLensAnalysisState:
    """Adapt Performance Monitor telemetry into a typed DevLensAnalysisState."""
    return adapt_domain_events_to_state(
        performance_request=request,
        performance_response=response,
        started_at_ms=started_at_ms,
        context_limits=context_limits,
    )


__all__ = [
    "adapt_domain_events_to_state",
    "adapt_javascript_events_to_state",
    "adapt_network_events_to_state",
    "adapt_performance_events_to_state",
    "adapt_unified_analysis_to_state",
]
