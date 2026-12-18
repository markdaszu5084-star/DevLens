"""Telemetry ingestion endpoints for JavaScript, Network, and Performance events."""

from __future__ import annotations

from fastapi import APIRouter, status

from app.schemas.analysis import (
    JavaScriptEventResponse,
    JavaScriptEventsRequest,
    NetworkEventResponse,
    NetworkEventsRequest,
    PerformanceEventResponse,
)
from app.schemas.performance import PerformanceAnalysisRequest
from app.services.events import (
    process_javascript_events,
    process_network_events,
    process_performance_events,
)

router = APIRouter(prefix="/api/v1/events", tags=["events"])


@router.post(
    "/javascript",
    response_model=JavaScriptEventResponse,
    status_code=status.HTTP_200_OK,
    summary="Ingest sanitized JavaScript error events",
    description=(
        "Validates a batch of sanitized JavaScriptErrorRecord events captured by "
        "the DevLens Chrome extension and returns a factual event summary."
    ),
    responses={
        422: {"description": "Validation error (malformed fields or unsanitized URL)."},
        500: {"description": "Unexpected internal server error."},
    },
)
def ingest_javascript_events(
    payload: JavaScriptEventsRequest,
) -> JavaScriptEventResponse:
    """Validate and summarize captured JavaScript runtime error records."""
    return process_javascript_events(payload)


@router.post(
    "/network",
    response_model=NetworkEventResponse,
    status_code=status.HTTP_200_OK,
    summary="Ingest sanitized network request events",
    description=(
        "Validates a batch of sanitized NetworkRequest metadata records (no headers, "
        "cookies, query params, or bodies) and returns factual status/failure counts."
    ),
    responses={
        422: {"description": "Validation error (malformed fields or unsanitized URL)."},
        500: {"description": "Unexpected internal server error."},
    },
)
def ingest_network_events(
    payload: NetworkEventsRequest,
) -> NetworkEventResponse:
    """Validate and summarize captured HTTP network request metadata."""
    return process_network_events(payload)


@router.post(
    "/performance",
    response_model=PerformanceEventResponse,
    status_code=status.HTTP_200_OK,
    summary="Ingest Stage 6.7 Performance Monitor telemetry",
    description=(
        "Validates Core Web Vitals, resource summaries, long-task telemetry, and "
        "deterministic findings matching the Stage 6.7 backend integration contract."
    ),
    responses={
        422: {"description": "Validation error (contract violation or inconsistent bounds)."},
        500: {"description": "Unexpected internal server error."},
    },
)
def ingest_performance_events(
    payload: PerformanceAnalysisRequest,
) -> PerformanceEventResponse:
    """Validate and summarize captured Performance Monitor measurements."""
    return process_performance_events(payload)
