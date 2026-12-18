"""Typed LangGraph state definitions for DevLens Stage 8+ multi-agent diagnostics.

Legacy Compatibility Note (Stage 8.3.2):
    Pre-existing Stage 6.7/7.2/7.3 Pydantic response schemas remain untouched in
    this stage for backward compatibility with Chrome extension consumers:
    - `app.schemas.performance.PerformanceAnalysisResponse.source` still declares
      `Literal["deterministic-fallback", "flowise-agentflow-v2"]` (Flowise legacy).
    - `app.schemas.analysis.UnifiedAnalysisResponse.ai_enrichment_status` is still
      locked to `Literal["not-configured"]`, matching
      `extension/src/services/api-client.ts` (`parseUnifiedAnalysisResponse`).
    These legacy contract constraints will be migrated when FastAPI endpoints are
    connected to LangGraph in a later stage.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Annotated, Any, Literal, NotRequired, TypedDict

from app.ai.privacy import (
    AIContextLimits,
    ContextTruncationMetadata,
    measure_serialized_context_bytes,
    sanitize_stack_trace_for_ai,
    sanitize_text_for_ai,
    sanitize_url_for_ai,
)

from app.schemas.analysis import (
    SeverityCounts,
    UnifiedAnalysisRequest,
    UnifiedAnalysisResponse,
    UnifiedAnalysisSummary,
)
from app.schemas.issues import (
    DebuggingRecommendation,
    Issue,
    IssueCategory,
    IssueSeverity,
    JavaScriptErrorRecord,
    JavaScriptErrorSource,
    JavaScriptIssueMetadata,
    NetworkFailureSubtype,
    NetworkIssueMetadata,
    NetworkRequest,
    NetworkResourceType,
)
from app.schemas.performance import (
    CoreWebVitalsBundle,
    CorrelatedIssuesSummary,
    ExplanationMode,
    LongTaskSummary,
    OverallPerformanceAssessment,
    PerformanceAnalysisRequest,
    PerformanceFinding,
    PerformanceFindingCategory,
    PerformanceFindingConfidence,
    PerformancePriorityGroup,
    PerformanceResourceSummary,
    RootCauseHypothesis,
)
from app.services.analysis import _build_deterministic_baseline
from app.services.events import generate_request_id, now_epoch_ms
from app.services.sanitization import sanitize_url

SpecialistKey = Literal["javascript", "network", "performance", "supervisor"]
SpecialistExecutionStatus = Literal["pending", "completed", "skipped", "failed"]
AIEnrichmentStatus = Literal[
    "completed",
    "partial",
    "fallback",
    "skipped",
    "not-configured",
]

VALID_SPECIALIST_KEYS: tuple[SpecialistKey, ...] = (
    "javascript",
    "network",
    "performance",
    "supervisor",
)
VALID_SPECIALIST_STATUSES: tuple[SpecialistExecutionStatus, ...] = (
    "pending",
    "completed",
    "skipped",
    "failed",
)
VALID_AI_ENRICHMENT_STATUSES: tuple[AIEnrichmentStatus, ...] = (
    "completed",
    "partial",
    "fallback",
    "skipped",
    "not-configured",
)


class ValidatedInputContext(TypedDict):
    """Immutable-intent container holding the validated Stage 7.2/7.3 request payload."""

    request_id: str
    captured_at: int
    page_url: str
    explanation_mode: ExplanationMode
    request: UnifiedAnalysisRequest


class DeterministicFindingsContext(TypedDict):
    """Read-only deterministic rule outputs preserved untouched from local/backend rules."""

    summary: UnifiedAnalysisSummary
    issue_severity_counts: SeverityCounts
    validated_issues: tuple[Issue, ...]
    deterministic_recommendations: tuple[DebuggingRecommendation, ...]
    performance_findings: tuple[PerformanceFinding, ...]
    performance_assessment: OverallPerformanceAssessment | None
    correlated_issues_summary: CorrelatedIssuesSummary | None
    baseline_warnings: tuple[str, ...]


class SanitizedJavaScriptContextItem(TypedDict):
    """LLM-safe redacted JavaScript issue/error summary without raw telemetry objects."""

    issue_id: str
    fingerprint: str | None
    error_type: str | None
    source: JavaScriptErrorSource
    category: IssueCategory
    severity: IssueSeverity
    occurrence_count: int
    redacted_title: str
    redacted_message: str
    redacted_location: str | None
    redacted_stack_excerpt: str | None
    deterministic_recommendation_summary: str | None


class SanitizedNetworkContextItem(TypedDict):
    """LLM-safe redacted Network request/issue summary without headers, cookies, or PII."""

    issue_id: str | None
    request_id: str
    method: str
    status_code: int | None
    status_text: str | None
    resource_type: NetworkResourceType
    duration_ms: int | None
    confirmed_failure: bool
    failure_subtype: NetworkFailureSubtype | None
    severity: IssueSeverity | None
    category: IssueCategory | None
    redacted_url: str
    redacted_error_reason: str | None
    deterministic_recommendation_summary: str | None


class SanitizedPerformanceFindingItem(TypedDict):
    """LLM-safe redacted deterministic performance finding summary."""

    finding_id: str
    category: PerformanceFindingCategory
    severity: IssueSeverity
    priority_group: PerformancePriorityGroup
    confidence: PerformanceFindingConfidence
    observed_value: str
    redacted_metric_or_resource: str
    redacted_title: str
    redacted_explanation: str
    redacted_evidence: tuple[str, ...]


class SanitizedPerformanceContext(TypedDict):
    """LLM-safe performance telemetry summary reusing numeric/enum contract models."""

    overall_assessment: OverallPerformanceAssessment
    core_web_vitals: CoreWebVitalsBundle
    long_task_summary: LongTaskSummary
    resource_summary: PerformanceResourceSummary
    correlated_issues_summary: CorrelatedIssuesSummary | None
    redacted_navigation_highlights: tuple[str, ...]
    redacted_slowest_resource_summaries: tuple[str, ...]
    redacted_findings: tuple[SanitizedPerformanceFindingItem, ...]


class SanitizedAIContext(TypedDict):
    """Exclusive redacted payload exposed to future LangGraph LLM-facing specialist nodes."""

    redacted_page_url: str
    explanation_mode: ExplanationMode
    summary: UnifiedAnalysisSummary
    issue_severity_counts: SeverityCounts
    javascript_items: tuple[SanitizedJavaScriptContextItem, ...]
    network_items: tuple[SanitizedNetworkContextItem, ...]
    performance_context: SanitizedPerformanceContext | None
    redaction_applied: bool
    redacted_fields_count: int
    redaction_categories: tuple[str, ...]
    truncation_metadata: ContextTruncationMetadata


class SpecialistExecutionError(TypedDict):
    """Structured non-fatal error metadata captured when a specialist skips or fails."""

    code: str
    message: str
    retryable: bool


class JavaScriptSpecialistResult(TypedDict):
    """Structured output produced by the JavaScript Error Analyst node."""

    status: SpecialistExecutionStatus
    summary: str
    confirmed_facts: tuple[str, ...]
    root_cause_hypotheses: tuple[str, ...]
    debugging_actions: tuple[str, ...]
    verification_steps: tuple[str, ...]
    related_issue_ids: tuple[str, ...]
    confidence: PerformanceFindingConfidence
    error: SpecialistExecutionError | None
    beginner_explanation: NotRequired[str | None]
    technical_explanation: NotRequired[str | None]
    counter_evidence_notes: NotRequired[tuple[str, ...]]
    supporting_evidence_items: NotRequired[tuple[dict[str, Any], ...]]
    recommended_action_items: NotRequired[tuple[dict[str, Any], ...]]
    verification_step_items: NotRequired[tuple[dict[str, Any], ...]]


class NetworkSpecialistResult(TypedDict):
    """Structured output produced by the Network Diagnosis Analyst node."""

    status: SpecialistExecutionStatus
    summary: str
    confirmed_facts: tuple[str, ...]
    likely_causes: tuple[str, ...]
    debugging_actions: tuple[str, ...]
    verification_steps: tuple[str, ...]
    related_issue_ids: tuple[str, ...]
    related_request_ids: tuple[str, ...]
    confidence: PerformanceFindingConfidence
    error: SpecialistExecutionError | None
    beginner_explanation: NotRequired[str | None]
    technical_explanation: NotRequired[str | None]
    counter_evidence_notes: NotRequired[tuple[str, ...]]
    supporting_evidence_items: NotRequired[tuple[dict[str, Any], ...]]
    recommended_action_items: NotRequired[tuple[dict[str, Any], ...]]
    verification_step_items: NotRequired[tuple[dict[str, Any], ...]]


class PerformanceSpecialistResult(TypedDict):
    """Structured output produced by the Performance Analysis Analyst node."""

    status: SpecialistExecutionStatus
    summary: str
    bottleneck_summary: tuple[str, ...]
    confirmed_facts: tuple[str, ...]
    root_cause_hypotheses: tuple[RootCauseHypothesis, ...]
    optimization_actions: tuple[str, ...]
    verification_steps: tuple[str, ...]
    related_finding_ids: tuple[str, ...]
    confidence: PerformanceFindingConfidence
    error: SpecialistExecutionError | None
    beginner_explanation: NotRequired[str | None]
    technical_explanation: NotRequired[str | None]
    counter_evidence_notes: NotRequired[tuple[str, ...]]
    supporting_evidence_items: NotRequired[tuple[dict[str, Any], ...]]
    recommended_action_items: NotRequired[tuple[dict[str, Any], ...]]
    verification_step_items: NotRequired[tuple[dict[str, Any], ...]]


class CrossDomainCorrelation(TypedDict):
    """Correlated diagnostic relationship identified across telemetry domains."""

    title: str
    domains: tuple[Literal["javascript", "network", "performance"], ...]
    explanation: str
    confirmed_evidence: tuple[str, ...]
    confidence: PerformanceFindingConfidence


class SupervisorSynthesisResult(TypedDict):
    """Correlated multi-domain synthesis produced by the Supervisor agent node."""

    status: SpecialistExecutionStatus
    executive_summary: str
    correlations: tuple[CrossDomainCorrelation, ...]
    root_cause_hypotheses: tuple[RootCauseHypothesis, ...]
    resolved_conflicts: tuple[str, ...]
    confidence: PerformanceFindingConfidence
    error: SpecialistExecutionError | None
    beginner_explanation: NotRequired[str | None]
    technical_explanation: NotRequired[str | None]
    counter_evidence_notes: NotRequired[tuple[str, ...]]


class PrioritizedRecommendation(TypedDict):
    """Actionable prioritized diagnostic step derived without mutating deterministic severities."""

    rank: int
    priority: IssueSeverity
    domain: Literal["javascript", "network", "performance", "cross-domain"]
    title: str
    action: str
    rationale: str
    verification_step: str | None
    related_issue_ids: tuple[str, ...]
    related_finding_ids: tuple[str, ...]
    source: Literal["deterministic-rules", "ai-specialist", "supervisor-synthesis"]
    how_to_verify: NotRequired[str | None]
    expected_observation: NotRequired[str | None]
    supporting_evidence_items: NotRequired[tuple[dict[str, Any], ...]]


class SpecialistStatusMap(TypedDict):
    """Execution lifecycle status for each planned LangGraph agent role."""

    javascript: SpecialistExecutionStatus
    network: SpecialistExecutionStatus
    performance: SpecialistExecutionStatus
    supervisor: SpecialistExecutionStatus


class SpecialistTimingMetadata(TypedDict, total=False):
    """Timing measurements captured for an individual specialist execution."""

    started_at_ms: int
    finished_at_ms: int
    duration_ms: int


class ExecutionMetadata(TypedDict):
    """Runtime execution metadata recorded across graph invocation."""

    started_at_ms: int | None
    completed_at_ms: int | None
    processing_duration_ms: int | None
    model_provider: str | None
    model_name: str | None
    specialist_timings: dict[SpecialistKey, SpecialistTimingMetadata]


def is_valid_specialist_status(value: object) -> bool:
    """Return True when value is a supported SpecialistExecutionStatus."""
    return isinstance(value, str) and value in VALID_SPECIALIST_STATUSES


def is_valid_ai_enrichment_status(value: object) -> bool:
    """Return True when value is a supported AIEnrichmentStatus."""
    return isinstance(value, str) and value in VALID_AI_ENRICHMENT_STATUSES


def _merge_specialist_statuses(
    left: SpecialistStatusMap | None,
    right: Mapping[str, SpecialistExecutionStatus] | None,
) -> SpecialistStatusMap:
    """LangGraph reducer merging partial per-specialist status updates deterministically."""
    merged: dict[str, SpecialistExecutionStatus] = {
        "javascript": "pending",
        "network": "pending",
        "performance": "pending",
        "supervisor": "pending",
    }
    if left is not None:
        for key in VALID_SPECIALIST_KEYS:
            value = left.get(key)
            if is_valid_specialist_status(value):
                merged[key] = value
    if right is not None:
        for key, value in right.items():
            if key not in VALID_SPECIALIST_KEYS:
                raise ValueError(f"Unsupported specialist key: {key!r}")
            if not is_valid_specialist_status(value):
                raise ValueError(f"Unsupported specialist status: {value!r}")
            merged[key] = value
    return {
        "javascript": merged["javascript"],
        "network": merged["network"],
        "performance": merged["performance"],
        "supervisor": merged["supervisor"],
    }


def _merge_ai_enrichment_status(
    left: AIEnrichmentStatus | None,
    right: AIEnrichmentStatus | None,
) -> AIEnrichmentStatus:
    """LangGraph reducer merging concurrent status updates safely across parallel branches."""
    if right is None:
        return left if left is not None else "pending"
    if not is_valid_ai_enrichment_status(right):
        raise ValueError(f"Unsupported ai_enrichment_status: {right!r}")
    if left is None or not is_valid_ai_enrichment_status(left):
        return right

    if right == "completed":
        return "completed"
    if right == "fallback":
        return "fallback"
    if right == "partial":
        return "fallback" if left == "fallback" else "partial"
    if right in ("not-configured", "skipped"):
        if left in ("partial", "fallback", "completed"):
            return left
        return right
    return right


def _merge_execution_metadata(
    left: ExecutionMetadata | None,
    right: ExecutionMetadata | None,
) -> ExecutionMetadata:
    """LangGraph reducer merging specialist_timings and bounds without losing parallel writes."""
    if left is None and right is None:
        return {
            "started_at_ms": None,
            "completed_at_ms": None,
            "processing_duration_ms": None,
            "model_provider": None,
            "model_name": None,
            "specialist_timings": {},
        }
    if left is None:
        base = dict(right or {})
        return {
            "started_at_ms": base.get("started_at_ms"),
            "completed_at_ms": base.get("completed_at_ms"),
            "processing_duration_ms": base.get("processing_duration_ms"),
            "model_provider": base.get("model_provider"),
            "model_name": base.get("model_name"),
            "specialist_timings": dict(base.get("specialist_timings", {})),
        }
    if right is None:
        return {
            "started_at_ms": left.get("started_at_ms"),
            "completed_at_ms": left.get("completed_at_ms"),
            "processing_duration_ms": left.get("processing_duration_ms"),
            "model_provider": left.get("model_provider"),
            "model_name": left.get("model_name"),
            "specialist_timings": dict(left.get("specialist_timings", {})),
        }

    starts = [v for v in (left.get("started_at_ms"), right.get("started_at_ms")) if v is not None]
    started_at_ms = min(starts) if starts else None

    right_dur = right.get("processing_duration_ms")
    left_dur = left.get("processing_duration_ms")
    if right_dur is not None and right_dur != left_dur:
        completed_at_ms = (
            right.get("completed_at_ms")
            if right.get("completed_at_ms") is not None
            else left.get("completed_at_ms")
        )
        processing_duration_ms: int | None = right_dur
    else:
        ends = [v for v in (left.get("completed_at_ms"), right.get("completed_at_ms")) if v is not None]
        completed_at_ms = max(ends) if ends else None

        if started_at_ms is not None and completed_at_ms is not None:
            completed_at_ms = max(started_at_ms, completed_at_ms)
            processing_duration_ms = completed_at_ms - started_at_ms
        else:
            durations = [v for v in (left_dur, right_dur) if v is not None]
            processing_duration_ms = max(durations) if durations else None

    merged_timings: dict[SpecialistKey, SpecialistTimingMetadata] = {
        **dict(left.get("specialist_timings", {})),
        **dict(right.get("specialist_timings", {})),
    }
    return {
        "started_at_ms": started_at_ms,
        "completed_at_ms": completed_at_ms,
        "processing_duration_ms": processing_duration_ms,
        "model_provider": right.get("model_provider") or left.get("model_provider"),
        "model_name": right.get("model_name") or left.get("model_name"),
        "specialist_timings": merged_timings,
    }


def _append_warnings(
    left: Sequence[str] | None,
    right: Sequence[str] | None,
) -> tuple[str, ...]:
    """LangGraph reducer appending unique non-empty diagnostic warnings in arrival order."""
    combined: list[str] = []
    seen: set[str] = set()
    for batch in (left or (), right or ()):
        for item in batch:
            normalized = item.strip()
            if normalized and normalized not in seen:
                seen.add(normalized)
                combined.append(normalized)
    return tuple(combined)


class DevLensAnalysisState(TypedDict):
    """Master typed LangGraph state for DevLens Stage 8+ diagnostic workflows."""

    # 1. Validated DevLens input context (unmodified schema models)
    input_context: ValidatedInputContext

    # 2. Existing deterministic analysis findings (read-only evidence)
    deterministic_findings: DeterministicFindingsContext

    # 3. Sanitized AI analysis context (exclusive boundary for LLM-facing nodes)
    sanitized_context: SanitizedAIContext

    # 4-7. Specialist & Supervisor results (None until that node executes)
    javascript_result: JavaScriptSpecialistResult | None
    network_result: NetworkSpecialistResult | None
    performance_result: PerformanceSpecialistResult | None
    supervisor_synthesis: SupervisorSynthesisResult | None

    # 8-9. Execution & overall enrichment status tracking
    specialist_statuses: Annotated[SpecialistStatusMap, _merge_specialist_statuses]
    ai_enrichment_status: Annotated[AIEnrichmentStatus, _merge_ai_enrichment_status]

    # 10. Final prioritized recommendations
    prioritized_recommendations: tuple[PrioritizedRecommendation, ...]

    # 11. Runtime execution metadata & non-fatal warnings
    execution_metadata: Annotated[ExecutionMetadata, _merge_execution_metadata]
    warnings: Annotated[tuple[str, ...], _append_warnings]


def extract_deterministic_findings(
    request: UnifiedAnalysisRequest,
    deterministic_response: UnifiedAnalysisResponse | None = None,
) -> DeterministicFindingsContext:
    """Build an immutable read-only snapshot of existing deterministic rules/findings."""
    response = (
        deterministic_response
        if deterministic_response is not None
        else _build_deterministic_baseline(request)
    )

    validated_issues = tuple(
        issue.model_copy(deep=True) for issue in response.validated_issues
    )
    recommendations = tuple(
        issue.debugging_recommendation.model_copy(deep=True)
        for issue in validated_issues
        if issue.debugging_recommendation is not None
    )
    performance_findings = tuple(
        finding.model_copy(deep=True) for finding in response.deterministic_findings
    )
    correlated = (
        request.performance.correlated_issues_summary.model_copy(deep=True)
        if request.performance is not None
        and request.performance.correlated_issues_summary is not None
        else None
    )

    return {
        "summary": response.summary.model_copy(deep=True),
        "issue_severity_counts": response.summary.issue_severity_counts.model_copy(
            deep=True
        ),
        "validated_issues": validated_issues,
        "deterministic_recommendations": recommendations,
        "performance_findings": performance_findings,
        "performance_assessment": response.summary.overall_performance_assessment,
        "correlated_issues_summary": correlated,
        "baseline_warnings": tuple(response.warnings),
    }


def _build_sanitized_js_items(
    issues: tuple[Issue, ...],
    raw_js_errors: Sequence[JavaScriptErrorRecord],
    *,
    limits: AIContextLimits,
    categories: set[str],
) -> tuple[tuple[SanitizedJavaScriptContextItem, ...], int, int, int, int]:
    """Build redacted, bounded JavaScript context items from issues and JS error records."""
    items: list[SanitizedJavaScriptContextItem] = []
    seen_ids: set[str] = set()
    redaction_count = 0
    text_truncated = 0
    stack_truncated = 0
    items_truncated = 0
    title_max = min(limits.max_text_length, 300)

    for issue in issues:
        if issue.source != "javascript":
            continue
        if len(items) >= limits.max_issue_count:
            items_truncated += 1
            continue

        seen_ids.add(issue.id)
        if issue.fingerprint:
            seen_ids.add(issue.fingerprint)

        meta = (
            issue.metadata
            if isinstance(issue.metadata, JavaScriptIssueMetadata)
            else None
        )
        title_out = sanitize_text_for_ai(issue.title, max_length=title_max)
        msg_out = sanitize_text_for_ai(issue.message, max_length=limits.max_text_length)
        redaction_count += int(title_out.was_redacted) + int(msg_out.was_redacted)
        text_truncated += int(title_out.was_truncated) + int(msg_out.was_truncated)
        categories.update(title_out.categories)
        categories.update(msg_out.categories)

        fp_val: str | None = None
        if issue.fingerprint:
            fp_out = sanitize_text_for_ai(issue.fingerprint, max_length=min(limits.max_text_length, 200))
            fp_val = fp_out.text
            redaction_count += int(fp_out.was_redacted)
            text_truncated += int(fp_out.was_truncated)
            categories.update(fp_out.categories)

        err_type: str | None = None
        if meta and meta.error_type:
            et_out = sanitize_text_for_ai(meta.error_type, max_length=min(limits.max_text_length, 120))
            err_type = et_out.text
            redaction_count += int(et_out.was_redacted)
            text_truncated += int(et_out.was_truncated)
            categories.update(et_out.categories)

        location: str | None = None
        if meta and meta.filename:
            file_out = sanitize_url_for_ai(
                meta.filename, max_length=min(limits.max_text_length, 300)
            )
            redaction_count += int(file_out.was_redacted)
            text_truncated += int(file_out.was_truncated)
            categories.update(file_out.categories)
            line_part = f":{meta.line_number}" if meta.line_number is not None else ""
            col_part = f":{meta.column_number}" if meta.column_number is not None else ""
            location = f"{file_out.text}{line_part}{col_part}"

        stack_excerpt: str | None = None
        if meta and meta.stack:
            stack_out = sanitize_stack_trace_for_ai(
                meta.stack, max_length=limits.max_stack_trace_length
            )
            stack_excerpt = stack_out.text or None
            redaction_count += int(stack_out.was_redacted)
            stack_truncated += int(stack_out.was_truncated)
            categories.update(stack_out.categories)

        rec_summary: str | None = None
        raw_rec = (
            issue.debugging_recommendation.summary
            if issue.debugging_recommendation is not None
            else issue.recommendation
        )
        if raw_rec:
            rec_out = sanitize_text_for_ai(
                raw_rec, max_length=min(limits.max_text_length, 300)
            )
            rec_summary = rec_out.text or None
            redaction_count += int(rec_out.was_redacted)
            text_truncated += int(rec_out.was_truncated)
            categories.update(rec_out.categories)

        js_source: JavaScriptErrorSource = (
            meta.error_source
            if meta is not None
            else (
                "unhandled-rejection"
                if issue.category == "unhandled-rejection"
                else "uncaught-error"
            )
        )
        items.append(
            {
                "issue_id": issue.id,
                "fingerprint": fp_val,
                "error_type": err_type,
                "source": js_source,
                "category": issue.category,
                "severity": issue.severity,
                "occurrence_count": issue.occurrence_count,
                "redacted_title": title_out.text,
                "redacted_message": msg_out.text,
                "redacted_location": location,
                "redacted_stack_excerpt": stack_excerpt,
                "deterministic_recommendation_summary": rec_summary,
            }
        )

    for record in raw_js_errors:
        if record.id in seen_ids or record.fingerprint in seen_ids:
            continue
        if len(items) >= limits.max_issue_count:
            items_truncated += 1
            continue
        seen_ids.add(record.id)
        seen_ids.add(record.fingerprint)

        msg_out = sanitize_text_for_ai(
            record.message, max_length=limits.max_text_length
        )
        redaction_count += int(msg_out.was_redacted)
        text_truncated += int(msg_out.was_truncated)
        categories.update(msg_out.categories)

        fp_out = sanitize_text_for_ai(
            record.fingerprint, max_length=min(limits.max_text_length, 200)
        )
        redaction_count += int(fp_out.was_redacted)
        text_truncated += int(fp_out.was_truncated)
        categories.update(fp_out.categories)

        err_type = None
        if record.error_type:
            et_out = sanitize_text_for_ai(
                record.error_type, max_length=min(limits.max_text_length, 120)
            )
            err_type = et_out.text
            redaction_count += int(et_out.was_redacted)
            text_truncated += int(et_out.was_truncated)
            categories.update(et_out.categories)

        location = None
        if record.filename:
            file_out = sanitize_url_for_ai(
                record.filename, max_length=min(limits.max_text_length, 300)
            )
            redaction_count += int(file_out.was_redacted)
            text_truncated += int(file_out.was_truncated)
            categories.update(file_out.categories)
            line_part = f":{record.line_number}" if record.line_number is not None else ""
            col_part = (
                f":{record.column_number}" if record.column_number is not None else ""
            )
            location = f"{file_out.text}{line_part}{col_part}"

        stack_excerpt = None
        if record.stack:
            stack_out = sanitize_stack_trace_for_ai(
                record.stack, max_length=limits.max_stack_trace_length
            )
            stack_excerpt = stack_out.text or None
            redaction_count += int(stack_out.was_redacted)
            stack_truncated += int(stack_out.was_truncated)
            categories.update(stack_out.categories)

        severity_lower = record.severity.lower()
        normalized_severity: IssueSeverity = (
            severity_lower
            if severity_lower in ("critical", "high", "medium", "low")
            else "medium"
        )  # type: ignore[assignment]
        category: IssueCategory = (
            "unhandled-rejection"
            if record.source == "unhandled-rejection"
            else "runtime-error"
        )
        items.append(
            {
                "issue_id": record.id,
                "fingerprint": fp_out.text,
                "error_type": err_type,
                "source": record.source,
                "category": category,
                "severity": normalized_severity,
                "occurrence_count": record.occurrence_count,
                "redacted_title": err_type or record.source,
                "redacted_message": msg_out.text,
                "redacted_location": location,
                "redacted_stack_excerpt": stack_excerpt,
                "deterministic_recommendation_summary": None,
            }
        )

    return tuple(items), redaction_count, text_truncated, stack_truncated, items_truncated


_SLOW_NETWORK_REQUEST_THRESHOLD_MS = 1000


def _build_sanitized_network_items(
    issues: tuple[Issue, ...],
    raw_requests: Sequence[NetworkRequest],
    *,
    limits: AIContextLimits,
    categories: set[str],
) -> tuple[tuple[SanitizedNetworkContextItem, ...], int, int, int]:
    """Build redacted, bounded Network items prioritizing failing issues/requests."""
    items: list[SanitizedNetworkContextItem] = []
    seen_req_ids: set[str] = set()
    redaction_count = 0
    text_truncated = 0
    items_truncated = 0

    for issue in issues:
        if issue.source != "network":
            continue
        if len(items) >= limits.max_issue_count:
            items_truncated += 1
            continue

        meta = (
            issue.metadata
            if isinstance(issue.metadata, NetworkIssueMetadata)
            else None
        )
        req_id = meta.request_id if meta is not None else issue.id
        seen_req_ids.add(req_id)

        raw_url = meta.url if meta is not None else issue.title
        url_out = sanitize_url_for_ai(raw_url, max_length=limits.max_text_length)
        redaction_count += int(url_out.was_redacted)
        text_truncated += int(url_out.was_truncated)
        categories.update(url_out.categories)

        safe_reason: str | None = None
        if meta and meta.error_reason:
            reason_out = sanitize_text_for_ai(
                meta.error_reason, max_length=min(limits.max_text_length, 120)
            )
            safe_reason = reason_out.text or None
            redaction_count += int(reason_out.was_redacted)
            text_truncated += int(reason_out.was_truncated)
            categories.update(reason_out.categories)

        safe_status_text: str | None = None
        if meta and meta.status_text:
            st_out = sanitize_text_for_ai(
                meta.status_text, max_length=min(limits.max_text_length, 120)
            )
            safe_status_text = st_out.text or None
            redaction_count += int(st_out.was_redacted)
            text_truncated += int(st_out.was_truncated)
            categories.update(st_out.categories)

        rec_summary: str | None = None
        raw_rec = (
            issue.debugging_recommendation.summary
            if issue.debugging_recommendation is not None
            else issue.recommendation
        )
        if raw_rec:
            rec_out = sanitize_text_for_ai(
                raw_rec, max_length=min(limits.max_text_length, 300)
            )
            rec_summary = rec_out.text or None
            redaction_count += int(rec_out.was_redacted)
            text_truncated += int(rec_out.was_truncated)
            categories.update(rec_out.categories)

        items.append(
            {
                "issue_id": issue.id,
                "request_id": req_id,
                "method": meta.method if meta is not None else "GET",
                "status_code": meta.status_code if meta is not None else None,
                "status_text": safe_status_text,
                "resource_type": meta.resource_type if meta is not None else "unknown",
                "duration_ms": meta.duration if meta is not None else None,
                "confirmed_failure": issue.category == "network-failure",
                "failure_subtype": meta.failure_subtype if meta is not None else None,
                "severity": issue.severity,
                "category": issue.category,
                "redacted_url": url_out.text,
                "redacted_error_reason": safe_reason,
                "deterministic_recommendation_summary": rec_summary,
            }
        )

    for req in raw_requests:
        if req.id in seen_req_ids:
            continue
        is_slow_request = req.duration >= _SLOW_NETWORK_REQUEST_THRESHOLD_MS
        if not (req.confirmed_failure or req.status_code >= 400 or is_slow_request):
            continue
        if len(items) >= limits.max_issue_count:
            items_truncated += 1
            continue
        seen_req_ids.add(req.id)

        url_out = sanitize_url_for_ai(req.url, max_length=limits.max_text_length)
        redaction_count += int(url_out.was_redacted)
        text_truncated += int(url_out.was_truncated)
        categories.update(url_out.categories)

        safe_reason = None
        if req.error_reason:
            reason_out = sanitize_text_for_ai(
                req.error_reason, max_length=min(limits.max_text_length, 120)
            )
            safe_reason = reason_out.text or None
            redaction_count += int(reason_out.was_redacted)
            text_truncated += int(reason_out.was_truncated)
            categories.update(reason_out.categories)

        safe_status_text = None
        if req.status_text:
            st_out = sanitize_text_for_ai(
                req.status_text, max_length=min(limits.max_text_length, 120)
            )
            safe_status_text = st_out.text or None
            redaction_count += int(st_out.was_redacted)
            text_truncated += int(st_out.was_truncated)
            categories.update(st_out.categories)

        net_category: IssueCategory | None
        if req.confirmed_failure and (not req.has_status_code or req.status_code == 0):
            net_category = "network-failure"
        elif req.status_code >= 500:
            net_category = "server-error"
        elif req.status_code >= 400:
            net_category = "client-error"
        else:
            net_category = None

        items.append(
            {
                "issue_id": None,
                "request_id": req.id,
                "method": req.method,
                "status_code": req.status_code if req.has_status_code else None,
                "status_text": safe_status_text,
                "resource_type": req.resource_type,
                "duration_ms": req.duration,
                "confirmed_failure": req.confirmed_failure,
                "failure_subtype": None,
                "severity": None,
                "category": net_category,
                "redacted_url": url_out.text,
                "redacted_error_reason": safe_reason,
                "deterministic_recommendation_summary": None,
            }
        )

    return tuple(items), redaction_count, text_truncated, items_truncated


def _build_sanitized_performance_context(
    performance: PerformanceAnalysisRequest | None,
    findings: tuple[PerformanceFinding, ...],
    *,
    limits: AIContextLimits,
    categories: set[str],
) -> tuple[SanitizedPerformanceContext | None, int, int, int, int]:
    """Build redacted, bounded Performance context keeping numeric/CWV measurements untouched."""
    if performance is None:
        return None, 0, 0, 0, 0

    redaction_count = 0
    text_truncated = 0
    evidence_truncated = 0
    resource_records_truncated = 0
    measurements = performance.measurements

    nav_limit = min(5, limits.max_resource_records)
    nav_highlights: list[str] = []
    for nav in measurements.navigations[:nav_limit]:
        url_out = sanitize_url_for_ai(
            nav.url, max_length=min(limits.max_text_length, 250)
        )
        redaction_count += int(url_out.was_redacted)
        text_truncated += int(url_out.was_truncated)
        categories.update(url_out.categories)
        nav_highlights.append(
            f"{url_out.text} (ttfbMs={nav.ttfb_ms}, dclMs={nav.dom_content_loaded_ms}, loadMs={nav.load_event_ms})"
        )
    if len(measurements.navigations) > nav_limit:
        resource_records_truncated += len(measurements.navigations) - nav_limit

    slow_limit = limits.max_resource_records
    slow_resources: list[str] = []
    for res in measurements.slowest_resources[:slow_limit]:
        url_out = sanitize_url_for_ai(
            res.url, max_length=min(limits.max_text_length, 250)
        )
        redaction_count += int(url_out.was_redacted)
        text_truncated += int(url_out.was_truncated)
        categories.update(url_out.categories)
        slow_resources.append(
            f"{res.category} {url_out.text}: durationMs={res.duration_ms}, transferBytes={res.transfer_size}"
        )
    if len(measurements.slowest_resources) > slow_limit:
        resource_records_truncated += len(measurements.slowest_resources) - slow_limit

    findings_limit = min(limits.max_evidence_items, 20)
    sanitized_findings: list[SanitizedPerformanceFindingItem] = []
    for finding in findings[:findings_limit]:
        metric_text_out = sanitize_text_for_ai(
            finding.metric_or_resource, max_length=min(limits.max_text_length, 300)
        )
        metric_url_out = sanitize_url_for_ai(
            metric_text_out.text, max_length=min(limits.max_text_length, 300)
        )
        title_out = sanitize_text_for_ai(
            finding.title, max_length=min(limits.max_text_length, 300)
        )
        expl_out = sanitize_text_for_ai(
            finding.simple_explanation, max_length=limits.max_text_length
        )
        obs_out = sanitize_text_for_ai(
            finding.observed_value, max_length=min(limits.max_text_length, 120)
        )
        redaction_count += (
            int(metric_text_out.was_redacted)
            + int(metric_url_out.was_redacted)
            + int(title_out.was_redacted)
            + int(expl_out.was_redacted)
            + int(obs_out.was_redacted)
        )
        text_truncated += (
            int(metric_text_out.was_truncated or metric_url_out.was_truncated)
            + int(title_out.was_truncated)
            + int(expl_out.was_truncated)
            + int(obs_out.was_truncated)
        )
        for out in (metric_text_out, metric_url_out, title_out, expl_out, obs_out):
            categories.update(out.categories)

        evidence_items: list[str] = []
        for ev in finding.supporting_evidence[: limits.max_evidence_items]:
            ev_out = sanitize_text_for_ai(
                ev, max_length=min(limits.max_text_length, 250)
            )
            redaction_count += int(ev_out.was_redacted)
            text_truncated += int(ev_out.was_truncated)
            categories.update(ev_out.categories)
            evidence_items.append(ev_out.text)
        if len(finding.supporting_evidence) > limits.max_evidence_items:
            evidence_truncated += (
                len(finding.supporting_evidence) - limits.max_evidence_items
            )

        sanitized_findings.append(
            {
                "finding_id": finding.id,
                "category": finding.category,
                "severity": finding.severity,
                "priority_group": finding.priority_group,
                "confidence": finding.confidence,
                "observed_value": obs_out.text,
                "redacted_metric_or_resource": metric_url_out.text,
                "redacted_title": title_out.text,
                "redacted_explanation": expl_out.text,
                "redacted_evidence": tuple(evidence_items),
            }
        )
    if len(findings) > findings_limit:
        evidence_truncated += len(findings) - findings_limit

    correlated = (
        performance.correlated_issues_summary.model_copy(deep=True)
        if performance.correlated_issues_summary is not None
        else None
    )

    return (
        {
            "overall_assessment": measurements.overall_assessment,
            "core_web_vitals": measurements.core_web_vitals.model_copy(deep=True),
            "long_task_summary": measurements.long_task_summary.model_copy(deep=True),
            "resource_summary": measurements.resource_summary.model_copy(deep=True),
            "correlated_issues_summary": correlated,
            "redacted_navigation_highlights": tuple(nav_highlights),
            "redacted_slowest_resource_summaries": tuple(slow_resources),
            "redacted_findings": tuple(sanitized_findings),
        },
        redaction_count,
        text_truncated,
        evidence_truncated,
        resource_records_truncated,
    )


def _cap_combined_issue_items(
    js_items: tuple[SanitizedJavaScriptContextItem, ...],
    net_items: tuple[SanitizedNetworkContextItem, ...],
    max_total_issues: int,
) -> tuple[
    tuple[SanitizedJavaScriptContextItem, ...],
    tuple[SanitizedNetworkContextItem, ...],
    int,
]:
    """Bound total JS + Network items without starving either domain when both exist."""
    total = len(js_items) + len(net_items)
    if total <= max_total_issues:
        return js_items, net_items, 0

    if not js_items:
        return (), net_items[:max_total_issues], total - max_total_issues
    if not net_items:
        return js_items[:max_total_issues], (), total - max_total_issues

    half = max(1, max_total_issues // 2)
    keep_js = min(len(js_items), half)
    keep_net = min(len(net_items), max_total_issues - keep_js)
    remaining = max_total_issues - (keep_js + keep_net)
    if remaining > 0 and keep_js < len(js_items):
        extra_js = min(remaining, len(js_items) - keep_js)
        keep_js += extra_js

    dropped = total - (keep_js + keep_net)
    return js_items[:keep_js], net_items[:keep_net], dropped


def _enforce_total_context_byte_budget(
    context: SanitizedAIContext,
    limits: AIContextLimits,
) -> SanitizedAIContext:
    """Shed lowest-priority sanitized lists if serialized context exceeds max_total_context_bytes."""
    size_bytes = measure_serialized_context_bytes(context)
    meta = dict(context["truncation_metadata"])
    if size_bytes <= limits.max_total_context_bytes:
        meta["serialized_size_bytes"] = size_bytes
        return {**context, "truncation_metadata": meta}  # type: ignore[typeddict-item]

    js_list = list(context["javascript_items"])
    net_list = list(context["network_items"])
    perf_ctx: SanitizedPerformanceContext | None = (
        dict(context["performance_context"])  # type: ignore[assignment]
        if context["performance_context"] is not None
        else None
    )
    truncated_for_size = False

    def _current_ctx() -> SanitizedAIContext:
        current_meta: ContextTruncationMetadata = {
            "was_truncated": bool(
                meta["text_fields_truncated"]
                or meta["stack_traces_truncated"]
                or meta["issues_truncated"]
                or meta["evidence_items_truncated"]
                or meta["resource_records_truncated"]
                or truncated_for_size
            ),
            "text_fields_truncated": int(meta["text_fields_truncated"]),
            "stack_traces_truncated": int(meta["stack_traces_truncated"]),
            "issues_truncated": int(meta["issues_truncated"]),
            "evidence_items_truncated": int(meta["evidence_items_truncated"]),
            "resource_records_truncated": int(meta["resource_records_truncated"]),
            "truncated_for_total_size": truncated_for_size,
            "serialized_size_bytes": 0,
            "max_total_context_bytes": limits.max_total_context_bytes,
        }
        return {
            **context,
            "javascript_items": tuple(js_list),
            "network_items": tuple(net_list),
            "performance_context": perf_ctx,
            "truncation_metadata": current_meta,
        }

    while measure_serialized_context_bytes(_current_ctx()) > limits.max_total_context_bytes:
        if perf_ctx is not None:
            slow = list(perf_ctx["redacted_slowest_resource_summaries"])
            if slow:
                slow.pop()
                perf_ctx["redacted_slowest_resource_summaries"] = tuple(slow)
                meta["resource_records_truncated"] += 1
                truncated_for_size = True
                continue
            navs = list(perf_ctx["redacted_navigation_highlights"])
            if navs:
                navs.pop()
                perf_ctx["redacted_navigation_highlights"] = tuple(navs)
                meta["resource_records_truncated"] += 1
                truncated_for_size = True
                continue
            findings = list(perf_ctx["redacted_findings"])
            if findings:
                findings.pop()
                perf_ctx["redacted_findings"] = tuple(findings)
                meta["evidence_items_truncated"] += 1
                truncated_for_size = True
                continue

        # Trim verbose stack excerpts before dropping issues.
        trimmed_stack = False
        for idx in range(len(js_list) - 1, -1, -1):
            if js_list[idx]["redacted_stack_excerpt"]:
                js_list[idx] = {**js_list[idx], "redacted_stack_excerpt": None}
                meta["stack_traces_truncated"] += 1
                truncated_for_size = True
                trimmed_stack = True
                break
        if trimmed_stack:
            continue

        if len(net_list) >= len(js_list) and net_list:
            net_list.pop()
            meta["issues_truncated"] += 1
            truncated_for_size = True
            continue
        if js_list:
            js_list.pop()
            meta["issues_truncated"] += 1
            truncated_for_size = True
            continue

        # Cannot shed fixed numeric summaries further safely.
        truncated_for_size = True
        break

    final_ctx = _current_ctx()
    final_size = measure_serialized_context_bytes(final_ctx)
    final_meta: ContextTruncationMetadata = {
        **final_ctx["truncation_metadata"],
        "serialized_size_bytes": final_size,
    }
    return {**final_ctx, "truncation_metadata": final_meta}


def build_sanitized_ai_context(
    request: UnifiedAnalysisRequest,
    deterministic: DeterministicFindingsContext,
    *,
    limits: AIContextLimits | None = None,
) -> SanitizedAIContext:
    """Construct the redacted, bounded AI-facing context strictly separated from raw telemetry."""
    effective_limits = limits if limits is not None else AIContextLimits()
    categories: set[str] = set()

    url_outcome = sanitize_url_for_ai(
        request.page_url, max_length=effective_limits.max_text_length
    )
    categories.update(url_outcome.categories)

    js_items, js_redactions, js_text_trunc, js_stack_trunc, js_overflow = (
        _build_sanitized_js_items(
            deterministic["validated_issues"],
            request.javascript_errors,
            limits=effective_limits,
            categories=categories,
        )
    )
    net_items, net_redactions, net_text_trunc, net_overflow = (
        _build_sanitized_network_items(
            deterministic["validated_issues"],
            request.network_requests,
            limits=effective_limits,
            categories=categories,
        )
    )
    js_items, net_items, combined_overflow = _cap_combined_issue_items(
        js_items, net_items, effective_limits.max_issue_count
    )

    perf_ctx, perf_redactions, perf_text_trunc, evidence_trunc, resource_trunc = (
        _build_sanitized_performance_context(
            request.performance,
            deterministic["performance_findings"],
            limits=effective_limits,
            categories=categories,
        )
    )

    total_redactions = (
        int(url_outcome.was_redacted)
        + js_redactions
        + net_redactions
        + perf_redactions
    )
    text_truncated = (
        int(url_outcome.was_truncated) + js_text_trunc + net_text_trunc + perf_text_trunc
    )
    issues_truncated = js_overflow + net_overflow + combined_overflow
    was_truncated = bool(
        text_truncated
        or js_stack_trunc
        or issues_truncated
        or evidence_trunc
        or resource_trunc
    )

    base_context: SanitizedAIContext = {
        "redacted_page_url": url_outcome.text,
        "explanation_mode": request.explanation_mode,
        "summary": deterministic["summary"].model_copy(deep=True),
        "issue_severity_counts": deterministic["issue_severity_counts"].model_copy(
            deep=True
        ),
        "javascript_items": js_items,
        "network_items": net_items,
        "performance_context": perf_ctx,
        "redaction_applied": True,
        "redacted_fields_count": total_redactions,
        "redaction_categories": tuple(sorted(categories)),
        "truncation_metadata": {
            "was_truncated": was_truncated,
            "text_fields_truncated": text_truncated,
            "stack_traces_truncated": js_stack_trunc,
            "issues_truncated": issues_truncated,
            "evidence_items_truncated": evidence_trunc,
            "resource_records_truncated": resource_trunc,
            "truncated_for_total_size": False,
            "serialized_size_bytes": 0,
            "max_total_context_bytes": effective_limits.max_total_context_bytes,
        },
    }
    return _enforce_total_context_byte_budget(base_context, effective_limits)


def create_initial_analysis_state(
    request: UnifiedAnalysisRequest,
    *,
    request_id: str | None = None,
    deterministic_response: UnifiedAnalysisResponse | None = None,
    started_at_ms: int | None = None,
    context_limits: AIContextLimits | None = None,
) -> DevLensAnalysisState:
    """Create a fully initialized, typed DevLensAnalysisState from a validated request."""
    if not isinstance(request, UnifiedAnalysisRequest):
        raise TypeError("request must be a validated UnifiedAnalysisRequest instance.")

    effective_response = (
        deterministic_response
        if deterministic_response is not None
        else _build_deterministic_baseline(request)
    )
    effective_request_id = request_id or effective_response.request_id or generate_request_id("ai")
    deterministic = extract_deterministic_findings(
        request, deterministic_response=effective_response
    )
    sanitized = build_sanitized_ai_context(
        request, deterministic, limits=context_limits
    )

    request_snapshot = request.model_copy(deep=True)
    clean_page_url = sanitize_url(request.page_url) or request.page_url

    return {
        "input_context": {
            "request_id": effective_request_id,
            "captured_at": request.captured_at,
            "page_url": clean_page_url,
            "explanation_mode": request.explanation_mode,
            "request": request_snapshot,
        },
        "deterministic_findings": deterministic,
        "sanitized_context": sanitized,
        "javascript_result": None,
        "network_result": None,
        "performance_result": None,
        "supervisor_synthesis": None,
        "specialist_statuses": {
            "javascript": "pending",
            "network": "pending",
            "performance": "pending",
            "supervisor": "pending",
        },
        "ai_enrichment_status": "not-configured",
        "prioritized_recommendations": (),
        "execution_metadata": {
            "started_at_ms": started_at_ms if started_at_ms is not None else now_epoch_ms(),
            "completed_at_ms": None,
            "processing_duration_ms": None,
            "model_provider": None,
            "model_name": None,
            "specialist_timings": {},
        },
        "warnings": deterministic["baseline_warnings"],
    }


__all__ = [
    "AIEnrichmentStatus",
    "CrossDomainCorrelation",
    "DeterministicFindingsContext",
    "DevLensAnalysisState",
    "ExecutionMetadata",
    "JavaScriptSpecialistResult",
    "NetworkSpecialistResult",
    "PerformanceSpecialistResult",
    "PrioritizedRecommendation",
    "SanitizedAIContext",
    "SanitizedJavaScriptContextItem",
    "SanitizedNetworkContextItem",
    "SanitizedPerformanceContext",
    "SanitizedPerformanceFindingItem",
    "SpecialistExecutionError",
    "SpecialistExecutionStatus",
    "SpecialistKey",
    "SpecialistStatusMap",
    "SpecialistTimingMetadata",
    "SupervisorSynthesisResult",
    "VALID_AI_ENRICHMENT_STATUSES",
    "VALID_SPECIALIST_KEYS",
    "VALID_SPECIALIST_STATUSES",
    "ValidatedInputContext",
    "build_sanitized_ai_context",
    "create_initial_analysis_state",
    "extract_deterministic_findings",
    "is_valid_ai_enrichment_status",
    "is_valid_specialist_status",
]
