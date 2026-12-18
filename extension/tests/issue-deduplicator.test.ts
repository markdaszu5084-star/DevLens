import { describe, expect, it } from "vitest";
import { classifyJavaScriptErrors } from "../src/analysis/error-classifier.ts";
import {
  buildIssueFingerprint,
  deduplicateIssues,
  mergeIssueOccurrence,
} from "../src/analysis/issue-deduplicator.ts";
import { classifyNetworkRequests } from "../src/analysis/network-classifier.ts";
import {
  prioritizeIssues,
  scoreIssueSeverity,
} from "../src/analysis/severity-scorer.ts";
import type {
  Issue,
  JavaScriptErrorRecord,
  NetworkRequest,
} from "../src/shared/types.ts";

function makeJsRecord(
  overrides: Partial<JavaScriptErrorRecord> = {}
): JavaScriptErrorRecord {
  return {
    id: "err-1",
    fingerprint: "raw-fp-1",
    message: "Cannot read properties of undefined (reading 'id')",
    errorType: "TypeError",
    source: "uncaught-error",
    filename: "https://app.example.com/bundle.js",
    lineNumber: 24,
    columnNumber: 9,
    stack: "TypeError: Cannot read properties of undefined\n    at bundle.js:24:9",
    timestamp: 1700000001000,
    lastSeenAt: 1700000001000,
    occurrenceCount: 1,
    severity: "High",
    status: "Pending",
    ...overrides,
  };
}

function makeNetworkRequest(
  overrides: Partial<NetworkRequest> = {}
): NetworkRequest {
  return {
    id: "net-1",
    url: "https://api.example.com/orders",
    method: "GET",
    statusCode: 500,
    statusText: "Internal Server Error",
    resourceType: "fetch",
    duration: 40,
    timestamp: 1700000001000,
    success: false,
    hasStatusCode: true,
    confirmedFailure: false,
    ...overrides,
  };
}

describe("issue-deduplicator", () => {
  it("groups the same JavaScript error repeated 5 times into one issue with occurrenceCount 5 and accurate severity", () => {
    const records = Array.from({ length: 5 }, (_, index) =>
      makeJsRecord({
        id: `err-${index + 1}`,
        timestamp: 1700000001000 + index * 1000,
        lastSeenAt: 1700000001000 + index * 1000,
        occurrenceCount: 1,
      })
    );

    const classified = classifyJavaScriptErrors(records);
    const deduplicated = deduplicateIssues(classified);
    const scored = prioritizeIssues(deduplicated);

    expect(scored).toHaveLength(1);
    const grouped = scored[0]!;
    expect(grouped.occurrenceCount).toBe(5);
    expect(grouped.firstSeen).toBe(1700000001000);
    expect(grouped.timestamp).toBe(1700000001000);
    expect(grouped.lastSeen).toBe(1700000005000);
    expect(grouped.fingerprint).toBeTruthy();
    expect(grouped.severity).toBe("critical");
    expect(scoreIssueSeverity(grouped).priorityRank).toBe(1);
  });

  it("groups the same HTTP 500 request repeated 5 times into one issue with occurrenceCount 5 and accurate severity", () => {
    const requests = Array.from({ length: 5 }, (_, index) =>
      makeNetworkRequest({
        id: `net-${index + 1}`,
        timestamp: 1700000010000 + index * 2000,
        duration: 20 + index * 10,
      })
    );

    const classified = classifyNetworkRequests(requests);
    const deduplicated = deduplicateIssues(classified);
    const scored = prioritizeIssues(deduplicated);

    expect(scored).toHaveLength(1);
    const grouped = scored[0]!;
    expect(grouped.source).toBe("network");
    expect(grouped.category).toBe("server-error");
    expect(grouped.occurrenceCount).toBe(5);
    expect(grouped.firstSeen).toBe(1700000010000);
    expect(grouped.timestamp).toBe(1700000010000);
    expect(grouped.lastSeen).toBe(1700000018000);
    // 5 repeated HTTP 500 fetch errors escalate from High (1x) to Critical (5x) per Stage 5.4 rules
    expect(grouped.severity).toBe("critical");
    expect(scoreIssueSeverity(grouped).priorityScore).toBeGreaterThanOrEqual(85);
  });

  it("keeps different HTTP status codes and HTTP methods as separate issues", () => {
    const requests = [
      makeNetworkRequest({ id: "r-404", statusCode: 404, statusText: "Not Found" }),
      makeNetworkRequest({ id: "r-500", statusCode: 500, statusText: "Internal Server Error" }),
      makeNetworkRequest({ id: "r-502", statusCode: 502, statusText: "Bad Gateway" }),
      makeNetworkRequest({
        id: "r-post-500",
        method: "POST",
        statusCode: 500,
        statusText: "Internal Server Error",
      }),
    ];

    const deduplicated = deduplicateIssues(classifyNetworkRequests(requests));
    const scored = prioritizeIssues(deduplicated);

    expect(scored).toHaveLength(4);
    expect(scored.every((issue) => issue.occurrenceCount === 1)).toBe(true);
    const statuses = scored.map((issue) =>
      issue.metadata?.kind === "network"
        ? `${issue.metadata.method}:${issue.metadata.statusCode}`
        : ""
    );
    expect(statuses).toContain("GET:500");
    expect(statuses).toContain("POST:500");
    expect(statuses).toContain("GET:502");
    expect(statuses).toContain("GET:404");
  });

  it("keeps different JavaScript error messages as separate issues", () => {
    const records = [
      makeJsRecord({
        id: "js-1",
        message: "Cannot read properties of undefined (reading 'id')",
      }),
      makeJsRecord({
        id: "js-2",
        message: "Cannot read properties of null (reading 'name')",
      }),
      makeJsRecord({
        id: "js-3",
        errorType: "ReferenceError",
        message: "userSession is not defined",
      }),
    ];

    const deduplicated = deduplicateIssues(classifyJavaScriptErrors(records));
    expect(deduplicated).toHaveLength(3);
  });

  it("sanitizes URLs and script filenames before fingerprinting so query tokens do not split groups or leak secrets", () => {
    const requests = [
      makeNetworkRequest({
        id: "net-q1",
        url: "https://alice:topsecret@api.example.com/v1/profile?token=abc123&attempt=1#top",
        statusCode: 401,
        statusText: "Unauthorized",
        timestamp: 1000,
      }),
      makeNetworkRequest({
        id: "net-q2",
        url: "https://bob:othersecret@api.example.com/v1/profile?token=xyz999&attempt=2#bottom",
        statusCode: 401,
        statusText: "Unauthorized",
        timestamp: 5000,
      }),
    ];

    const deduplicated = deduplicateIssues(classifyNetworkRequests(requests));
    expect(deduplicated).toHaveLength(1);
    const grouped = deduplicated[0]!;
    expect(grouped.occurrenceCount).toBe(2);
    expect(grouped.fingerprint).not.toMatch(/topsecret|othersecret|abc123|xyz999|attempt/);
    expect(grouped.fingerprint).toContain("https://api.example.com/v1/profile");

    const jsWithQuery = classifyJavaScriptErrors([
      makeJsRecord({
        id: "js-q1",
        filename: "https://cdn.example.com/app.js?v=1&token=secretA#line",
        timestamp: 2000,
        lastSeenAt: 2000,
      }),
      makeJsRecord({
        id: "js-q2",
        filename: "https://cdn.example.com/app.js?v=2&token=secretB#other",
        timestamp: 4000,
        lastSeenAt: 4000,
      }),
    ]);
    const jsGrouped = deduplicateIssues(jsWithQuery);
    expect(jsGrouped).toHaveLength(1);
    expect(jsGrouped[0]?.occurrenceCount).toBe(2);
    expect(jsGrouped[0]?.fingerprint).not.toMatch(/secretA|secretB|v=1|v=2/);
  });

  it("preserves firstSeen and lastSeen even when occurrences arrive newest-first", () => {
    const newestFirst = classifyNetworkRequests([
      makeNetworkRequest({ id: "n-3", timestamp: 9000 }),
      makeNetworkRequest({ id: "n-2", timestamp: 5000 }),
      makeNetworkRequest({ id: "n-1", timestamp: 1000 }),
    ]);

    const grouped = deduplicateIssues(newestFirst);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.firstSeen).toBe(1000);
    expect(grouped[0]?.timestamp).toBe(1000);
    expect(grouped[0]?.lastSeen).toBe(9000);
    expect(grouped[0]?.occurrenceCount).toBe(3);
  });

  it("keeps distinct network-failure subtypes separate and handles malformed inputs safely", () => {
    const failures = classifyNetworkRequests([
      makeNetworkRequest({
        id: "f-dns",
        statusCode: 0,
        statusText: "net::ERR_NAME_NOT_RESOLVED",
        hasStatusCode: false,
        confirmedFailure: true,
      }),
      makeNetworkRequest({
        id: "f-refused",
        statusCode: 0,
        statusText: "net::ERR_CONNECTION_REFUSED",
        hasStatusCode: false,
        confirmedFailure: true,
      }),
    ]);

    const groupedFailures = deduplicateIssues(failures);
    expect(groupedFailures).toHaveLength(2);

    expect(deduplicateIssues(null as unknown as Issue[])).toEqual([]);

    const malformedA: Issue = {
      id: "m-1",
      source: "network",
      category: "server-error",
      title: "HTTP 500 Server Error",
      message: "Failed",
      severity: "medium",
      timestamp: 1000,
      status: "pending",
      occurrenceCount: Number.NaN,
    };
    const malformedB: Issue = {
      ...malformedA,
      id: "m-2",
      timestamp: 2000,
      occurrenceCount: -3,
    };
    const merged = mergeIssueOccurrence(malformedA, malformedB);
    expect(merged.occurrenceCount).toBe(2);
    expect(merged.firstSeen).toBe(1000);
    expect(merged.lastSeen).toBe(2000);
    expect(buildIssueFingerprint({ source: "network" })).toContain("net|");
  });
});
