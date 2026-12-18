"""Performance Monitor schemas aligned with docs/backend-integration-contract.md."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from app.schemas.issues import CamelCaseModel, IssueSeverity, validate_sanitized_url

PerformanceMetricRating = Literal[
    "good",
    "needs-improvement",
    "poor",
    "unavailable",
]
PerformanceFindingConfidence = Literal["high", "medium", "low"]
PerformancePriorityGroup = Literal["critical-high", "improvement"]
OverallPerformanceAssessment = Literal[
    "healthy",
    "needs-attention",
    "degraded",
    "insufficient-data",
]
PerformanceFindingCategory = Literal[
    "core-web-vitals",
    "long-tasks",
    "resource-timing",
    "navigation",
]
NormalizedResourceCategory = Literal[
    "script",
    "stylesheet",
    "image",
    "font",
    "fetch-xhr",
    "document",
    "other",
]
PerformanceTimeRange = Literal[
    "session",
    "last-1m",
    "last-5m",
    "latest-navigation",
]
ExplanationMode = Literal["beginner", "developer"]


class PerformanceApiSupportFlags(CamelCaseModel):
    """Browser Performance API availability flags."""

    lcp: bool = False
    inp: bool = False
    cls: bool = False
    longtask: bool = False
    resource: bool = False
    navigation: bool = False
    paint: bool = False


class PerformanceMetricObservation(CamelCaseModel):
    """Scalar Core Web Vitals measurement where value=None means unavailable (never 0)."""

    value: float | None = Field(default=None, ge=0)
    rating: PerformanceMetricRating
    supported: bool
    is_finalized: bool
    sample_count: int = Field(..., ge=0)
    timestamp: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _validate_value_rating_consistency(self) -> PerformanceMetricObservation:
        if self.value is None and self.rating != "unavailable":
            raise ValueError(
                "Metric rating must be 'unavailable' when observed value is null."
            )
        if self.value is not None and self.rating == "unavailable":
            raise ValueError(
                "Metric rating cannot be 'unavailable' when a numeric value is present."
            )
        return self


class CoreWebVitalsBundle(CamelCaseModel):
    """Grouped Core Web Vitals observations."""

    lcp: PerformanceMetricObservation
    inp: PerformanceMetricObservation
    cls: PerformanceMetricObservation


class LongTaskSummary(CamelCaseModel):
    """Aggregate summary of main-thread tasks > 50 ms."""

    count: int = Field(..., ge=0)
    total_blocking_time_ms: int = Field(..., ge=0)
    max_duration_ms: int | None = Field(default=None, ge=0)
    is_repeated: bool
    rating: PerformanceMetricRating

    @model_validator(mode="after")
    def _validate_long_task_summary(self) -> LongTaskSummary:
        if self.count == 0 and self.max_duration_ms is not None:
            raise ValueError("maxDurationMs must be null when long-task count is 0.")
        if self.max_duration_ms is not None and self.max_duration_ms <= 50:
            raise ValueError("maxDurationMs must exceed 50 ms for recorded long tasks.")
        return self


class PerformanceNavigationTimingSample(CamelCaseModel):
    """Sanitized document navigation timing milestones."""

    id: str = Field(..., min_length=1, max_length=120)
    session_id: str = Field(..., min_length=1, max_length=120)
    url: str = Field(..., min_length=1, max_length=500)
    timestamp: int = Field(..., ge=0)
    ttfb_ms: int | None = Field(default=None, ge=0)
    dom_interactive_ms: int | None = Field(default=None, ge=0)
    dom_content_loaded_ms: int | None = Field(default=None, ge=0)
    load_event_ms: int | None = Field(default=None, ge=0)
    fcp_ms: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _validate_url(self) -> PerformanceNavigationTimingSample:
        validate_sanitized_url(self.url)
        return self


class PerformanceResourceRecord(CamelCaseModel):
    """Sanitized Resource Timing record (query/hash/credentials stripped)."""

    id: str = Field(..., min_length=1, max_length=120)
    navigation_id: str = Field(..., min_length=1, max_length=120)
    url: str = Field(..., min_length=1, max_length=500)
    category: NormalizedResourceCategory
    raw_initiator_type: str = Field(..., min_length=1, max_length=64)
    start_time_ms: int = Field(..., ge=0)
    duration_ms: int = Field(..., ge=0)
    transfer_size: int = Field(..., ge=0)
    has_detailed_timing: bool
    timestamp: int = Field(..., ge=0)

    @model_validator(mode="after")
    def _validate_url(self) -> PerformanceResourceRecord:
        validate_sanitized_url(self.url)
        return self


class PerformanceLongTaskRecord(CamelCaseModel):
    """Sanitized main-thread long task (> 50 ms)."""

    id: str = Field(..., min_length=1, max_length=120)
    navigation_id: str = Field(..., min_length=1, max_length=120)
    start_time_ms: int = Field(..., ge=0)
    duration_ms: int = Field(..., ge=51)
    blocking_time_ms: int = Field(..., ge=1)
    container_type: str | None = Field(default=None, max_length=40)
    timestamp: int = Field(..., ge=0)

    @model_validator(mode="after")
    def _validate_blocking_time(self) -> PerformanceLongTaskRecord:
        if self.blocking_time_ms > self.duration_ms - 50:
            raise ValueError(
                "blockingTimeMs cannot exceed durationMs - 50 ms for a Long Task."
            )
        return self


class ResourceCategorySummary(CamelCaseModel):
    """Per-category aggregate resource statistics."""

    category: NormalizedResourceCategory
    label: str = Field(..., min_length=1, max_length=64)
    count: int = Field(..., ge=0)
    percentage: int = Field(..., ge=0, le=100)
    avg_duration_ms: int | None = Field(default=None, ge=0)
    max_duration_ms: int | None = Field(default=None, ge=0)
    total_transfer_bytes: int = Field(..., ge=0)

    @model_validator(mode="after")
    def _validate_durations(self) -> ResourceCategorySummary:
        if (
            self.avg_duration_ms is not None
            and self.max_duration_ms is not None
            and self.max_duration_ms < self.avg_duration_ms
        ):
            raise ValueError("maxDurationMs must be >= avgDurationMs.")
        return self


class PerformanceResourceSummary(CamelCaseModel):
    """Overall observed resource summary."""

    total_resources_observed: int = Field(..., ge=0)
    avg_resource_duration_ms: int | None = Field(default=None, ge=0)
    detailed_timing_resource_count: int = Field(..., ge=0)
    by_category: list[ResourceCategorySummary] = Field(default_factory=list, max_length=10)

    @model_validator(mode="after")
    def _validate_counts(self) -> PerformanceResourceSummary:
        if self.detailed_timing_resource_count > self.total_resources_observed:
            raise ValueError(
                "detailedTimingResourceCount cannot exceed totalResourcesObserved."
            )
        return self


class PerformanceFinding(CamelCaseModel):
    """Deterministic diagnostic finding emitted by performance-analysis-engine.ts."""

    id: str = Field(..., min_length=1, max_length=250)
    category: PerformanceFindingCategory
    severity: IssueSeverity
    priority_group: PerformancePriorityGroup
    metric_or_resource: str = Field(..., min_length=1, max_length=500)
    observed_value: str = Field(..., min_length=1, max_length=120)
    title: str = Field(..., min_length=1, max_length=300)
    simple_explanation: str = Field(..., min_length=1, max_length=1000)
    why_it_matters: str = Field(..., min_length=1, max_length=1000)
    possible_causes: list[str] = Field(default_factory=list, max_length=15)
    suggested_next_steps: list[str] = Field(default_factory=list, max_length=15)
    verification_steps: list[str] = Field(default_factory=list, max_length=15)
    supporting_evidence: list[str] = Field(default_factory=list, max_length=20)
    confidence: PerformanceFindingConfidence


class PerformancePageContext(CamelCaseModel):
    """Sanitized page and session context accompanying performance telemetry."""

    page_url: str = Field(..., min_length=1, max_length=500)
    navigation_id: str | None = Field(default=None, max_length=120)
    time_range: PerformanceTimeRange = "session"
    measurement_scope: Literal["single-browser-lab-session"] = (
        "single-browser-lab-session"
    )
    explanation_mode: ExplanationMode = "developer"
    supported_apis: PerformanceApiSupportFlags

    @model_validator(mode="after")
    def _validate_url(self) -> PerformancePageContext:
        validate_sanitized_url(self.page_url)
        return self


class PerformanceMeasurements(CamelCaseModel):
    """Sanitized telemetry bundle matching PerformanceAnalyticsReport."""

    overall_assessment: OverallPerformanceAssessment
    core_web_vitals: CoreWebVitalsBundle
    long_task_summary: LongTaskSummary
    navigations: list[PerformanceNavigationTimingSample] = Field(
        default_factory=list, max_length=25
    )
    slowest_resources: list[PerformanceResourceRecord] = Field(
        default_factory=list, max_length=20
    )
    long_tasks: list[PerformanceLongTaskRecord] = Field(
        default_factory=list, max_length=50
    )
    resource_summary: PerformanceResourceSummary


class CorrelatedIssuesSummary(CamelCaseModel):
    """Optional anonymized counts of concurrent JS and Network issues."""

    js_error_count: int = Field(default=0, ge=0)
    http_4xx_count: int = Field(default=0, ge=0)
    http_5xx_count: int = Field(default=0, ge=0)
    network_failure_count: int = Field(default=0, ge=0)


class PerformanceAnalysisRequest(CamelCaseModel):
    """Contract request payload defined in Stage 6.7 for future /api/v1/performance/analyze."""

    contract_version: Literal["1.0.0"] = "1.0.0"
    captured_at: int = Field(..., ge=0)
    page_context: PerformancePageContext
    measurements: PerformanceMeasurements
    deterministic_findings: list[PerformanceFinding] = Field(
        default_factory=list, max_length=30
    )
    correlated_issues_summary: CorrelatedIssuesSummary | None = None


HypothesisEvidenceSource = Literal[
    "javascript-analyst",
    "network-analyst",
    "performance-analyst",
    "deterministic-engine",
    "source-not-specified",
]
ConfidenceLabel = Literal[
    "high",
    "medium",
    "low",
    "insufficient-evidence",
]


class HypothesisEvidenceItem(CamelCaseModel):
    """Structured evidence citation linking a specialist or deterministic finding to a hypothesis."""

    source: HypothesisEvidenceSource
    source_type: str = Field(..., min_length=1, max_length=60)
    domain: str = Field(..., min_length=1, max_length=40)
    observed_finding: str = Field(..., min_length=1, max_length=500)
    associated_issue_id: str | None = Field(default=None, max_length=160)
    relationship: str = Field(..., min_length=1, max_length=300)


class RootCauseHypothesis(CamelCaseModel):
    """Structured hypothesis item planned for Stage 7.2+ backend responses."""

    related_finding_ids: list[str] = Field(default_factory=list, max_length=15)
    severity: IssueSeverity
    confidence: PerformanceFindingConfidence
    confidence_label: ConfidenceLabel | None = None
    title: str = Field(..., min_length=1, max_length=300)
    domains: list[str] = Field(default_factory=list, max_length=6)
    confirmed_facts: list[str] = Field(default_factory=list, max_length=20)
    possible_causes: list[str] = Field(default_factory=list, max_length=15)
    uncertainty_notes: list[str] = Field(default_factory=list, max_length=10)
    limitations: list[str] = Field(default_factory=list, max_length=10)
    counter_evidence_notes: list[str] = Field(default_factory=list, max_length=10)
    supporting_evidence_items: list[HypothesisEvidenceItem] = Field(
        default_factory=list, max_length=25
    )
    recommended_actions: list[str] = Field(default_factory=list, max_length=15)
    verification_steps: list[str] = Field(default_factory=list, max_length=15)


class AIRecommendationItem(CamelCaseModel):
    """Structured debugging or optimization recommendation surfaced by AI synthesis."""

    id: str = Field(..., min_length=1, max_length=120)
    title: str = Field(..., min_length=1, max_length=250)
    explanation: str | None = Field(default=None, max_length=1000)
    priority: IssueSeverity | None = None
    related_domain: str | None = Field(default=None, max_length=40)
    related_issue_ids: list[str] = Field(default_factory=list, max_length=15)
    supporting_evidence_refs: list[HypothesisEvidenceItem] = Field(
        default_factory=list, max_length=15
    )
    debugging_action: str = Field(..., min_length=1, max_length=1000)
    verification_step: str | None = Field(default=None, max_length=500)
    related_hypothesis_title: str | None = Field(default=None, max_length=300)
    source: str | None = Field(default=None, max_length=60)


class AIVerificationStepItem(CamelCaseModel):
    """Actionable verification checklist item paired with AI hypotheses or recommendations."""

    id: str = Field(..., min_length=1, max_length=120)
    what_to_check: str = Field(..., min_length=1, max_length=500)
    how_to_check: str | None = Field(default=None, max_length=1000)
    expected_observation: str | None = Field(default=None, max_length=500)
    related_hypothesis_title: str | None = Field(default=None, max_length=300)
    related_recommendation_title: str | None = Field(default=None, max_length=250)
    source: str | None = Field(default=None, max_length=60)


class PerformanceAnalysisResponse(CamelCaseModel):
    """Contract response payload defined in Stage 6.7 for future /api/v1/performance/analyze."""

    contract_version: Literal["1.0.0"] = "1.0.0"
    request_id: str = Field(..., min_length=1, max_length=120)
    generated_at: int = Field(..., ge=0)
    source: Literal["deterministic-fallback", "flowise-agentflow-v2"]
    overall_assessment: OverallPerformanceAssessment
    executive_summary: str = Field(..., min_length=1, max_length=1500)
    root_cause_hypotheses: list[RootCauseHypothesis] = Field(
        default_factory=list, max_length=15
    )
    warnings: list[str] = Field(default_factory=list, max_length=15)
