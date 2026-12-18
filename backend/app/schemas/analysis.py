"""Event ingestion and unified analysis schemas preserving DevLens TypeScript field names."""

from __future__ import annotations

from typing import Literal

from pydantic import ConfigDict, Field, StrictBool, model_validator

from app.schemas.issues import (
    CamelCaseModel,
    Issue,
    JavaScriptErrorRecord,
    NetworkRequest,
    validate_sanitized_url,
)
from app.schemas.performance import (
    AIRecommendationItem,
    AIVerificationStepItem,
    ExplanationMode,
    OverallPerformanceAssessment,
    PerformanceAnalysisRequest,
    PerformanceFinding,
    RootCauseHypothesis,
)

AIEnrichmentContainerStatus = Literal[
    "disabled",
    "pending",
    "successful",
    "unavailable",
    "failed",
]
UnifiedAnalysisAIStatus = Literal[
    "not-configured",
    "disabled",
    "pending",
    "successful",
    "unavailable",
    "failed",
]
AIFailureReason = Literal[
    "disabled",
    "provider-not-configured",
    "provider-unavailable",
    "provider-timeout",
    "provider-rate-limited",
    "provider-error",
    "langgraph-unavailable",
    "graph-execution-failed",
    "graph-timeout",
    "invalid-graph-output",
    "validation-error",
]


class JavaScriptEventsRequest(CamelCaseModel):
    """Batch request payload for POST /api/v1/events/javascript."""

    contract_version: Literal["1.0.0"] = "1.0.0"
    captured_at: int = Field(..., ge=0)
    page_url: str = Field(..., min_length=1, max_length=500)
    events: list[JavaScriptErrorRecord] = Field(..., min_length=1, max_length=100)

    @model_validator(mode="after")
    def _validate_url(self) -> JavaScriptEventsRequest:
        validate_sanitized_url(self.page_url)
        return self


class NetworkEventsRequest(CamelCaseModel):
    """Batch request payload for POST /api/v1/events/network."""

    contract_version: Literal["1.0.0"] = "1.0.0"
    captured_at: int = Field(..., ge=0)
    page_url: str = Field(..., min_length=1, max_length=500)
    requests: list[NetworkRequest] = Field(..., min_length=1, max_length=200)

    @model_validator(mode="after")
    def _validate_url(self) -> NetworkEventsRequest:
        validate_sanitized_url(self.page_url)
        return self


class SeverityCounts(CamelCaseModel):
    """Counts grouped by normalized DevLens severity levels."""

    critical: int = Field(default=0, ge=0)
    high: int = Field(default=0, ge=0)
    medium: int = Field(default=0, ge=0)
    low: int = Field(default=0, ge=0)


class JavaScriptEventSummary(CamelCaseModel):
    """Factual counts derived from validated JavaScriptErrorRecord events."""

    unique_fingerprints: int = Field(..., ge=0)
    total_occurrences: int = Field(..., ge=0)
    uncaught_error_count: int = Field(..., ge=0)
    unhandled_rejection_count: int = Field(..., ge=0)
    severity_counts: SeverityCounts


class JavaScriptEventResponse(CamelCaseModel):
    """Structured response for POST /api/v1/events/javascript."""

    status: Literal["accepted"] = "accepted"
    event_type: Literal["javascript"] = "javascript"
    request_id: str = Field(..., min_length=1, max_length=120)
    received_at: int = Field(..., ge=0)
    page_url: str = Field(..., min_length=1, max_length=500)
    accepted_count: int = Field(..., ge=1)
    summary: JavaScriptEventSummary


class NetworkEventSummary(CamelCaseModel):
    """Factual counts derived from validated NetworkRequest events."""

    failed_count: int = Field(..., ge=0)
    client_error_count: int = Field(..., ge=0)
    server_error_count: int = Field(..., ge=0)
    network_failure_count: int = Field(..., ge=0)
    avg_duration_ms: int = Field(..., ge=0)


class NetworkEventResponse(CamelCaseModel):
    """Structured response for POST /api/v1/events/network."""

    status: Literal["accepted"] = "accepted"
    event_type: Literal["network"] = "network"
    request_id: str = Field(..., min_length=1, max_length=120)
    received_at: int = Field(..., ge=0)
    page_url: str = Field(..., min_length=1, max_length=500)
    accepted_count: int = Field(..., ge=1)
    summary: NetworkEventSummary


class PerformanceEventSummary(CamelCaseModel):
    """Factual verification summary derived from validated PerformanceAnalysisRequest."""

    overall_assessment: OverallPerformanceAssessment
    navigations_count: int = Field(..., ge=0)
    resources_observed: int = Field(..., ge=0)
    long_tasks_count: int = Field(..., ge=0)
    findings_count: int = Field(..., ge=0)
    unavailable_metrics: list[Literal["lcp", "inp", "cls"]] = Field(
        default_factory=list, max_length=3
    )


class PerformanceEventResponse(CamelCaseModel):
    """Structured response for POST /api/v1/events/performance."""

    status: Literal["accepted"] = "accepted"
    event_type: Literal["performance"] = "performance"
    request_id: str = Field(..., min_length=1, max_length=120)
    received_at: int = Field(..., ge=0)
    page_url: str = Field(..., min_length=1, max_length=500)
    summary: PerformanceEventSummary


class UnifiedAnalysisRequest(CamelCaseModel):
    """Combined DevLens telemetry payload for POST /api/v1/analyze."""

    model_config = ConfigDict(
        json_schema_extra={
            "example": {
                "contractVersion": "1.0.0",
                "capturedAt": 1700000015000,
                "pageUrl": "https://app.example.com/checkout",
                "explanationMode": "developer",
                "issues": [
                    {
                        "id": "issue-js-1",
                        "fingerprint": "js:TypeError:app.js:42",
                        "source": "javascript",
                        "category": "runtime-error",
                        "title": "TypeError in app.js",
                        "message": "Cannot read properties of null (reading 'total')",
                        "severity": "high",
                        "timestamp": 1700000001000,
                        "firstSeen": 1700000001000,
                        "lastSeen": 1700000005000,
                        "status": "open",
                        "occurrenceCount": 3,
                        "metadata": {
                            "kind": "javascript",
                            "errorType": "TypeError",
                            "errorSource": "uncaught-error",
                            "filename": "https://app.example.com/app.js",
                            "lineNumber": 42,
                            "columnNumber": 11,
                            "stack": "TypeError: Cannot read properties of null (reading 'total')\n    at checkout (https://app.example.com/app.js:42:11)",
                            "firstSeenAt": 1700000001000,
                            "lastSeenAt": 1700000005000,
                        },
                    },
                    {
                        "id": "issue-net-500",
                        "fingerprint": "net:POST:https://api.example.com/orders:500",
                        "source": "network",
                        "category": "server-error",
                        "title": "HTTP 500 Internal Server Error",
                        "message": "POST https://api.example.com/orders returned HTTP 500",
                        "severity": "high",
                        "timestamp": 1700000003000,
                        "firstSeen": 1700000003000,
                        "lastSeen": 1700000004000,
                        "status": "open",
                        "occurrenceCount": 2,
                        "metadata": {
                            "kind": "network",
                            "requestId": "net-3",
                            "url": "https://api.example.com/orders",
                            "method": "POST",
                            "statusCode": 500,
                            "statusText": "Internal Server Error",
                            "resourceType": "fetch",
                            "duration": 180,
                        },
                    },
                ],
                "javascriptErrors": [
                    {
                        "id": "err-1",
                        "fingerprint": "js:TypeError:app.js:42",
                        "message": "Cannot read properties of null (reading 'total')",
                        "errorType": "TypeError",
                        "source": "uncaught-error",
                        "filename": "https://app.example.com/app.js",
                        "lineNumber": 42,
                        "columnNumber": 11,
                        "timestamp": 1700000001000,
                        "lastSeenAt": 1700000005000,
                        "occurrenceCount": 3,
                        "severity": "High",
                        "status": "Pending",
                    }
                ],
                "networkRequests": [
                    {
                        "id": "net-3",
                        "url": "https://api.example.com/orders",
                        "method": "POST",
                        "statusCode": 500,
                        "statusText": "Internal Server Error",
                        "resourceType": "fetch",
                        "duration": 180,
                        "timestamp": 1700000003000,
                        "success": False,
                        "hasStatusCode": True,
                        "confirmedFailure": False,
                    }
                ],
                "performance": {
                    "contractVersion": "1.0.0",
                    "capturedAt": 1700000012000,
                    "pageContext": {
                        "pageUrl": "https://app.example.com/checkout",
                        "navigationId": "nav-1",
                        "timeRange": "session",
                        "measurementScope": "single-browser-lab-session",
                        "explanationMode": "developer",
                        "supportedApis": {
                            "lcp": True,
                            "inp": True,
                            "cls": True,
                            "longtask": True,
                            "resource": True,
                            "navigation": True,
                            "paint": True,
                        },
                    },
                    "measurements": {
                        "overallAssessment": "degraded",
                        "coreWebVitals": {
                            "lcp": {
                                "value": 4160,
                                "rating": "poor",
                                "supported": True,
                                "isFinalized": True,
                                "sampleCount": 2,
                                "timestamp": 1700000004160,
                            },
                            "inp": {
                                "value": None,
                                "rating": "unavailable",
                                "supported": True,
                                "isFinalized": False,
                                "sampleCount": 0,
                            },
                            "cls": {
                                "value": 0.04,
                                "rating": "good",
                                "supported": True,
                                "isFinalized": False,
                                "sampleCount": 1,
                                "timestamp": 1700000000900,
                            },
                        },
                        "longTaskSummary": {
                            "count": 1,
                            "totalBlockingTimeMs": 70,
                            "maxDurationMs": 120,
                            "isRepeated": False,
                            "rating": "needs-improvement",
                        },
                        "navigations": [
                            {
                                "id": "nav-1",
                                "sessionId": "1700000000000-a1b2c3",
                                "url": "https://app.example.com/checkout",
                                "timestamp": 1700000000000,
                                "ttfbMs": 120,
                                "domInteractiveMs": 1520,
                                "domContentLoadedMs": 1560,
                                "loadEventMs": 4320,
                                "fcpMs": 1410,
                            }
                        ],
                        "slowestResources": [
                            {
                                "id": "res-1",
                                "navigationId": "nav-1",
                                "url": "https://cdn.example.com/hero.svg",
                                "category": "image",
                                "rawInitiatorType": "img",
                                "startTimeMs": 1420,
                                "durationMs": 2720,
                                "transferSize": 980,
                                "hasDetailedTiming": True,
                                "timestamp": 1700000001420,
                            }
                        ],
                        "longTasks": [
                            {
                                "id": "lt-1",
                                "navigationId": "nav-1",
                                "startTimeMs": 620,
                                "durationMs": 120,
                                "blockingTimeMs": 70,
                                "containerType": "window",
                                "timestamp": 1700000000620,
                            }
                        ],
                        "resourceSummary": {
                            "totalResourcesObserved": 6,
                            "avgResourceDurationMs": 412,
                            "detailedTimingResourceCount": 6,
                            "byCategory": [
                                {
                                    "category": "image",
                                    "label": "Images",
                                    "count": 1,
                                    "percentage": 17,
                                    "avgDurationMs": 2720,
                                    "maxDurationMs": 2720,
                                    "totalTransferBytes": 980,
                                }
                            ],
                        },
                    },
                    "deterministicFindings": [
                        {
                            "id": "cwv:lcp",
                            "category": "core-web-vitals",
                            "severity": "high",
                            "priorityGroup": "critical-high",
                            "metricOrResource": "LCP",
                            "observedValue": "4.16 s",
                            "title": "Largest Contentful Paint is 4.16 s (Poor)",
                            "simpleExplanation": "Measured LCP reached 4.16 s.",
                            "whyItMatters": "Visitors wait longer before seeing main content.",
                            "possibleCauses": ["Slow hero image load."],
                            "suggestedNextSteps": ["Inspect slowest resources."],
                            "verificationSteps": ["Reload with cache disabled."],
                            "supportingEvidence": ["Observed LCP: 4.16 s (4160 ms)"],
                            "confidence": "high",
                        }
                    ],
                },
            }
        }
    )

    contract_version: Literal["1.0.0"] = "1.0.0"
    captured_at: int = Field(..., ge=0)
    page_url: str = Field(..., min_length=1, max_length=500)
    explanation_mode: ExplanationMode = "developer"
    include_ai: StrictBool = False
    issues: list[Issue] = Field(default_factory=list, max_length=100)
    javascript_errors: list[JavaScriptErrorRecord] = Field(
        default_factory=list, max_length=100
    )
    network_requests: list[NetworkRequest] = Field(
        default_factory=list, max_length=200
    )
    performance: PerformanceAnalysisRequest | None = None

    @model_validator(mode="after")
    def _validate_unified_payload(self) -> UnifiedAnalysisRequest:
        validate_sanitized_url(self.page_url)
        has_any_signal = bool(
            self.issues
            or self.javascript_errors
            or self.network_requests
            or self.performance is not None
        )
        if not has_any_signal:
            raise ValueError(
                "UnifiedAnalysisRequest must contain at least one issue, error, network request, or performance payload."
            )
        return self


class UnifiedAnalysisSummary(CamelCaseModel):
    """Cross-domain factual summary computed from validated extension telemetry."""

    issue_count: int = Field(..., ge=0)
    javascript_error_count: int = Field(..., ge=0)
    network_request_count: int = Field(..., ge=0)
    failed_network_count: int = Field(..., ge=0)
    performance_finding_count: int = Field(..., ge=0)
    issue_severity_counts: SeverityCounts
    overall_performance_assessment: OverallPerformanceAssessment | None = None


class AIEnrichmentContextMetadata(CamelCaseModel):
    """Non-sensitive privacy redaction and truncation metadata for opted-in AI context."""

    redacted_fields_count: int = Field(default=0, ge=0)
    redaction_categories: list[str] = Field(default_factory=list, max_length=20)
    was_truncated: bool = False
    serialized_size_bytes: int = Field(default=0, ge=0)
    max_total_context_bytes: int = Field(default=0, ge=0)


class SpecialistStatusesSummary(CamelCaseModel):
    """Per-specialist processing lifecycle statuses reported when multi-agent workflow runs."""

    javascript: str | None = Field(default=None, max_length=32)
    network: str | None = Field(default=None, max_length=32)
    performance: str | None = Field(default=None, max_length=32)
    supervisor: str | None = Field(default=None, max_length=32)


class AIEnrichmentResult(CamelCaseModel):
    """Structured AI-enrichment container separated from deterministic DevLens findings."""

    deterministic_status: Literal["completed"] = "completed"
    status: AIEnrichmentContainerStatus = "disabled"
    reason_code: AIFailureReason | None = None
    opted_in: bool = False
    provider_configured: bool = False
    sanitized_context_applied: bool = False
    retryable: bool = False
    message: str = Field(
        default="AI enrichment is disabled; returning local deterministic analysis only.",
        min_length=1,
        max_length=500,
    )
    context_metadata: AIEnrichmentContextMetadata | None = None
    executive_summary: str | None = Field(default=None, max_length=2500)
    beginner_explanation: str | None = Field(default=None, max_length=2500)
    technical_explanation: str | None = Field(default=None, max_length=3500)
    is_partial: bool = False
    specialist_statuses: SpecialistStatusesSummary | None = None
    hypotheses: list[RootCauseHypothesis] = Field(default_factory=list, max_length=15)
    recommended_actions: list[AIRecommendationItem] = Field(default_factory=list, max_length=20)
    verification_steps: list[AIVerificationStepItem] = Field(default_factory=list, max_length=20)
    counter_evidence_notes: list[str] = Field(default_factory=list, max_length=20)
    unresolved_issues: list[str] = Field(default_factory=list, max_length=15)
    warnings: list[str] = Field(default_factory=list, max_length=15)


class UnifiedAnalysisResponse(CamelCaseModel):
    """Local-first validated response returned by POST /api/v1/analyze."""

    contract_version: Literal["1.0.0"] = "1.0.0"
    request_id: str = Field(..., min_length=1, max_length=120)
    generated_at: int = Field(..., ge=0)
    analysis_mode: Literal["local-first-validation"] = "local-first-validation"
    ai_enrichment_status: UnifiedAnalysisAIStatus = "not-configured"
    ai_enrichment: AIEnrichmentResult = Field(default_factory=AIEnrichmentResult)
    page_url: str = Field(..., min_length=1, max_length=500)
    explanation_mode: ExplanationMode
    summary: UnifiedAnalysisSummary
    validated_issues: list[Issue] = Field(default_factory=list, max_length=100)
    deterministic_findings: list[PerformanceFinding] = Field(
        default_factory=list, max_length=30
    )
    warnings: list[str] = Field(default_factory=list, max_length=15)
