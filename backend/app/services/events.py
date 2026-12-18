"""Service-layer processing for validated DevLens telemetry ingestion endpoints."""

from __future__ import annotations

import time
import uuid

from typing import Literal

from app.schemas.analysis import (
    JavaScriptEventResponse,
    JavaScriptEventsRequest,
    JavaScriptEventSummary,
    NetworkEventResponse,
    NetworkEventsRequest,
    NetworkEventSummary,
    PerformanceEventResponse,
    PerformanceEventSummary,
    SeverityCounts,
)
from app.schemas.issues import NetworkRequest
from app.schemas.performance import PerformanceAnalysisRequest
from app.services.sanitization import sanitize_url


def generate_request_id(prefix: str = "req") -> str:
    """Create a deterministic-format short correlation ID per processed request."""
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


def now_epoch_ms() -> int:
    """Return current Unix epoch timestamp in milliseconds."""
    return int(time.time() * 1000)


def is_failed_network_request(req: NetworkRequest) -> bool:
    """Return True when a request represents a confirmed network failure or HTTP >= 400."""
    return req.confirmed_failure or req.status_code >= 400


def process_javascript_events(
    payload: JavaScriptEventsRequest,
) -> JavaScriptEventResponse:
    """Validate and summarize accepted JavaScript error records without fabricating causes."""
    severity_buckets = {"critical": 0, "high": 0, "medium": 0, "low": 0}
    fingerprints: set[str] = set()
    total_occurrences = 0
    uncaught_count = 0
    rejection_count = 0

    for event in payload.events:
        fingerprints.add(event.fingerprint)
        total_occurrences += event.occurrence_count
        severity_key = event.severity.lower()
        if severity_key in severity_buckets:
            severity_buckets[severity_key] += 1
        if event.source == "uncaught-error":
            uncaught_count += 1
        elif event.source == "unhandled-rejection":
            rejection_count += 1

    return JavaScriptEventResponse(
        request_id=generate_request_id("js"),
        received_at=now_epoch_ms(),
        page_url=sanitize_url(payload.page_url) or payload.page_url,
        accepted_count=len(payload.events),
        summary=JavaScriptEventSummary(
            unique_fingerprints=len(fingerprints),
            total_occurrences=total_occurrences,
            uncaught_error_count=uncaught_count,
            unhandled_rejection_count=rejection_count,
            severity_counts=SeverityCounts(**severity_buckets),
        ),
    )


def process_network_events(
    payload: NetworkEventsRequest,
) -> NetworkEventResponse:
    """Validate and summarize accepted NetworkRequest records without fabricating causes."""
    failed_count = 0
    client_error_count = 0
    server_error_count = 0
    network_failure_count = 0
    total_duration = 0

    for req in payload.requests:
        total_duration += req.duration
        if is_failed_network_request(req):
            failed_count += 1
        if 400 <= req.status_code < 500:
            client_error_count += 1
        elif 500 <= req.status_code < 600:
            server_error_count += 1
        elif req.confirmed_failure and (not req.has_status_code or req.status_code == 0):
            network_failure_count += 1

    avg_duration_ms = round(total_duration / len(payload.requests))

    return NetworkEventResponse(
        request_id=generate_request_id("net"),
        received_at=now_epoch_ms(),
        page_url=sanitize_url(payload.page_url) or payload.page_url,
        accepted_count=len(payload.requests),
        summary=NetworkEventSummary(
            failed_count=failed_count,
            client_error_count=client_error_count,
            server_error_count=server_error_count,
            network_failure_count=network_failure_count,
            avg_duration_ms=avg_duration_ms,
        ),
    )


def collect_unavailable_cwv_metrics(
    payload: PerformanceAnalysisRequest,
) -> list[Literal["lcp", "inp", "cls"]]:
    """Identify which Core Web Vitals metrics currently have value=None (unavailable)."""
    cwv = payload.measurements.core_web_vitals
    unavailable: list[Literal["lcp", "inp", "cls"]] = []
    if cwv.lcp.value is None:
        unavailable.append("lcp")
    if cwv.inp.value is None:
        unavailable.append("inp")
    if cwv.cls.value is None:
        unavailable.append("cls")
    return unavailable


def process_performance_events(
    payload: PerformanceAnalysisRequest,
) -> PerformanceEventResponse:
    """Validate and summarize accepted Performance Monitor telemetry cleanly."""
    unavailable = collect_unavailable_cwv_metrics(payload)

    return PerformanceEventResponse(
        request_id=generate_request_id("perf"),
        received_at=now_epoch_ms(),
        page_url=sanitize_url(payload.page_context.page_url)
        or payload.page_context.page_url,
        summary=PerformanceEventSummary(
            overall_assessment=payload.measurements.overall_assessment,
            navigations_count=len(payload.measurements.navigations),
            resources_observed=payload.measurements.resource_summary.total_resources_observed,
            long_tasks_count=payload.measurements.long_task_summary.count,
            findings_count=len(payload.deterministic_findings),
            unavailable_metrics=unavailable,
        ),
    )
