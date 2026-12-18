"""Tests verifying Stage 7.2 Pydantic schemas, constraints, rejection rules, and sanitization."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.schemas import (
    HealthResponse,
    Issue,
    JavaScriptErrorRecord,
    NetworkRequest,
    PerformanceAnalysisRequest,
    PerformanceAnalysisResponse,
    PerformanceLongTaskRecord,
    PerformanceMetricObservation,
    UnifiedAnalysisRequest,
)
from app.services.sanitization import redact_sensitive_text, sanitize_url


def _sample_performance_payload() -> dict[str, object]:
    return {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000010000,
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
                    "value": 0.33,
                    "rating": "poor",
                    "supported": True,
                    "isFinalized": False,
                    "sampleCount": 2,
                    "timestamp": 1700000000890,
                },
            },
            "longTaskSummary": {
                "count": 1,
                "totalBlockingTimeMs": 74,
                "maxDurationMs": 124,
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
                    "durationMs": 124,
                    "blockingTimeMs": 74,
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
                        "category": "script",
                        "label": "JavaScript",
                        "count": 1,
                        "percentage": 17,
                        "avgDurationMs": 510,
                        "maxDurationMs": 510,
                        "totalTransferBytes": 588082,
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
                "possibleCauses": ["Slow hero asset load."],
                "suggestedNextSteps": ["Inspect slowest resources."],
                "verificationSteps": ["Reload with cache disabled."],
                "supportingEvidence": ["Observed LCP: 4.16 s (4160 ms)"],
                "confidence": "high",
            }
        ],
    }


def _sample_js_issue() -> dict[str, object]:
    return {
        "id": "err-1",
        "fingerprint": "js:TypeError:main.js:42",
        "source": "javascript",
        "category": "runtime-error",
        "title": "TypeError in main.js",
        "message": "Cannot read properties of null",
        "severity": "high",
        "timestamp": 1700000001000,
        "firstSeen": 1700000001000,
        "lastSeen": 1700000002000,
        "status": "open",
        "occurrenceCount": 3,
        "metadata": {
            "kind": "javascript",
            "errorType": "TypeError",
            "errorSource": "uncaught-error",
            "filename": "https://app.example.com/main.js",
            "lineNumber": 42,
            "columnNumber": 8,
            "firstSeenAt": 1700000001000,
            "lastSeenAt": 1700000002000,
        },
    }


def _sample_network_issue() -> dict[str, object]:
    return {
        "id": "net-1",
        "fingerprint": "net:GET:https://api.example.com/orders:500",
        "source": "network",
        "category": "server-error",
        "title": "HTTP 500 Internal Server Error",
        "message": "Server returned HTTP 500",
        "severity": "high",
        "timestamp": 1700000003000,
        "status": "open",
        "occurrenceCount": 2,
        "metadata": {
            "kind": "network",
            "requestId": "req-1",
            "url": "https://api.example.com/orders",
            "method": "GET",
            "statusCode": 500,
            "statusText": "Internal Server Error",
            "resourceType": "fetch",
            "duration": 180,
        },
    }


def test_performance_analysis_request_matches_stage_6_7_contract() -> None:
    """CamelCase Stage 6.7 contract payload validates cleanly with nullable INP."""
    parsed = PerformanceAnalysisRequest.model_validate(_sample_performance_payload())
    assert parsed.measurements.core_web_vitals.inp.value is None
    assert parsed.measurements.core_web_vitals.inp.rating == "unavailable"
    assert parsed.deterministic_findings[0].severity == "high"


def test_unified_js_and_network_issue_schemas() -> None:
    """Unified JS & Network issue JSON and raw collector records validate cleanly."""
    js_issue = Issue.model_validate(_sample_js_issue())
    net_issue = Issue.model_validate(_sample_network_issue())

    js_record = JavaScriptErrorRecord.model_validate(
        {
            "id": "err-rec-1",
            "fingerprint": "js:ReferenceError:app.js:12",
            "message": "x is not defined",
            "errorType": "ReferenceError",
            "source": "uncaught-error",
            "filename": "https://app.example.com/app.js",
            "lineNumber": 12,
            "columnNumber": 3,
            "timestamp": 1700000001000,
            "lastSeenAt": 1700000005000,
            "occurrenceCount": 2,
            "severity": "High",
            "status": "Pending",
        }
    )
    net_req = NetworkRequest.model_validate(
        {
            "id": "net-rec-1",
            "url": "https://api.example.com/items",
            "method": "GET",
            "statusCode": 404,
            "statusText": "Not Found",
            "resourceType": "fetch",
            "duration": 42,
            "timestamp": 1700000006000,
            "success": False,
            "hasStatusCode": True,
            "confirmedFailure": False,
        }
    )

    assert js_issue.metadata is not None and js_issue.metadata.kind == "javascript"
    assert net_issue.metadata is not None and net_issue.metadata.kind == "network"
    assert js_record.severity == "High"
    assert net_req.status_code == 404


def test_unified_analysis_request_validates_combined_domains() -> None:
    """UnifiedAnalysisRequest combines JS, Network, and Performance payloads."""
    request = UnifiedAnalysisRequest.model_validate(
        {
            "contractVersion": "1.0.0",
            "capturedAt": 1700000015000,
            "pageUrl": "https://app.example.com/checkout",
            "explanationMode": "beginner",
            "issues": [_sample_js_issue(), _sample_network_issue()],
            "performance": _sample_performance_payload(),
        }
    )
    assert len(request.issues) == 2
    assert request.performance is not None
    assert request.explanation_mode == "beginner"


def test_schema_rejects_extra_fields_and_invalid_bounds() -> None:
    """Schemas forbid extra untyped keys, invalid numeric bounds, and blank strings."""
    with pytest.raises(ValidationError):
        PerformanceAnalysisResponse.model_validate(
            {
                "contractVersion": "1.0.0",
                "requestId": "req-1",
                "generatedAt": 1700000000000,
                "source": "deterministic-fallback",
                "overallAssessment": "healthy",
                "executiveSummary": "All good.",
                "unexpectedSecretField": "should-fail",
            }
        )

    with pytest.raises(ValidationError):
        HealthResponse(
            status="ok",
            application="   ",
            version="0.1.0",
            environment="testing",
        )

    # Long task must have duration >= 51 and blockingTimeMs <= durationMs - 50
    with pytest.raises(ValidationError):
        PerformanceLongTaskRecord.model_validate(
            {
                "id": "lt-bad-1",
                "navigationId": "nav-1",
                "startTimeMs": 100,
                "durationMs": 50,
                "blockingTimeMs": 1,
                "timestamp": 1700000000100,
            }
        )

    with pytest.raises(ValidationError):
        PerformanceLongTaskRecord.model_validate(
            {
                "id": "lt-bad-2",
                "navigationId": "nav-1",
                "startTimeMs": 100,
                "durationMs": 120,
                "blockingTimeMs": 90,
                "timestamp": 1700000000100,
            }
        )


def test_schema_enforces_cwv_rating_consistency_and_string_limits() -> None:
    """Metric null values cannot claim 'good', and max_length limits reject oversized fields."""
    with pytest.raises(ValidationError):
        PerformanceMetricObservation.model_validate(
            {
                "value": None,
                "rating": "good",
                "supported": True,
                "isFinalized": False,
                "sampleCount": 0,
            }
        )

    with pytest.raises(ValidationError):
        PerformanceMetricObservation.model_validate(
            {
                "value": 1200,
                "rating": "unavailable",
                "supported": True,
                "isFinalized": True,
                "sampleCount": 1,
            }
        )

    with pytest.raises(ValidationError):
        NetworkRequest.model_validate(
            {
                "id": "net-too-long",
                "url": "https://api.example.com/" + ("a" * 500),
                "method": "GET",
                "statusCode": 500,
                "statusText": "Internal Server Error",
                "resourceType": "fetch",
                "duration": 50,
                "timestamp": 1700000000000,
                "success": False,
                "hasStatusCode": True,
                "confirmedFailure": False,
            }
        )


def test_schema_rejects_unsanitized_urls_and_inconsistent_metadata() -> None:
    """URLs with query strings, fragments, or credentials and mismatched metadata fail validation."""
    with pytest.raises(ValidationError):
        NetworkRequest.model_validate(
            {
                "id": "net-query",
                "url": "https://api.example.com/orders?token=secret123",
                "method": "GET",
                "statusCode": 500,
                "statusText": "Internal Server Error",
                "resourceType": "fetch",
                "duration": 50,
                "timestamp": 1700000000000,
                "success": False,
                "hasStatusCode": True,
                "confirmedFailure": False,
            }
        )

    bad_issue = _sample_js_issue()
    bad_issue["metadata"] = _sample_network_issue()["metadata"]
    with pytest.raises(ValidationError):
        Issue.model_validate(bad_issue)

    with pytest.raises(ValidationError):
        UnifiedAnalysisRequest.model_validate(
            {
                "contractVersion": "1.0.0",
                "capturedAt": 1700000015000,
                "pageUrl": "https://app.example.com/checkout",
            }
        )


def test_sanitization_strips_url_secrets_and_redacts_tokens() -> None:
    """Sanitization removes URL credentials, queries, hashes, and bearer tokens."""
    assert (
        sanitize_url("https://user:pass@app.example.com:8443/pay?token=abc#done")
        == "https://app.example.com:8443/pay"
    )
    assert (
        redact_sensitive_text("Failed with Bearer secretJwt123 and api_key=xyz")
        == "Failed with Bearer [REDACTED] and api_key=[REDACTED]"
    )
