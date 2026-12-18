"""Integration tests for Stage 7.3 FastAPI endpoints, error handling, and Swagger UI."""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.main import app, create_app


def _sample_js_events_payload() -> dict[str, object]:
    return {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000010000,
        "pageUrl": "https://app.example.com/checkout",
        "events": [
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
            },
            {
                "id": "err-2",
                "fingerprint": "js:UnhandledRejection:api.js:88",
                "message": "Unhandled promise rejection: Request failed",
                "errorType": "Error",
                "source": "unhandled-rejection",
                "filename": "https://app.example.com/api.js",
                "lineNumber": 88,
                "columnNumber": 4,
                "timestamp": 1700000002000,
                "lastSeenAt": 1700000002000,
                "occurrenceCount": 1,
                "severity": "Medium",
                "status": "Pending",
            },
        ],
    }


def _sample_network_events_payload() -> dict[str, object]:
    return {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000011000,
        "pageUrl": "https://app.example.com/checkout",
        "requests": [
            {
                "id": "net-1",
                "url": "https://api.example.com/session",
                "method": "GET",
                "statusCode": 200,
                "statusText": "OK",
                "resourceType": "fetch",
                "duration": 30,
                "timestamp": 1700000001000,
                "success": True,
                "hasStatusCode": True,
                "confirmedFailure": False,
            },
            {
                "id": "net-2",
                "url": "https://api.example.com/missing",
                "method": "GET",
                "statusCode": 404,
                "statusText": "Not Found",
                "resourceType": "fetch",
                "duration": 45,
                "timestamp": 1700000002000,
                "success": False,
                "hasStatusCode": True,
                "confirmedFailure": False,
            },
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
            },
            {
                "id": "net-4",
                "url": "https://down.example.com/ping",
                "method": "GET",
                "statusCode": 0,
                "statusText": "Failed",
                "resourceType": "fetch",
                "duration": 145,
                "timestamp": 1700000004000,
                "success": False,
                "hasStatusCode": False,
                "confirmedFailure": True,
                "errorReason": "net::ERR_NAME_NOT_RESOLVED",
            },
        ],
    }


def _sample_performance_payload() -> dict[str, object]:
    return {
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
    }


def test_post_javascript_events_success() -> None:
    """POST /api/v1/events/javascript validates and summarizes JS error records."""
    with TestClient(app) as client:
        response = client.post(
            "/api/v1/events/javascript",
            json=_sample_js_events_payload(),
        )

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "accepted"
    assert body["eventType"] == "javascript"
    assert body["pageUrl"] == "https://app.example.com/checkout"
    assert body["acceptedCount"] == 2
    assert body["summary"] == {
        "uniqueFingerprints": 2,
        "totalOccurrences": 4,
        "uncaughtErrorCount": 1,
        "unhandledRejectionCount": 1,
        "severityCounts": {"critical": 0, "high": 1, "medium": 1, "low": 0},
    }


def test_post_network_events_success() -> None:
    """POST /api/v1/events/network summarizes 2xx/4xx/5xx/network failure counts."""
    with TestClient(app) as client:
        response = client.post(
            "/api/v1/events/network",
            json=_sample_network_events_payload(),
        )

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "accepted"
    assert body["eventType"] == "network"
    assert body["acceptedCount"] == 4
    assert body["summary"] == {
        "failedCount": 3,
        "clientErrorCount": 1,
        "serverErrorCount": 1,
        "networkFailureCount": 1,
        "avgDurationMs": 100,
    }


def test_post_performance_events_success() -> None:
    """POST /api/v1/events/performance validates telemetry and preserves null INP."""
    with TestClient(app) as client:
        response = client.post(
            "/api/v1/events/performance",
            json=_sample_performance_payload(),
        )

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "accepted"
    assert body["eventType"] == "performance"
    assert body["pageUrl"] == "https://app.example.com/checkout"
    assert body["summary"] == {
        "overallAssessment": "degraded",
        "navigationsCount": 1,
        "resourcesObserved": 6,
        "longTasksCount": 1,
        "findingsCount": 1,
        "unavailableMetrics": ["inp"],
    }


def test_post_performance_events_accepts_zero_long_tasks_with_null_max_duration() -> None:
    """FastAPI accepts count=0 with maxDurationMs=None and rejects non-null maxDurationMs when count=0."""
    valid_zero_payload = _sample_performance_payload()
    valid_zero_payload["measurements"]["longTaskSummary"] = {  # type: ignore[index]
        "count": 0,
        "totalBlockingTimeMs": 0,
        "maxDurationMs": None,
        "isRepeated": False,
        "rating": "good",
    }
    valid_zero_payload["measurements"]["longTasks"] = []  # type: ignore[index]

    invalid_zero_payload = _sample_performance_payload()
    invalid_zero_payload["measurements"]["longTaskSummary"] = {  # type: ignore[index]
        "count": 0,
        "totalBlockingTimeMs": 0,
        "maxDurationMs": 80,
        "isRepeated": False,
        "rating": "good",
    }
    invalid_zero_payload["measurements"]["longTasks"] = []  # type: ignore[index]

    with TestClient(app) as client:
        ok_resp = client.post("/api/v1/events/performance", json=valid_zero_payload)
        bad_resp = client.post("/api/v1/events/performance", json=invalid_zero_payload)

    assert ok_resp.status_code == 200
    assert ok_resp.json()["summary"]["longTasksCount"] == 0
    assert bad_resp.status_code == 422


def test_post_analyze_success_preserves_local_issues_and_findings() -> None:
    """POST /api/v1/analyze coordinates JS, Network, and Performance in local-first mode."""
    unified_payload = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "explanationMode": "developer",
        "issues": [
            {
                "id": "issue-404",
                "fingerprint": "net:GET:/missing:404",
                "source": "network",
                "category": "client-error",
                "title": "HTTP 404 Not Found",
                "message": "Resource missing",
                "severity": "medium",
                "timestamp": 1700000002000,
                "status": "open",
                "occurrenceCount": 1,
            },
            {
                "id": "issue-js-1",
                "fingerprint": "js:TypeError:app.js:42",
                "source": "javascript",
                "category": "runtime-error",
                "title": "TypeError in app.js",
                "message": "Cannot read properties of null",
                "severity": "high",
                "timestamp": 1700000001000,
                "firstSeen": 1700000001000,
                "lastSeen": 1700000005000,
                "status": "open",
                "occurrenceCount": 3,
            },
        ],
        "javascriptErrors": _sample_js_events_payload()["events"],
        "networkRequests": _sample_network_events_payload()["requests"],
        "performance": _sample_performance_payload(),
    }

    with TestClient(app) as client:
        response = client.post("/api/v1/analyze", json=unified_payload)

    assert response.status_code == 200
    body = response.json()
    assert body["contractVersion"] == "1.0.0"
    assert body["analysisMode"] == "local-first-validation"
    assert body["aiEnrichmentStatus"] == "not-configured"
    assert body["summary"] == {
        "issueCount": 2,
        "javascriptErrorCount": 2,
        "networkRequestCount": 4,
        "failedNetworkCount": 3,
        "performanceFindingCount": 1,
        "issueSeverityCounts": {"critical": 0, "high": 1, "medium": 1, "low": 0},
        "overallPerformanceAssessment": "degraded",
    }
    # High severity sorted ahead of medium severity
    assert [issue["id"] for issue in body["validatedIssues"]] == [
        "issue-js-1",
        "issue-404",
    ]
    assert len(body["deterministicFindings"]) == 1
    assert any("INP" in warning for warning in body["warnings"])


def test_endpoints_reject_invalid_payloads_with_422() -> None:
    """Malformed, empty, extra-field, and unsanitized-URL payloads return 422 JSON."""
    with TestClient(app) as client:
        js_empty = client.post(
            "/api/v1/events/javascript",
            json={
                "contractVersion": "1.0.0",
                "capturedAt": 1700000010000,
                "pageUrl": "https://app.example.com/checkout",
                "events": [],
            },
        )
        net_unsanitized = client.post(
            "/api/v1/events/network",
            json={
                "contractVersion": "1.0.0",
                "capturedAt": 1700000010000,
                "pageUrl": "https://app.example.com/checkout?token=secret",
                "requests": _sample_network_events_payload()["requests"],
            },
        )
        perf_invalid_rating = _sample_performance_payload()
        perf_invalid_rating["measurements"]["coreWebVitals"]["inp"]["rating"] = "good"  # type: ignore[index]
        perf_bad = client.post("/api/v1/events/performance", json=perf_invalid_rating)
        analyze_empty = client.post(
            "/api/v1/analyze",
            json={
                "contractVersion": "1.0.0",
                "capturedAt": 1700000010000,
                "pageUrl": "https://app.example.com/checkout",
            },
        )

    assert js_empty.status_code == 422
    assert net_unsanitized.status_code == 422
    assert perf_bad.status_code == 422
    assert analyze_empty.status_code == 422
    for resp in (js_empty, net_unsanitized, perf_bad, analyze_empty):
        assert "detail" in resp.json()


def test_unexpected_service_failure_returns_safe_500(monkeypatch) -> None:
    """Unexpected service errors return 500 JSON without leaking internal stack details."""
    isolated_app = create_app()
    monkeypatch.setattr(
        "app.api.analyze.process_unified_analysis",
        lambda _payload: (_ for _ in ()).throw(RuntimeError("internal secret db string")),
    )

    with TestClient(isolated_app, raise_server_exceptions=False) as client:
        response = client.post(
            "/api/v1/analyze",
            json={
                "contractVersion": "1.0.0",
                "capturedAt": 1700000015000,
                "pageUrl": "https://app.example.com/checkout",
                "javascriptErrors": _sample_js_events_payload()["events"],
            },
        )

    assert response.status_code == 500
    assert response.json() == {"detail": "Internal server error"}
    assert "internal secret" not in response.text


def test_swagger_ui_and_openapi_schema_document_all_routes() -> None:
    """GET /docs renders Swagger UI and /openapi.json documents /health + all 4 v1 routes."""
    with TestClient(app) as client:
        docs_resp = client.get("/docs")
        schema_resp = client.get("/openapi.json")
        health_resp = client.get("/health")

    assert docs_resp.status_code == 200
    assert "swagger-ui" in docs_resp.text.lower()
    assert health_resp.status_code == 200

    openapi = schema_resp.json()
    paths = openapi["paths"]
    assert "/health" in paths and "get" in paths["/health"]
    for endpoint in (
        "/api/v1/events/javascript",
        "/api/v1/events/network",
        "/api/v1/events/performance",
        "/api/v1/analyze",
    ):
        assert endpoint in paths
        assert "post" in paths[endpoint]
        assert "requestBody" in paths[endpoint]["post"]
        assert "200" in paths[endpoint]["post"]["responses"]


def test_analyze_accepts_valid_metadata_discriminator_values() -> None:
    """POST /api/v1/analyze accepts valid Issue.metadata objects tagged with 'javascript' or 'network'."""
    payload = {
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
                "message": "Cannot read properties of null",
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
                "status": "open",
                "occurrenceCount": 2,
                "metadata": {
                    "kind": "network",
                    "requestId": "req-500",
                    "url": "https://api.example.com/orders",
                    "method": "POST",
                    "statusCode": 500,
                    "statusText": "Internal Server Error",
                    "resourceType": "fetch",
                    "duration": 180,
                },
            },
        ],
    }

    with TestClient(app) as client:
        response = client.post("/api/v1/analyze", json=payload)

    assert response.status_code == 200
    body = response.json()
    assert body["summary"]["issueCount"] == 2
    assert body["validatedIssues"][0]["metadata"]["kind"] == "javascript"
    assert body["validatedIssues"][1]["metadata"]["kind"] == "network"


def test_analyze_rejects_empty_missing_or_unsupported_metadata_discriminator() -> None:
    """Empty metadata objects, missing 'kind', and unsupported 'kind' fail with 422 discriminator errors."""
    base_issue = {
        "id": "issue-js-1",
        "source": "javascript",
        "category": "runtime-error",
        "title": "TypeError in app.js",
        "message": "Cannot read properties of null",
        "severity": "high",
        "timestamp": 1700000001000,
        "occurrenceCount": 1,
    }

    empty_metadata_payload = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "issues": [{**base_issue, "metadata": {}}],
    }

    missing_kind_payload = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "issues": [
            {
                **base_issue,
                "metadata": {
                    "errorSource": "uncaught-error",
                    "firstSeenAt": 1700000001000,
                    "lastSeenAt": 1700000001000,
                },
            }
        ],
    }
    unsupported_kind_payload = {
        "contractVersion": "1.0.0",
        "capturedAt": 1700000015000,
        "pageUrl": "https://app.example.com/checkout",
        "issues": [
            {
                **base_issue,
                "metadata": {
                    "kind": "performance",
                    "errorSource": "uncaught-error",
                    "firstSeenAt": 1700000001000,
                    "lastSeenAt": 1700000001000,
                },
            }
        ],
    }

    with TestClient(app) as client:
        empty_resp = client.post("/api/v1/analyze", json=empty_metadata_payload)
        missing_resp = client.post("/api/v1/analyze", json=missing_kind_payload)
        unsupported_resp = client.post("/api/v1/analyze", json=unsupported_kind_payload)

    assert empty_resp.status_code == 422
    empty_detail = empty_resp.json()["detail"][0]
    assert empty_detail["type"] == "union_tag_not_found"
    assert empty_detail["loc"] == ["body", "issues", 0, "metadata"]
    assert empty_detail["msg"] == "Unable to extract tag using discriminator 'kind'"
    assert empty_detail["input"] == {}

    assert missing_resp.status_code == 422
    missing_detail = missing_resp.json()["detail"][0]
    assert missing_detail["type"] == "union_tag_not_found"
    assert missing_detail["loc"] == ["body", "issues", 0, "metadata"]
    assert "Unable to extract tag using discriminator 'kind'" in missing_detail["msg"]

    assert unsupported_resp.status_code == 422
    unsupported_detail = unsupported_resp.json()["detail"][0]
    assert unsupported_detail["loc"] == ["body", "issues", 0, "metadata"]
    assert "'javascript'" in unsupported_detail["msg"]
    assert "'network'" in unsupported_detail["msg"]


def test_analyze_openapi_examples_are_valid_and_kind_is_required() -> None:
    """OpenAPI schema lists 'kind' as required and all Swagger UI /analyze examples pass 200 OK."""
    with TestClient(app) as client:
        openapi = client.get("/openapi.json").json()
        schemas = openapi["components"]["schemas"]
        assert "kind" in schemas["JavaScriptIssueMetadata"]["required"]
        assert "kind" in schemas["NetworkIssueMetadata"]["required"]
        assert schemas["JavaScriptIssueMetadata"]["example"]["kind"] == "javascript"
        assert schemas["NetworkIssueMetadata"]["example"]["kind"] == "network"
        assert schemas["Issue"]["example"]["metadata"]["kind"] == "javascript"

        schema_example = schemas["UnifiedAnalysisRequest"]["example"]
        schema_resp = client.post("/api/v1/analyze", json=schema_example)
        assert schema_resp.status_code == 200

        route_examples = openapi["paths"]["/api/v1/analyze"]["post"]["requestBody"][
            "content"
        ]["application/json"]["examples"]
        assert "unified_full" in route_examples
        assert "issues_only_minimal" in route_examples
        for example_entry in route_examples.values():
            resp = client.post("/api/v1/analyze", json=example_entry["value"])
            assert resp.status_code == 200

