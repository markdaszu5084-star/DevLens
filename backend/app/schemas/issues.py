"""Unified JavaScript & Network issue schemas aligned with extension/src/shared/types.ts."""

from __future__ import annotations

import re
from typing import Annotated, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic.alias_generators import to_camel

ErrorSeverity = Literal["Critical", "High", "Medium", "Low"]
ErrorStatus = Literal["Resolved", "Pending"]
IssueSource = Literal["javascript", "network"]
IssueSeverity = Literal["critical", "high", "medium", "low"]
IssueStatus = Literal["open", "pending", "resolved"]
IssueCategory = Literal[
    "runtime-error",
    "unhandled-rejection",
    "client-error",
    "server-error",
    "network-failure",
]
JavaScriptErrorSource = Literal["uncaught-error", "unhandled-rejection"]
NetworkFailureSubtype = Literal[
    "dns-resolution",
    "connection-timeout",
    "connection-refused-or-reset",
    "other-network-failure",
]
NetworkResourceType = Literal[
    "document",
    "stylesheet",
    "image",
    "media",
    "font",
    "script",
    "texttrack",
    "xhr",
    "fetch",
    "prefetch",
    "eventsource",
    "websocket",
    "webtransport",
    "wasm",
    "manifest",
    "signed-exchange",
    "ping",
    "csp-violation-report",
    "preflight",
    "other",
    "unknown",
]

_URL_CREDENTIALS_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://[^/\s]+@")


def validate_sanitized_url(url: str) -> str:
    """Enforce Stage 6.7 privacy rules: no query strings, fragments, or embedded URL credentials."""
    if "?" in url or "#" in url:
        raise ValueError("URL must be sanitized (query parameters and fragments removed).")
    if _URL_CREDENTIALS_RE.match(url):
        raise ValueError("URL must not contain embedded user:pass credentials.")
    return url


class CamelCaseModel(BaseModel):
    """Base Pydantic model supporting camelCase JSON and snake_case Python attributes."""

    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        extra="forbid",
        str_strip_whitespace=True,
    )


class JavaScriptErrorRecord(CamelCaseModel):
    """Normalized JavaScript error record aligned with JavaScriptErrorRecord in types.ts."""

    id: str = Field(..., min_length=1, max_length=120)
    fingerprint: str = Field(..., min_length=1, max_length=200)
    message: str = Field(..., min_length=1, max_length=1000)
    error_type: str | None = Field(default=None, max_length=120)
    source: JavaScriptErrorSource
    filename: str | None = Field(default=None, max_length=300)
    line_number: int | None = Field(default=None, ge=0)
    column_number: int | None = Field(default=None, ge=0)
    stack: str | None = Field(default=None, max_length=2000)
    timestamp: int = Field(..., ge=0)
    last_seen_at: int = Field(..., ge=0)
    occurrence_count: int = Field(..., ge=1)
    severity: ErrorSeverity
    status: ErrorStatus = "Pending"

    @model_validator(mode="after")
    def _validate_timestamps(self) -> JavaScriptErrorRecord:
        if self.last_seen_at < self.timestamp:
            raise ValueError("lastSeenAt must be >= timestamp.")
        if self.filename:
            validate_sanitized_url(self.filename)
        return self


class NetworkRequest(CamelCaseModel):
    """Normalized HTTP request record aligned with NetworkRequest in types.ts."""

    id: str = Field(..., min_length=1, max_length=120)
    url: str = Field(..., min_length=1, max_length=500)
    method: str = Field(..., min_length=1, max_length=16)
    status_code: int = Field(..., ge=0, le=999)
    status_text: str = Field(default="", max_length=120)
    resource_type: NetworkResourceType = "unknown"
    duration: int = Field(..., ge=0)
    timestamp: int = Field(..., ge=0)
    success: bool
    has_status_code: bool
    confirmed_failure: bool
    error_reason: str | None = Field(default=None, max_length=120)

    @model_validator(mode="after")
    def _validate_request(self) -> NetworkRequest:
        validate_sanitized_url(self.url)
        return self


class JavaScriptIssueMetadata(CamelCaseModel):
    """Sanitized JavaScript-specific context retained on a unified Issue."""

    model_config = ConfigDict(
        json_schema_extra={
            "example": {
                "kind": "javascript",
                "errorType": "TypeError",
                "errorSource": "uncaught-error",
                "filename": "https://app.example.com/app.js",
                "lineNumber": 42,
                "columnNumber": 11,
                "firstSeenAt": 1700000001000,
                "lastSeenAt": 1700000005000,
            }
        }
    )

    kind: Literal["javascript"] = Field(
        ...,
        description="Discriminated metadata tag for JavaScript errors.",
    )
    error_type: str | None = Field(default=None, max_length=120)
    error_source: JavaScriptErrorSource
    filename: str | None = Field(default=None, max_length=300)
    line_number: int | None = Field(default=None, ge=0)
    column_number: int | None = Field(default=None, ge=0)
    stack: str | None = Field(default=None, max_length=2000)
    first_seen_at: int = Field(..., ge=0)
    last_seen_at: int = Field(..., ge=0)

    @model_validator(mode="after")
    def _validate_metadata(self) -> JavaScriptIssueMetadata:
        if self.last_seen_at < self.first_seen_at:
            raise ValueError("lastSeenAt must be >= firstSeenAt.")
        if self.filename:
            validate_sanitized_url(self.filename)
        return self


class NetworkIssueMetadata(CamelCaseModel):
    """Sanitized HTTP network context retained on a unified Issue."""

    model_config = ConfigDict(
        json_schema_extra={
            "example": {
                "kind": "network",
                "requestId": "net-3",
                "url": "https://api.example.com/orders",
                "method": "POST",
                "statusCode": 500,
                "statusText": "Internal Server Error",
                "resourceType": "fetch",
                "duration": 180,
            }
        }
    )

    kind: Literal["network"] = Field(
        ...,
        description="Discriminated metadata tag for Network issues.",
    )
    request_id: str = Field(..., min_length=1, max_length=120)
    url: str = Field(..., min_length=1, max_length=500)
    method: str = Field(..., min_length=1, max_length=16)
    status_code: int | None = Field(default=None, ge=0, le=999)
    status_text: str | None = Field(default=None, max_length=120)
    resource_type: NetworkResourceType = "unknown"
    duration: int | None = Field(default=None, ge=0)
    failure_subtype: NetworkFailureSubtype | None = None
    error_reason: str | None = Field(default=None, max_length=120)

    @model_validator(mode="after")
    def _validate_metadata(self) -> NetworkIssueMetadata:
        validate_sanitized_url(self.url)
        return self


IssueMetadata = Annotated[
    Union[JavaScriptIssueMetadata, NetworkIssueMetadata],
    Field(discriminator="kind"),
]


class DebuggingRecommendation(CamelCaseModel):
    """Deterministic debugging guidance linked to an issue fingerprint."""

    fingerprint: str = Field(..., min_length=1, max_length=200)
    issue_id: str = Field(..., min_length=1, max_length=120)
    source: IssueSource
    category: IssueCategory
    severity: IssueSeverity
    problem_description: str = Field(..., min_length=1, max_length=1000)
    possible_causes: list[str] = Field(default_factory=list, max_length=15)
    potential_impact: str = Field(..., min_length=1, max_length=1000)
    debugging_actions: list[str] = Field(default_factory=list, max_length=15)
    verification_steps: list[str] = Field(default_factory=list, max_length=15)
    summary: str = Field(..., min_length=1, max_length=500)
    generated_by: Literal["deterministic-rules"] = "deterministic-rules"


class Issue(CamelCaseModel):
    """Unified diagnostic issue shared across JavaScript and Network monitors."""

    model_config = ConfigDict(
        json_schema_extra={
            "example": {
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
            }
        }
    )

    id: str = Field(..., min_length=1, max_length=120)
    fingerprint: str | None = Field(default=None, max_length=200)
    source: IssueSource
    category: IssueCategory
    title: str = Field(..., min_length=1, max_length=300)
    message: str = Field(..., min_length=1, max_length=1000)
    severity: IssueSeverity
    timestamp: int = Field(..., ge=0)
    first_seen: int | None = Field(default=None, ge=0)
    last_seen: int | None = Field(default=None, ge=0)
    status: IssueStatus = "open"
    occurrence_count: int = Field(..., ge=1)
    recommendation: str | None = Field(default=None, max_length=1000)
    debugging_recommendation: DebuggingRecommendation | None = None
    metadata: IssueMetadata | None = Field(
        default=None,
        description="Optional source-specific metadata tagged by discriminator 'kind' ('javascript' or 'network').",
    )

    @model_validator(mode="after")
    def _validate_issue_consistency(self) -> Issue:
        if (
            self.first_seen is not None
            and self.last_seen is not None
            and self.last_seen < self.first_seen
        ):
            raise ValueError("lastSeen must be >= firstSeen.")
        if self.metadata is not None and self.metadata.kind != self.source:
            raise ValueError("metadata.kind must match Issue.source.")
        return self
