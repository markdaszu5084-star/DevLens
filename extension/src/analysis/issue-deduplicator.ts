import {
  normalizeNetworkResourceType,
  sanitizeErrorText,
  sanitizeFilename,
  sanitizeNetworkUrl,
} from "../shared/messaging";
import type { Issue } from "../shared/types";

const NETWORK_FAILURE_TOKEN_PATTERN =
  /\b(net::ERR_[A-Z0-9_]+|ERR_[A-Z0-9_]+|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|DNS_PROBE_[A-Z0-9_]+)\b/i;

function isValidTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeOccurrenceCount(value: unknown): number {
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 1
  ) {
    return value;
  }
  return 1;
}

function resolveFirstSeen(issue: Partial<Issue>): number {
  const candidates: number[] = [];
  if (isValidTimestamp(issue.firstSeen)) {
    candidates.push(issue.firstSeen);
  }
  if (
    issue.metadata?.kind === "javascript" &&
    isValidTimestamp(issue.metadata.firstSeenAt)
  ) {
    candidates.push(issue.metadata.firstSeenAt);
  }
  if (isValidTimestamp(issue.timestamp)) {
    candidates.push(issue.timestamp);
  }

  return candidates.length > 0 ? Math.min(...candidates) : Date.now();
}

function resolveLastSeen(issue: Partial<Issue>, firstSeen: number): number {
  const candidates: number[] = [firstSeen];
  if (isValidTimestamp(issue.lastSeen)) {
    candidates.push(issue.lastSeen);
  }
  if (
    issue.metadata?.kind === "javascript" &&
    isValidTimestamp(issue.metadata.lastSeenAt)
  ) {
    candidates.push(issue.metadata.lastSeenAt);
  }
  if (isValidTimestamp(issue.timestamp)) {
    candidates.push(issue.timestamp);
  }

  return Math.max(...candidates);
}

function resolveNetworkFailureKey(
  failureSubtype?: string,
  errorReason?: string,
  statusText?: string
): string {
  const detail = [errorReason ?? "", statusText ?? ""].filter(Boolean).join(" ");
  if (detail.trim()) {
    const sanitized = sanitizeErrorText(detail, 120);
    const tokenMatch = NETWORK_FAILURE_TOKEN_PATTERN.exec(sanitized);
    if (tokenMatch?.[1]) {
      return failureSubtype
        ? `${failureSubtype}:${tokenMatch[1].toUpperCase()}`
        : tokenMatch[1].toUpperCase();
    }

    const normalized = sanitized.toLowerCase();
    if (normalized && normalized !== "failed") {
      return failureSubtype ? `${failureSubtype}:${normalized}` : normalized;
    }
  }

  return failureSubtype || "generic";
}

/**
 * Generates a deterministic, sanitized fingerprint for a unified Issue so
 * repeated occurrences of the same underlying problem group together without
 * leaking sensitive URL query parameters or credentials.
 */
export function buildIssueFingerprint(issue: Partial<Issue>): string {
  if (issue.source === "javascript") {
    const category =
      issue.category === "unhandled-rejection"
        ? "unhandled-rejection"
        : "runtime-error";
    const meta =
      issue.metadata?.kind === "javascript" ? issue.metadata : undefined;
    const errorType =
      typeof meta?.errorType === "string"
        ? sanitizeErrorText(meta.errorType, 80)
        : "";
    const message = sanitizeErrorText(
      typeof issue.message === "string" ? issue.message : "",
      300
    );
    const filename =
      typeof meta?.filename === "string" ? sanitizeFilename(meta.filename) : "";
    const lineNumber =
      typeof meta?.lineNumber === "number" &&
      Number.isFinite(meta.lineNumber) &&
      meta.lineNumber > 0
        ? String(Math.trunc(meta.lineNumber))
        : "";
    const columnNumber =
      typeof meta?.columnNumber === "number" &&
      Number.isFinite(meta.columnNumber) &&
      meta.columnNumber > 0
        ? String(Math.trunc(meta.columnNumber))
        : "";

    return [
      "js",
      category,
      errorType,
      message,
      filename,
      lineNumber,
      columnNumber,
    ].join("|");
  }

  if (issue.source === "network") {
    const category = issue.category ?? "network-failure";
    const meta = issue.metadata?.kind === "network" ? issue.metadata : undefined;

    if (!meta) {
      return [
        "net",
        category,
        sanitizeErrorText(typeof issue.title === "string" ? issue.title : "", 120),
        sanitizeErrorText(
          typeof issue.message === "string" ? issue.message : "",
          200
        ),
        typeof issue.id === "string" ? issue.id : "",
      ].join("|");
    }

    const method =
      typeof meta.method === "string" && meta.method.trim()
        ? meta.method.trim().toUpperCase()
        : "GET";
    const sanitizedUrl =
      typeof meta.url === "string"
        ? sanitizeNetworkUrl(meta.url) || "unknown"
        : "unknown";
    const statusKey =
      typeof meta.statusCode === "number" &&
      Number.isFinite(meta.statusCode) &&
      meta.statusCode > 0
        ? String(Math.trunc(meta.statusCode))
        : "none";
    const resourceType = normalizeNetworkResourceType(
      typeof meta.resourceType === "string" ? meta.resourceType : undefined
    );
    const failureKey =
      category === "network-failure"
        ? resolveNetworkFailureKey(
            meta.failureSubtype,
            meta.errorReason,
            meta.statusText
          )
        : "";
    const unknownUrlDiscriminator =
      sanitizedUrl === "unknown" ? meta.requestId : "";

    return [
      "net",
      category,
      method,
      sanitizedUrl,
      statusKey,
      resourceType,
      failureKey,
      unknownUrlDiscriminator,
    ].join("|");
  }

  return [
    "other",
    issue.source ?? "unknown",
    issue.category ?? "unknown",
    sanitizeErrorText(typeof issue.title === "string" ? issue.title : "", 120),
    sanitizeErrorText(
      typeof issue.message === "string" ? issue.message : "",
      200
    ),
  ].join("|");
}

function syncIssueTimestamps(
  issue: Issue,
  fingerprint: string,
  firstSeen: number,
  lastSeen: number,
  occurrenceCount: number
): Issue {
  const metadata =
    issue.metadata?.kind === "javascript"
      ? {
          ...issue.metadata,
          firstSeenAt: firstSeen,
          lastSeenAt: lastSeen,
        }
      : issue.metadata;

  return {
    ...issue,
    fingerprint,
    timestamp: firstSeen,
    firstSeen,
    lastSeen,
    occurrenceCount,
    metadata,
  };
}

/**
 * Merges a new Issue occurrence into an existing grouped Issue, preserving
 * firstSeen, advancing lastSeen, and incrementing occurrenceCount.
 */
export function mergeIssueOccurrence(
  existing: Issue,
  incoming: Issue,
  fingerprint = existing.fingerprint ?? buildIssueFingerprint(existing)
): Issue {
  const existingFirst = resolveFirstSeen(existing);
  const existingLast = resolveLastSeen(existing, existingFirst);
  const incomingFirst = resolveFirstSeen(incoming);
  const incomingLast = resolveLastSeen(incoming, incomingFirst);

  const firstSeen = Math.min(existingFirst, incomingFirst);
  const lastSeen = Math.max(existingLast, incomingLast);
  const occurrenceCount =
    normalizeOccurrenceCount(existing.occurrenceCount) +
    normalizeOccurrenceCount(incoming.occurrenceCount);

  // Pick the earliest occurrence as the canonical representative so merging is
  // independent of input array order (e.g., newest-first UI lists).
  const representative = incomingFirst < existingFirst ? incoming : existing;

  return syncIssueTimestamps(
    representative,
    fingerprint,
    firstSeen,
    lastSeen,
    occurrenceCount
  );
}

/**
 * Deterministically groups repeated Issue occurrences by fingerprint, preserving
 * firstSeen, updating lastSeen, and summing occurrenceCount without mutating
 * input objects.
 */
export function deduplicateIssues(issues: readonly Issue[]): Issue[] {
  if (!Array.isArray(issues)) {
    return [];
  }

  const grouped = new Map<string, Issue>();

  for (const issue of issues) {
    if (!issue || typeof issue !== "object") {
      continue;
    }

    const fingerprint = buildIssueFingerprint(issue);
    const existing = grouped.get(fingerprint);

    if (existing) {
      grouped.set(
        fingerprint,
        mergeIssueOccurrence(existing, issue, fingerprint)
      );
      continue;
    }

    const firstSeen = resolveFirstSeen(issue);
    const lastSeen = resolveLastSeen(issue, firstSeen);
    const occurrenceCount = normalizeOccurrenceCount(issue.occurrenceCount);

    grouped.set(
      fingerprint,
      syncIssueTimestamps(issue, fingerprint, firstSeen, lastSeen, occurrenceCount)
    );
  }

  return Array.from(grouped.values());
}
