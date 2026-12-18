import { describe, expect, it } from "vitest";
import {
  deriveGroupedNetworkIssues,
  deriveUnifiedIssues,
  filterAndSortUnifiedIssues,
  formatIssuePriorityLabel,
  mapUnifiedIssueToIssueItem,
  scoreJavaScriptErrorRecord,
  scoreNetworkRequestIssue,
  summarizeUnifiedIssues,
  toBadgeSeverity,
  toBadgeStatus,
} from "../src/dashboard/utils/issue-presentation.ts";
import type {
  ErrorCollectorSnapshot,
  JavaScriptErrorRecord,
  NetworkCollectorSnapshot,
  NetworkRequest,
} from "../src/shared/types.ts";

function makeErrorRecord(
  overrides: Partial<JavaScriptErrorRecord> = {}
): JavaScriptErrorRecord {
  return {
    id: "err-1",
    fingerprint: "fp-1",
    message: "Cannot read properties of undefined",
    errorType: "TypeError",
    source: "uncaught-error",
    filename: "https://app.example.com/main.js",
    lineNumber: 12,
    columnNumber: 4,
    stack: "TypeError: Cannot read properties of undefined\n    at main.js:12:4",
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
    url: "https://api.example.com/items",
    method: "GET",
    statusCode: 200,
    statusText: "OK",
    resourceType: "fetch",
    duration: 25,
    timestamp: 1700000002000,
    success: true,
    hasStatusCode: true,
    confirmedFailure: false,
    ...overrides,
  };
}

describe("dashboard severity-scoring pipeline", () => {
  it("scores HTTP 404 as Medium and HTTP 500 as High for network issues", () => {
    const issue404 = scoreNetworkRequestIssue(
      makeNetworkRequest({
        id: "net-404",
        url: "https://api.example.com/missing",
        statusCode: 404,
        statusText: "Not Found",
        success: false,
      })
    );
    const issue500 = scoreNetworkRequestIssue(
      makeNetworkRequest({
        id: "net-500",
        url: "https://api.example.com/crash",
        statusCode: 500,
        statusText: "Internal Server Error",
        success: false,
      })
    );
    const issue200 = scoreNetworkRequestIssue(
      makeNetworkRequest({ id: "net-200", statusCode: 200 })
    );

    expect(issue200).toBeNull();
    expect(issue404?.severity).toBe("medium");
    expect(toBadgeSeverity(issue404!.severity)).toBe("Medium");

    expect(issue500?.severity).toBe("high");
    expect(toBadgeSeverity(issue500!.severity)).toBe("High");
  });

  it("scores JavaScript error records via classifyJavaScriptError + severity scorer", () => {
    const criticalJs = scoreJavaScriptErrorRecord(
      makeErrorRecord({
        id: "err-crit",
        errorType: "TypeError",
        occurrenceCount: 4,
      })
    );
    const lowJs = scoreJavaScriptErrorRecord(
      makeErrorRecord({
        id: "err-low",
        errorType: "URIError",
        message: "URI malformed",
        occurrenceCount: 1,
      })
    );
    const unknownJs = scoreJavaScriptErrorRecord(
      makeErrorRecord({
        id: "err-unknown",
        errorType: undefined,
        message: "Script error.",
        filename: undefined,
        stack: undefined,
        occurrenceCount: 1,
      })
    );

    expect(criticalJs.severity).toBe("critical");
    expect(toBadgeSeverity(criticalJs.severity)).toBe("Critical");
    expect(lowJs.severity).toBe("low");
    expect(toBadgeSeverity(lowJs.severity)).toBe("Low");
    expect(unknownJs.severity).toBe("medium");
    expect(toBadgeSeverity(unknownJs.severity)).toBe("Medium");
  });

  it("derives unified, priority-sorted, badge-mapped issues across both collectors", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [
        makeErrorRecord({
          id: "err-crit",
          errorType: "ReferenceError",
          message: "appState is not defined",
          occurrenceCount: 3,
          timestamp: 1000,
          lastSeenAt: 3000,
        }),
        makeErrorRecord({
          id: "err-uri",
          errorType: "URIError",
          message: "URI malformed",
          occurrenceCount: 1,
          timestamp: 4000,
          lastSeenAt: 4000,
        }),
      ],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        makeNetworkRequest({
          id: "net-200",
          statusCode: 200,
          timestamp: 5000,
        }),
        makeNetworkRequest({
          id: "net-404",
          url: "https://api.example.com/missing",
          statusCode: 404,
          statusText: "Not Found",
          success: false,
          timestamp: 6000,
        }),
        makeNetworkRequest({
          id: "net-500",
          url: "https://api.example.com/error",
          statusCode: 500,
          statusText: "Internal Server Error",
          success: false,
          timestamp: 7000,
        }),
      ],
    };

    const unified = deriveUnifiedIssues(errorSnapshot, networkSnapshot);
    expect(unified.map((issue) => [issue.id, issue.severity])).toEqual([
      ["err-crit", "critical"],
      ["net-issue-net-500", "high"],
      ["net-issue-net-404", "medium"],
      ["err-uri", "low"],
    ]);

    const tableItems = unified.map(mapUnifiedIssueToIssueItem);
    expect(tableItems.map((item) => item.severity)).toEqual([
      "Critical",
      "High",
      "Medium",
      "Low",
    ]);
    expect(tableItems[1]?.category).toBe("HTTP 500");
    expect(tableItems[2]?.category).toBe("HTTP 404");
    expect(toBadgeStatus("open")).toBe("Pending");
    expect(toBadgeStatus("resolved")).toBe("Resolved");
  });

  it("groups repeated identical HTTP 500 and JS errors in unified dashboard derivations", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [
        makeErrorRecord({
          id: "err-a",
          filename: "https://app.example.com/main.js?v=1",
          occurrenceCount: 3,
          timestamp: 1000,
          lastSeenAt: 3000,
        }),
        makeErrorRecord({
          id: "err-b",
          filename: "https://app.example.com/main.js?v=2",
          occurrenceCount: 2,
          timestamp: 4000,
          lastSeenAt: 5000,
        }),
      ],
    };

    const repeatedRequests = Array.from({ length: 5 }, (_, index) =>
      makeNetworkRequest({
        id: `net-500-${index + 1}`,
        url: `https://api.example.com/fail?req=${index + 1}`,
        statusCode: 500,
        statusText: "Internal Server Error",
        success: false,
        timestamp: 6000 + index * 1000,
      })
    );

    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: repeatedRequests,
    };

    const groupedNet = deriveGroupedNetworkIssues(repeatedRequests);
    expect(groupedNet).toHaveLength(1);
    expect(groupedNet[0]?.occurrenceCount).toBe(5);
    expect(groupedNet[0]?.severity).toBe("critical");
    expect(groupedNet[0]?.debuggingRecommendation?.fingerprint).toBe(
      groupedNet[0]?.fingerprint
    );
    expect(groupedNet[0]?.recommendation).toBeTruthy();

    const unified = deriveUnifiedIssues(errorSnapshot, networkSnapshot);
    expect(unified).toHaveLength(2);
    expect(unified.every((issue) => issue.occurrenceCount === 5)).toBe(true);
    expect(
      unified.every(
        (issue) =>
          issue.debuggingRecommendation !== undefined &&
          issue.debuggingRecommendation.fingerprint === issue.fingerprint
      )
    ).toBe(true);

    const rows = unified.map(mapUnifiedIssueToIssueItem);
    expect(rows.every((row) => row.description.includes("(5x)"))).toBe(true);
    expect(rows.every((row) => row.occurrenceCount === 5)).toBe(true);
    expect(rows.every((row) => Boolean(row.priority))).toBe(true);
  });

  it("summarizes, filters by source/severity/search, and sorts by priority or recency", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [
        makeErrorRecord({
          id: "err-crit",
          errorType: "TypeError",
          message: "Cannot read properties of undefined (reading 'render')",
          occurrenceCount: 4,
          timestamp: 1000,
          lastSeenAt: 3000,
        }),
        makeErrorRecord({
          id: "err-uri",
          errorType: "URIError",
          message: "URI malformed",
          occurrenceCount: 1,
          timestamp: 8000,
          lastSeenAt: 8000,
        }),
      ],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        makeNetworkRequest({
          id: "net-404",
          url: "https://api.example.com/users/missing",
          statusCode: 404,
          statusText: "Not Found",
          success: false,
          timestamp: 5000,
        }),
        makeNetworkRequest({
          id: "net-500",
          url: "https://api.example.com/checkout",
          method: "POST",
          statusCode: 500,
          statusText: "Internal Server Error",
          success: false,
          timestamp: 4000,
        }),
      ],
    };

    const unified = deriveUnifiedIssues(errorSnapshot, networkSnapshot);
    const summary = summarizeUnifiedIssues(unified);
    expect(summary.totalIssues).toBe(4);
    expect(summary.jsIssueCount).toBe(2);
    expect(summary.networkIssueCount).toBe(2);
    expect(summary.severityDistribution).toEqual({
      critical: 1,
      high: 1,
      medium: 1,
      low: 1,
    });
    expect(summary.criticalAndHighIssues).toHaveLength(2);

    const networkOnly = filterAndSortUnifiedIssues(unified, {
      searchQuery: "",
      source: "network",
      severity: "all",
      sortBy: "priority",
    });
    expect(networkOnly).toHaveLength(2);
    expect(networkOnly.map((item) => item.severity)).toEqual([
      "high",
      "medium",
    ]);

    const search404 = filterAndSortUnifiedIssues(unified, {
      searchQuery: "404",
      source: "all",
      severity: "medium",
      sortBy: "priority",
    });
    expect(search404).toHaveLength(1);
    expect(search404[0]?.id).toBe("net-issue-net-404");

    const sortedRecent = filterAndSortUnifiedIssues(unified, {
      searchQuery: "",
      source: "all",
      severity: "all",
      sortBy: "recent",
    });
    expect(sortedRecent.map((item) => item.id)).toEqual([
      "err-uri",
      "net-issue-net-404",
      "net-issue-net-500",
      "err-crit",
    ]);
    expect(formatIssuePriorityLabel(unified[0]!)).toMatch(/^P1 \(\d+\)$/);
  });
});
