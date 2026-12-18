"""Backend privacy redaction and bounded AI context layer (Stage 8.4.2).

Reuses deterministic sanitization primitives from ``app.services.sanitization``
and builds redacted, length-bounded AI-facing views without mutating original
telemetry or deterministic findings.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, TypedDict

from pydantic import BaseModel

from app.services.sanitization import redact_sensitive_text, sanitize_url

DEFAULT_MAX_TEXT_LENGTH = 500
DEFAULT_MAX_ISSUE_COUNT = 30
DEFAULT_MAX_STACK_TRACE_LENGTH = 800
DEFAULT_MAX_EVIDENCE_ITEMS = 10
DEFAULT_MAX_RESOURCE_RECORDS = 10
DEFAULT_MAX_TOTAL_CONTEXT_BYTES = 32_768
_MIN_TOTAL_CONTEXT_BYTES = 512


@dataclass(frozen=True, slots=True)
class AIContextLimits:
    """Configurable size bounds enforced on sanitized AI workflow context."""

    max_text_length: int = DEFAULT_MAX_TEXT_LENGTH
    max_issue_count: int = DEFAULT_MAX_ISSUE_COUNT
    max_stack_trace_length: int = DEFAULT_MAX_STACK_TRACE_LENGTH
    max_evidence_items: int = DEFAULT_MAX_EVIDENCE_ITEMS
    max_resource_records: int = DEFAULT_MAX_RESOURCE_RECORDS
    max_total_context_bytes: int = DEFAULT_MAX_TOTAL_CONTEXT_BYTES

    def __post_init__(self) -> None:
        if self.max_text_length < 32:
            raise ValueError("max_text_length must be >= 32.")
        if self.max_issue_count < 1:
            raise ValueError("max_issue_count must be >= 1.")
        if self.max_stack_trace_length < 64:
            raise ValueError("max_stack_trace_length must be >= 64.")
        if self.max_evidence_items < 1:
            raise ValueError("max_evidence_items must be >= 1.")
        if self.max_resource_records < 0:
            raise ValueError("max_resource_records must be >= 0.")
        if self.max_total_context_bytes < _MIN_TOTAL_CONTEXT_BYTES:
            raise ValueError(
                f"max_total_context_bytes must be >= {_MIN_TOTAL_CONTEXT_BYTES}."
            )


class ContextTruncationMetadata(TypedDict):
    """Metadata describing bounded context trimming without storing raw values."""

    was_truncated: bool
    text_fields_truncated: int
    stack_traces_truncated: int
    issues_truncated: int
    evidence_items_truncated: int
    resource_records_truncated: int
    truncated_for_total_size: bool
    serialized_size_bytes: int
    max_total_context_bytes: int


@dataclass(frozen=True, slots=True)
class TextSanitizationOutcome:
    """Result of sanitizing and bounding an individual diagnostic string."""

    text: str
    was_redacted: bool
    was_truncated: bool
    categories: tuple[str, ...]


# Credential / token / PII / local-path matchers layered cleanly over redact_sensitive_text.
_BASIC_AUTH_PATTERN = re.compile(r"\bBasic\s+[A-Za-z0-9+/=]{6,}", re.IGNORECASE)
_JWT_PATTERN = re.compile(
    r"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b"
)
_PREFIXED_API_KEY_PATTERN = re.compile(
    r"\b(?:AIza[0-9A-Za-z_-]{20,}|(?:sk|pk)_(?:live|test)_[0-9A-Za-z]{12,}|"
    r"gh[pousr]_[0-9A-Za-z]{20,}|xox[baprs]-[0-9A-Za-z-]{10,})\b"
)
_EMAIL_PATTERN = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_QUOTED_SECRET_PATTERN = re.compile(
    r'(["\']?(?:password|passwd|pwd|token|access_token|refresh_token|id_token|'
    r"api_key|apikey|x-api-key|secret|client_secret|private_key|cookie|set-cookie|"
    r'sessionid|session_id|session_token|csrf_token|csrftoken|authorization|auth|jwt)["\']?\s*[:=]\s*)'
    r'(?:"([^"]*)"|\'([^\']*)\')',
    re.IGNORECASE,
)
_EXTENDED_ASSIGNMENT_PATTERN = re.compile(
    r"\b(x-api-key|set-cookie|client_secret|private_key|session_id|session_token|"
    r"csrf_token|csrftoken|authorization|jwt)\s*([=:])\s*([^\s,;\"'}\]]+)",
    re.IGNORECASE,
)
_USER_HOME_PATH_PATTERN = re.compile(
    r"(?:file:///+(?:[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s:;\"')]+)|"
    r"[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s:;\"')]+|"
    r"/(?:Users|home)/[^/\s:;\"')]+)",
    re.IGNORECASE,
)
_PRIVATE_LOCAL_DIR_PATTERN = re.compile(
    r"(?:file:///[A-Za-z]:[\\/]+(?:tmp|var|private)[\\/]+[^\\/\s:;\"')]+|"
    r"/(?:var/folders|private/var)/[^\s:;\"')]+)",
    re.IGNORECASE,
)
_URL_IN_TEXT_PATTERN = re.compile(r"https?://[^\s)\]>\"']+")
_STACK_LINE_COL_SUFFIX_PATTERN = re.compile(r"^(.*?)(:\d+(?::\d+)?)$")

_SENSITIVE_PATH_SEGMENT_PATTERN = re.compile(
    r"(/(?:reset-password|reset|verify-token|verify|invite|magic-link|token|auth|"
    r"session|oauth|cookie|secret)/)([^/?#\s]+)",
    re.IGNORECASE,
)
_UUID_PATH_SEGMENT_PATTERN = re.compile(
    r"(/)[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?=/|$)"
)
_LONG_TOKEN_PATH_SEGMENT_PATTERN = re.compile(
    r"(/)(?![A-Za-z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|css|scss|svg|png|jpg|jpeg|webp|woff2?|ttf|html?)(?=/|$))[A-Za-z0-9_-]{24,}(?=/|$)"
)


def _apply_pattern(
    value: str,
    pattern: re.Pattern[str],
    replacement: str | Callable[[re.Match[str]], str],
    category: str,
    categories: set[str],
) -> str:
    updated, count = pattern.subn(replacement, value)
    if count > 0:
        categories.add(category)
    return updated


def sanitize_url_for_ai(
    raw_url: str,
    *,
    max_length: int = DEFAULT_MAX_TEXT_LENGTH,
) -> TextSanitizationOutcome:
    """Sanitize a URL keeping safe scheme/host/route while masking credentials, queries, and sensitive segments."""
    trimmed = raw_url.strip()
    if not trimmed:
        return TextSanitizationOutcome(
            text="",
            was_redacted=False,
            was_truncated=False,
            categories=(),
        )

    categories: set[str] = set()
    cleaned = sanitize_url(trimmed, max_length=max(max_length * 2, 1000))
    authority = trimmed.partition("://")[2].split("/", 1)[0]
    if "?" in trimmed or "#" in trimmed or "@" in authority:
        if cleaned != trimmed:
            categories.add("url-query-or-credentials")

    cleaned = _apply_pattern(
        cleaned, _EMAIL_PATTERN, "[REDACTED_EMAIL]", "email", categories
    )
    cleaned = _apply_pattern(cleaned, _JWT_PATTERN, "[REDACTED_JWT]", "jwt", categories)
    cleaned = _apply_pattern(
        cleaned, _PREFIXED_API_KEY_PATTERN, "[REDACTED_API_KEY]", "api-key", categories
    )
    cleaned = _apply_pattern(
        cleaned, _USER_HOME_PATH_PATTERN, "[REDACTED_USER_PATH]", "local-path", categories
    )
    cleaned = _apply_pattern(
        cleaned,
        _SENSITIVE_PATH_SEGMENT_PATTERN,
        r"\1[REDACTED_TOKEN]",
        "sensitive-url-segment",
        categories,
    )
    cleaned = _apply_pattern(
        cleaned,
        _UUID_PATH_SEGMENT_PATTERN,
        r"\1[REDACTED_ID]",
        "sensitive-url-segment",
        categories,
    )
    cleaned = _apply_pattern(
        cleaned,
        _LONG_TOKEN_PATH_SEGMENT_PATTERN,
        r"\1[REDACTED_TOKEN]",
        "sensitive-url-segment",
        categories,
    )

    was_redacted = bool(categories) or cleaned != trimmed
    was_truncated = False
    if len(cleaned) > max_length:
        cleaned = f"{cleaned[: max_length - 3]}..."
        was_truncated = True

    return TextSanitizationOutcome(
        text=cleaned,
        was_redacted=was_redacted,
        was_truncated=was_truncated,
        categories=tuple(sorted(categories)),
    )


def sanitize_text_for_ai(
    text: str,
    *,
    max_length: int = DEFAULT_MAX_TEXT_LENGTH,
) -> TextSanitizationOutcome:
    """Redact credentials, API keys, JWTs, emails, URL secrets, and local paths cleanly."""
    trimmed = text.strip()
    if not trimmed:
        return TextSanitizationOutcome(
            text="",
            was_redacted=False,
            was_truncated=False,
            categories=(),
        )

    categories: set[str] = set()
    budget_before_trunc = max(max_length * 3, 2000)

    # First sanitize embedded URLs cleanly while preserving optional :line:col stack suffixes.
    def _replace_embedded_url(match: re.Match[str]) -> str:
        raw = match.group(0)
        suffix = ""
        target = raw
        line_col = _STACK_LINE_COL_SUFFIX_PATTERN.match(raw)
        if line_col:
            candidate, candidate_suffix = line_col.group(1), line_col.group(2)
            # Avoid mistaking scheme://host:8080 for line number unless path exists after host.
            if "/" in candidate.split("://", 1)[-1]:
                target = candidate
                suffix = candidate_suffix
        outcome = sanitize_url_for_ai(target, max_length=budget_before_trunc)
        if outcome.was_redacted:
            categories.update(outcome.categories or ("url-query-or-credentials",))
        return f"{outcome.text}{suffix}"

    working = _URL_IN_TEXT_PATTERN.sub(_replace_embedded_url, trimmed)

    # Redact quoted JSON/object secret values BEFORE unquoted token regexes so multi-word
    # values inside quotes are never partially left behind.
    def _replace_quoted_secret(match: re.Match[str]) -> str:
        prefix = match.group(1)
        quote = '"' if match.group(2) is not None else "'"
        return f"{prefix}{quote}[REDACTED]{quote}"

    working = _apply_pattern(
        working,
        _QUOTED_SECRET_PATTERN,
        _replace_quoted_secret,
        "credential-or-bearer",
        categories,
    )

    # Reuse deterministic backend credential & Bearer sanitizer.
    base_redacted = redact_sensitive_text(working, max_length=budget_before_trunc)
    if base_redacted != working:
        categories.add("credential-or-bearer")
    working = base_redacted
    working = _apply_pattern(
        working,
        _EXTENDED_ASSIGNMENT_PATTERN,
        r"\1\2[REDACTED]",
        "credential-or-bearer",
        categories,
    )
    working = _apply_pattern(
        working, _BASIC_AUTH_PATTERN, "Basic [REDACTED]", "credential-or-bearer", categories
    )
    working = _apply_pattern(working, _JWT_PATTERN, "[REDACTED_JWT]", "jwt", categories)
    working = _apply_pattern(
        working, _PREFIXED_API_KEY_PATTERN, "[REDACTED_API_KEY]", "api-key", categories
    )
    working = _apply_pattern(
        working, _EMAIL_PATTERN, "[REDACTED_EMAIL]", "email", categories
    )
    working = _apply_pattern(
        working, _USER_HOME_PATH_PATTERN, "[REDACTED_USER_PATH]", "local-path", categories
    )
    working = _apply_pattern(
        working, _PRIVATE_LOCAL_DIR_PATTERN, "[REDACTED_LOCAL_PATH]", "local-path", categories
    )

    working = working.strip()
    was_redacted = bool(categories) or working != trimmed
    was_truncated = False
    if len(working) > max_length:
        working = f"{working[: max_length - 3]}..."
        was_truncated = True

    return TextSanitizationOutcome(
        text=working,
        was_redacted=was_redacted,
        was_truncated=was_truncated,
        categories=tuple(sorted(categories)),
    )


def sanitize_stack_trace_for_ai(
    stack: str,
    *,
    max_length: int = DEFAULT_MAX_STACK_TRACE_LENGTH,
) -> TextSanitizationOutcome:
    """Sanitize a JavaScript stack trace preserving safe frames and bounding total length on line boundaries."""
    trimmed = stack.strip()
    if not trimmed:
        return TextSanitizationOutcome(
            text="",
            was_redacted=False,
            was_truncated=False,
            categories=(),
        )

    categories: set[str] = set()
    was_redacted = False
    cleaned_lines: list[str] = []

    for line in trimmed.splitlines():
        outcome = sanitize_text_for_ai(line, max_length=max(max_length, 1000))
        cleaned_lines.append(outcome.text)
        if outcome.was_redacted:
            was_redacted = True
            categories.update(outcome.categories)

    joined = "\n".join(cleaned_lines).strip()
    was_truncated = False
    if len(joined) > max_length:
        was_truncated = True
        suffix = "\n... [truncated]"
        budget = max_length - len(suffix)
        if budget <= 20:
            joined = f"{joined[: max_length - 3]}..."
        else:
            lines_kept: list[str] = []
            used = 0
            for line in cleaned_lines:
                line_cost = len(line) + (1 if lines_kept else 0)
                if used + line_cost > budget:
                    break
                lines_kept.append(line)
                used += line_cost
            if lines_kept:
                joined = "\n".join(lines_kept) + suffix
            else:
                joined = f"{joined[: max_length - 3]}..."

    return TextSanitizationOutcome(
        text=joined,
        was_redacted=was_redacted,
        was_truncated=was_truncated,
        categories=tuple(sorted(categories)),
    )


def _json_default(value: object) -> object:
    if isinstance(value, BaseModel):
        return value.model_dump(by_alias=True, mode="json")
    if isinstance(value, tuple):
        return list(value)
    return str(value)


def measure_serialized_context_bytes(context: Any) -> int:
    """Measure UTF-8 JSON serialized byte size of a sanitized AI context structure."""
    serialized = json.dumps(
        context,
        default=_json_default,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return len(serialized.encode("utf-8"))


__all__ = [
    "AIContextLimits",
    "ContextTruncationMetadata",
    "DEFAULT_MAX_EVIDENCE_ITEMS",
    "DEFAULT_MAX_ISSUE_COUNT",
    "DEFAULT_MAX_RESOURCE_RECORDS",
    "DEFAULT_MAX_STACK_TRACE_LENGTH",
    "DEFAULT_MAX_TEXT_LENGTH",
    "DEFAULT_MAX_TOTAL_CONTEXT_BYTES",
    "TextSanitizationOutcome",
    "measure_serialized_context_bytes",
    "sanitize_stack_trace_for_ai",
    "sanitize_text_for_ai",
    "sanitize_url_for_ai",
]
