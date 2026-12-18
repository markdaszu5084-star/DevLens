import {
  normalizeNetworkResourceType,
  sanitizeErrorText,
  sanitizeNetworkErrorReason,
  sanitizeNetworkUrl,
  type NetworkCollectorEvent,
} from "../shared/messaging";
import type {
  Issue,
  IssueCategory,
  NetworkFailureSubtype,
  NetworkIssueMetadata,
  NetworkRequest,
} from "../shared/types";

interface StatusDescriptor {
  title: string;
  explanation: string;
}

const SPECIFIC_STATUS_DESCRIPTORS: Readonly<Record<number, StatusDescriptor>> = {
  401: {
    title: "HTTP 401 Authentication Error",
    explanation:
      "authentication credentials are missing, expired, or invalid.",
  },
  403: {
    title: "HTTP 403 Permission Error",
    explanation:
      "access to the requested resource is forbidden due to insufficient permissions.",
  },
  404: {
    title: "HTTP 404 Resource Not Found",
    explanation: "the requested endpoint or resource was not found.",
  },
  429: {
    title: "HTTP 429 Rate Limit Exceeded",
    explanation:
      "too many requests were sent and the client was rate-limited.",
  },
  502: {
    title: "HTTP 502 Bad Gateway",
    explanation:
      "a gateway or proxy received an invalid response from an upstream server.",
  },
  503: {
    title: "HTTP 503 Service Unavailable",
    explanation:
      "the target service is temporarily unavailable or overloaded.",
  },
};

const NETWORK_FAILURE_EVIDENCE_PATTERN =
  /\b(?:net::ERR_[A-Z0-9_]+|ERR_(?:NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|CONNECTION_TIMED_OUT|TIMED_OUT|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NETWORK_CHANGED|SSL_[A-Z0-9_]+|CERT_[A-Z0-9_]+|PROXY_[A-Z0-9_]+|TUNNEL_[A-Z0-9_]+|FAILED)|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|DNS_PROBE_[A-Z0-9_]+)\b/i;

const DNS_FAILURE_PATTERN =
  /\b(?:ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ENOTFOUND|DNS_PROBE_[A-Z0-9_]+)\b/i;

const TIMEOUT_FAILURE_PATTERN =
  /\b(?:ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ETIMEDOUT)\b/i;

const CONNECTION_REFUSED_RESET_PATTERN =
  /\b(?:ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_ABORTED|ECONNREFUSED|ECONNRESET)\b/i;

const MAX_METHOD_LENGTH = 24;
const MAX_STATUS_TEXT_LENGTH = 120;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeMethod(rawMethod: unknown): string {
  if (typeof rawMethod !== "string") {
    return "GET";
  }

  const trimmed = sanitizeErrorText(rawMethod, MAX_METHOD_LENGTH)
    .toUpperCase()
    .replace(/\s+/g, "");
  return trimmed || "GET";
}

function normalizeTimestamp(rawTimestamp: unknown): number {
  if (
    typeof rawTimestamp === "number" &&
    Number.isFinite(rawTimestamp) &&
    rawTimestamp > 0
  ) {
    return rawTimestamp;
  }
  return Date.now();
}

function normalizeDuration(rawDuration: unknown): number | undefined {
  if (
    typeof rawDuration === "number" &&
    Number.isFinite(rawDuration) &&
    rawDuration >= 0
  ) {
    return Math.round(rawDuration);
  }
  return undefined;
}

function normalizeStatusText(rawStatusText: unknown): string | undefined {
  if (typeof rawStatusText !== "string") {
    return undefined;
  }

  const sanitized = sanitizeErrorText(rawStatusText, MAX_STATUS_TEXT_LENGTH);
  return sanitized || undefined;
}

function normalizeHttpStatusCode(
  rawStatusCode: unknown,
  rawHasStatusCode: unknown
): number | undefined {
  if (rawHasStatusCode === false) {
    return undefined;
  }

  if (
    typeof rawStatusCode !== "number" ||
    !Number.isFinite(rawStatusCode) ||
    !Number.isInteger(rawStatusCode) ||
    rawStatusCode <= 0
  ) {
    return undefined;
  }

  return rawStatusCode;
}

function normalizeErrorReason(rawErrorReason: unknown): string | undefined {
  if (typeof rawErrorReason !== "string") {
    return undefined;
  }

  const sanitized = sanitizeNetworkErrorReason(rawErrorReason);
  return sanitized || undefined;
}

function hasReliableNetworkFailureEvidence(
  confirmedFailure: unknown,
  errorReason?: string,
  statusText?: string
): boolean {
  if (confirmedFailure === true) {
    return true;
  }

  // Respect explicit collector confirmation denial even when status is 0.
  if (confirmedFailure === false) {
    return false;
  }

  return Boolean(
    (errorReason && NETWORK_FAILURE_EVIDENCE_PATTERN.test(errorReason)) ||
      (statusText && NETWORK_FAILURE_EVIDENCE_PATTERN.test(statusText))
  );
}

/**
 * Classifies a confirmed network failure into a concrete failure subtype when
 * supported by browser error evidence, or falls back to "other-network-failure".
 */
export function classifyNetworkFailureSubtype(
  errorReason?: string,
  statusText?: string
): NetworkFailureSubtype {
  const evidence = [errorReason ?? "", statusText ?? ""]
    .filter(Boolean)
    .join(" ");

  if (evidence && DNS_FAILURE_PATTERN.test(evidence)) {
    return "dns-resolution";
  }

  if (evidence && TIMEOUT_FAILURE_PATTERN.test(evidence)) {
    return "connection-timeout";
  }

  if (evidence && CONNECTION_REFUSED_RESET_PATTERN.test(evidence)) {
    return "connection-refused-or-reset";
  }

  return "other-network-failure";
}

function resolveNetworkFailureDescriptor(
  subtype: NetworkFailureSubtype
): StatusDescriptor {
  switch (subtype) {
    case "dns-resolution":
      return {
        title: "Network DNS Failure",
        explanation: "due to a DNS resolution failure",
      };
    case "connection-timeout":
      return {
        title: "Network Connection Timeout",
        explanation: "because the network connection timed out",
      };
    case "connection-refused-or-reset":
      return {
        title: "Network Connection Failure",
        explanation: "because the connection was refused or reset",
      };
    case "other-network-failure":
      return {
        title: "Network Request Failure",
        explanation: "due to a confirmed network failure",
      };
  }
}

function resolveHttpErrorDescriptor(
  statusCode: number,
  category: Extract<IssueCategory, "client-error" | "server-error">
): StatusDescriptor {
  if (statusCode in SPECIFIC_STATUS_DESCRIPTORS) {
    return SPECIFIC_STATUS_DESCRIPTORS[statusCode];
  }

  if (category === "client-error") {
    return {
      title: `HTTP ${statusCode} Client Error`,
      explanation: "the server rejected the request as a client error.",
    };
  }

  return {
    title: `HTTP ${statusCode} Server Error`,
    explanation: "the server encountered an error while processing the request.",
  };
}

function buildMetadata(
  request: Partial<NetworkRequest>,
  requestId: string,
  url: string,
  method: string,
  statusCode: number | undefined,
  statusText: string | undefined,
  failureSubtype?: NetworkFailureSubtype,
  errorReason?: string
): NetworkIssueMetadata {
  return {
    kind: "network",
    requestId,
    url,
    method,
    statusCode,
    statusText,
    resourceType: normalizeNetworkResourceType(
      typeof request.resourceType === "string"
        ? request.resourceType
        : undefined
    ),
    duration: normalizeDuration(request.duration),
    ...(failureSubtype ? { failureSubtype } : {}),
    ...(errorReason ? { errorReason } : {}),
  };
}

/**
 * Deterministically classifies a single NetworkRequest (including partial or
 * malformed inputs) into a unified Issue record, or returns null when the
 * request is not a confirmed failure or HTTP error.
 *
 * Note:
 * - HTTP 1xx/2xx and 3xx redirects are not classified as failures.
 * - Status 0 without reliable failure evidence is not classified as a failure.
 * - `request.success` is never trusted over actual HTTP status or failure evidence.
 * - Severity scoring, deduplication, and recommendation generation are
 *   intentionally excluded in Stage 5.3.
 */
export function classifyNetworkRequest(
  request: Partial<NetworkRequest>
): Issue | null {
  if (!isPlainObject(request)) {
    return null;
  }

  const statusCode = normalizeHttpStatusCode(
    request.statusCode,
    request.hasStatusCode
  );
  const statusText = normalizeStatusText(request.statusText);
  const errorReason = normalizeErrorReason(request.errorReason);
  const isClientError =
    statusCode !== undefined && statusCode >= 400 && statusCode < 500;
  const isServerError =
    statusCode !== undefined && statusCode >= 500 && statusCode < 600;
  const isConfirmedNetworkFailure =
    !isClientError &&
    !isServerError &&
    hasReliableNetworkFailureEvidence(
      request.confirmedFailure,
      errorReason,
      statusText
    );

  if (!isClientError && !isServerError && !isConfirmedNetworkFailure) {
    return null;
  }

  const timestamp = normalizeTimestamp(request.timestamp);
  const requestId =
    typeof request.id === "string" && request.id.trim()
      ? request.id.trim()
      : `req-${timestamp}`;
  const sanitizedUrl =
    typeof request.url === "string"
      ? sanitizeNetworkUrl(request.url) || "unknown"
      : "unknown";
  const method = normalizeMethod(request.method);

  let category: IssueCategory;
  let title: string;
  let message: string;
  let failureSubtype: NetworkFailureSubtype | undefined;

  if (isClientError || isServerError) {
    category = isClientError ? "client-error" : "server-error";
    const descriptor = resolveHttpErrorDescriptor(statusCode, category);
    const statusSuffix = statusText ? ` (${statusText})` : "";

    title = descriptor.title;
    message = `${method} ${sanitizedUrl} failed with HTTP ${statusCode}${statusSuffix}: ${descriptor.explanation}`;
  } else {
    category = "network-failure";
    failureSubtype = classifyNetworkFailureSubtype(errorReason, statusText);
    const descriptor = resolveNetworkFailureDescriptor(failureSubtype);
    const failureDetail =
      errorReason ??
      (statusText && statusText.toLowerCase() !== "failed"
        ? statusText
        : undefined);
    const detailSuffix = failureDetail ? ` (${failureDetail})` : "";

    title = descriptor.title;
    message = `${method} ${sanitizedUrl} failed before receiving an HTTP response ${descriptor.explanation}${detailSuffix}.`;
  }

  return {
    id: `net-issue-${requestId}`,
    source: "network",
    category,
    title,
    message,
    severity: "medium",
    timestamp,
    status: "pending",
    occurrenceCount: 1,
    metadata: buildMetadata(
      request,
      requestId,
      sanitizedUrl,
      method,
      statusCode,
      statusText,
      failureSubtype,
      errorReason
    ),
  };
}

/**
 * Classifies a list of NetworkRequest items into unified Issue records without
 * deduplication.
 */
export function classifyNetworkRequests(
  requests: readonly Partial<NetworkRequest>[]
): Issue[] {
  if (!Array.isArray(requests)) {
    return [];
  }

  const issues: Issue[] = [];
  for (const request of requests) {
    const issue = classifyNetworkRequest(request);
    if (issue) {
      issues.push(issue);
    }
  }
  return issues;
}

/**
 * Converts a NetworkCollectorEvent (captured request or snapshot) into unified
 * Issue records.
 */
export function classifyNetworkCollectorEvent(
  event: NetworkCollectorEvent
): Issue[] {
  if (!isPlainObject(event)) {
    return [];
  }

  if (event.type === "NETWORK_COLLECTOR_CAPTURED") {
    const issue = classifyNetworkRequest(event.request);
    return issue ? [issue] : [];
  }

  if (
    event.type === "NETWORK_COLLECTOR_SNAPSHOT" &&
    isPlainObject(event.snapshot) &&
    Array.isArray(event.snapshot.requests)
  ) {
    return classifyNetworkRequests(event.snapshot.requests);
  }

  return [];
}

/**
 * Converts a sequence of NetworkCollectorEvent items into unified Issue records.
 */
export function classifyNetworkCollectorEvents(
  events: readonly NetworkCollectorEvent[]
): Issue[] {
  if (!Array.isArray(events)) {
    return [];
  }

  return events.flatMap(classifyNetworkCollectorEvent);
}
