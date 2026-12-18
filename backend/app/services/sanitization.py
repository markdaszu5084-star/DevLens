"""Defense-in-depth URL and text sanitization matching extension/src/shared/messaging.ts."""

from __future__ import annotations

import re
from urllib.parse import urlsplit, urlunsplit

MAX_URL_LENGTH = 500
MAX_TEXT_LENGTH = 1000

_BEARER_TOKEN_PATTERN = re.compile(
    r"\bBearer\s+[A-Za-z0-9\-._~+/]+=*",
    re.IGNORECASE,
)
_SENSITIVE_ASSIGNMENT_PATTERN = re.compile(
    r"\b(password|passwd|pwd|token|access_token|refresh_token|id_token|api_key|apikey|secret|cookie|sessionid|auth)"
    r"\s*([=:])\s*([^\s,;]+)",
    re.IGNORECASE,
)


def sanitize_url(raw_url: str, max_length: int = MAX_URL_LENGTH) -> str:
    """Strip URL credentials, query parameters, and fragments; return clean origin + path."""
    trimmed = raw_url.strip()
    if not trimmed:
        return ""

    try:
        parts = urlsplit(trimmed)
        if parts.scheme and parts.netloc:
            hostname = parts.hostname or ""
            netloc = f"{hostname}:{parts.port}" if parts.port is not None else hostname
            cleaned = urlunsplit((parts.scheme, netloc, parts.path, "", ""))
            return cleaned[:max_length]
    except ValueError:
        pass

    without_query_or_hash = trimmed.split("?", 1)[0].split("#", 1)[0]
    return without_query_or_hash[:max_length]


def redact_sensitive_text(text: str, max_length: int = MAX_TEXT_LENGTH) -> str:
    """Redact common bearer tokens and credential assignments from diagnostic strings."""
    redacted = _BEARER_TOKEN_PATTERN.sub("Bearer [REDACTED]", text)
    redacted = _SENSITIVE_ASSIGNMENT_PATTERN.sub(r"\1\2[REDACTED]", redacted).strip()
    if len(redacted) <= max_length:
        return redacted
    return f"{redacted[: max_length - 3]}..."
