"""Unified diagnostic analysis coordination endpoint (local-first pre-AI stage)."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Body, status

from app.schemas.analysis import UnifiedAnalysisRequest, UnifiedAnalysisResponse
from app.services.analysis import process_unified_analysis

router = APIRouter(prefix="/api/v1", tags=["analysis"])

_ANALYZE_OPENAPI_EXAMPLES = {
    "unified_full": {
        "summary": "JS, Network & Performance combined payload",
        "description": (
            "Includes unified issues with discriminated metadata ('kind': 'javascript' "
            "and 'kind': 'network'), raw collector records, and Stage 6.7 Performance telemetry."
        ),
        "value": UnifiedAnalysisRequest.model_config["json_schema_extra"]["example"],
    },
    "issues_only_minimal": {
        "summary": "Minimal JS + Network issues with discriminated metadata",
        "description": (
            "Smallest valid payload demonstrating required metadata discriminator tags "
            "('javascript' and 'network') on unified Issue objects."
        ),
        "value": {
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
                        "firstSeenAt": 1700000001000,
                        "lastSeenAt": 1700000005000,
                    },
                },
                {
                    "id": "issue-net-404",
                    "fingerprint": "net:GET:https://api.example.com/missing:404",
                    "source": "network",
                    "category": "client-error",
                    "title": "HTTP 404 Not Found",
                    "message": "GET https://api.example.com/missing returned HTTP 404",
                    "severity": "medium",
                    "timestamp": 1700000002000,
                    "status": "open",
                    "occurrenceCount": 1,
                    "metadata": {
                        "kind": "network",
                        "requestId": "req-404",
                        "url": "https://api.example.com/missing",
                        "method": "GET",
                        "statusCode": 404,
                        "statusText": "Not Found",
                        "resourceType": "fetch",
                        "duration": 42,
                    },
                },
            ],
        },
    },
}


@router.post(
    "/analyze",
    response_model=UnifiedAnalysisResponse,
    status_code=status.HTTP_200_OK,
    summary="Validate and coordinate unified JS, Network, and Performance telemetry",
    description=(
        "Accepts combined DevLens diagnostic telemetry, enforces Stage 6.7 privacy and "
        "schema invariants, preserves local deterministic issues and findings verbatim, "
        "and respects explicit AI opt-in ('includeAi', default false). When opted in, only "
        "privacy-redacted, bounded context enters the LangGraph state workflow. "
        "Note: each Issue.metadata object MUST include discriminator field 'kind' ('javascript' or 'network')."
    ),
    responses={
        422: {
            "description": "Validation error (missing discriminator 'kind', empty payload, or unsanitized URL)."
        },
        500: {"description": "Unexpected internal server error."},
    },
)
def analyze_diagnostics(
    payload: Annotated[
        UnifiedAnalysisRequest,
        Body(openapi_examples=_ANALYZE_OPENAPI_EXAMPLES),
    ],
) -> UnifiedAnalysisResponse:
    """Coordinate validated JS, Network, and Performance telemetry in local-first mode."""
    return process_unified_analysis(payload)
