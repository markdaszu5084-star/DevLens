import { describe, expect, it } from "vitest";
import { classifyJavaScriptError } from "../src/analysis/error-classifier.ts";
import { classifyNetworkRequest } from "../src/analysis/network-classifier.ts";
import {
  applyIssueSeverity,
  applyIssuesSeverity,
  prioritizeIssues,
  scoreIssueSeverity,
} from "../src/analysis/severity-scorer.ts";
import type { Issue, NetworkRequest } from "../src/shared/types.ts";

function makeNetworkRequest(
  overrides: Partial<NetworkRequest> = {}
): NetworkRequest {
  return {
    id: "net-1",
    url: "https://api.example.com/data",
    method: "GET",
    statusCode: 500,
    statusText: "Internal Server Error",
    resourceType: "fetch",
    duration: 55,
    timestamp: 1700000000000,
    success: false,
    hasStatusCode: true,
    confirmedFailure: false,
    ...overrides,
  };
}

describe("severity-scorer", () => {
  describe("explicit Stage 5.4 scoring criteria", () => {
    it("scores HTTP 404 on API requests as medium", () => {
      const issue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-404",
          statusCode: 404,
          statusText: "Not Found",
          resourceType: "fetch",
        })
      );

      expect(issue).not.toBeNull();
      const result = scoreIssueSeverity(issue!);
      expect(result.severity).toBe("medium");
      expect(result.priorityRank).toBe(3);
      expect(result.priorityScore).toBeGreaterThanOrEqual(35);
      expect(result.priorityScore).toBeLessThan(60);
    });

    it("scores HTTP 401 on API requests as medium", () => {
      const issue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-401",
          statusCode: 401,
          statusText: "Unauthorized",
          resourceType: "fetch",
        })
      );

      expect(issue).not.toBeNull();
      const result = scoreIssueSeverity(issue!);
      expect(result.severity).toBe("medium");
      expect(result.priorityRank).toBe(3);
    });

    it("scores HTTP 403 and HTTP 429 on API requests as medium by default", () => {
      for (const statusCode of [403, 429]) {
        const issue = classifyNetworkRequest(
          makeNetworkRequest({
            id: `net-${statusCode}`,
            statusCode,
            resourceType: "fetch",
          })
        );
        expect(issue).not.toBeNull();
        expect(scoreIssueSeverity(issue!).severity).toBe("medium");
      }
    });

    it("scores HTTP 500 (and 502/503) on fetch/xhr as high rather than critical", () => {
      for (const statusCode of [500, 502, 503]) {
        const issue = classifyNetworkRequest(
          makeNetworkRequest({
            id: `net-${statusCode}`,
            statusCode,
            resourceType: "fetch",
          })
        );
        expect(issue).not.toBeNull();

        const result = scoreIssueSeverity(issue!);
        expect(result.severity).toBe("high");
        expect(result.priorityRank).toBe(2);
        expect(result.priorityScore).toBeGreaterThanOrEqual(60);
        expect(result.priorityScore).toBeLessThan(85);
      }
    });

    it("scores major TypeError and ReferenceError as high by default", () => {
      const singleTypeError = classifyJavaScriptError({
        id: "err-type-1",
        source: "uncaught-error",
        errorType: "TypeError",
        message: "Cannot read properties of null (reading 'id')",
        filename: "https://app.example.com/profile.js",
        stack: "TypeError: Cannot read properties of null\n    at profile.js:10:5",
        timestamp: 1700000004000,
        occurrenceCount: 1,
      });
      const singleRefError = classifyJavaScriptError({
        id: "err-ref-1",
        source: "uncaught-error",
        errorType: "ReferenceError",
        message: "config is not defined",
        filename: "https://app.example.com/init.js",
        timestamp: 1700000004100,
        occurrenceCount: 1,
      });

      const typeResult = scoreIssueSeverity(singleTypeError);
      const refResult = scoreIssueSeverity(singleRefError);

      expect(typeResult.severity).toBe("high");
      expect(typeResult.priorityRank).toBe(2);
      expect(refResult.severity).toBe("high");
      expect(refResult.priorityRank).toBe(2);
    });

    it("scores unknown issues as medium by default until sufficient evidence is available", () => {
      const unknownJsIssue = classifyJavaScriptError({
        id: "err-unknown-1",
        source: "uncaught-error",
        message: "Script error.",
        timestamp: 1700000006000,
        occurrenceCount: 1,
      });
      const unknownSourceIssue: Partial<Issue> = {
        id: "unknown-source",
        title: "Unclassified Diagnostic",
        message: "Insufficient details",
        timestamp: 1700000006100,
        occurrenceCount: 1,
      };

      expect(scoreIssueSeverity(unknownJsIssue).severity).toBe("medium");
      expect(scoreIssueSeverity(unknownSourceIssue).severity).toBe("medium");
    });

    it("scores isolated minor failures as low", () => {
      const missingImage = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-img-404",
          url: "https://cdn.example.com/avatar.png",
          statusCode: 404,
          statusText: "Not Found",
          resourceType: "image",
        })
      );
      const failedPing = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-ping-fail",
          url: "https://analytics.example.com/ping",
          statusCode: 0,
          statusText: "Failed",
          hasStatusCode: true,
          confirmedFailure: true,
          resourceType: "ping",
        })
      );
      const isolatedUriError = classifyJavaScriptError({
        id: "err-uri-1",
        source: "uncaught-error",
        errorType: "URIError",
        message: "URI malformed",
        filename: "https://app.example.com/parser.js",
        timestamp: 1700000007000,
        occurrenceCount: 1,
      });

      expect(missingImage).not.toBeNull();
      expect(failedPing).not.toBeNull();

      expect(scoreIssueSeverity(missingImage!).severity).toBe("low");
      expect(scoreIssueSeverity(missingImage!).priorityRank).toBe(4);
      expect(scoreIssueSeverity(failedPing!).severity).toBe("low");
      expect(scoreIssueSeverity(isolatedUriError).severity).toBe("low");
    });

    it("scores confirmed application-breaking issues as critical", () => {
      const repeatedTypeError = classifyJavaScriptError({
        id: "err-crit-1",
        source: "uncaught-error",
        errorType: "TypeError",
        message: "Cannot read properties of undefined (reading 'render')",
        filename: "https://app.example.com/main.js",
        lineNumber: 42,
        columnNumber: 12,
        stack:
          "TypeError: Cannot read properties of undefined\n    at render (main.js:42:12)",
        timestamp: 1700000001000,
        lastSeenAt: 1700000005000,
        occurrenceCount: 4,
      });

      const doc503 = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-doc-503",
          resourceType: "document",
          statusCode: 503,
          statusText: "Service Unavailable",
          timestamp: 1700000002000,
        })
      );
      expect(doc503).not.toBeNull();
      const repeatedDocFailure: Issue = { ...doc503!, occurrenceCount: 3 };

      const blockedSingleTypeError = classifyJavaScriptError({
        id: "err-block-1",
        source: "uncaught-error",
        errorType: "TypeError",
        message: "Bootstrap failed",
        filename: "https://app.example.com/boot.js",
        timestamp: 1700000003000,
        occurrenceCount: 1,
      });

      const jsCritical = scoreIssueSeverity(repeatedTypeError);
      expect(jsCritical.severity).toBe("critical");
      expect(jsCritical.priorityRank).toBe(1);
      expect(jsCritical.priorityScore).toBeGreaterThanOrEqual(85);
      expect(jsCritical.reasons.length).toBeGreaterThan(0);

      expect(scoreIssueSeverity(repeatedDocFailure).severity).toBe("critical");
      expect(
        scoreIssueSeverity(blockedSingleTypeError, { blocksPrimaryFlow: true })
          .severity
      ).toBe("critical");
    });
  });

  describe("impact adjustments and guardrails", () => {
    it("does not escalate repeated TypeError to critical without stack or location evidence", () => {
      const noLocationRepeated = classifyJavaScriptError({
        id: "err-noloc-3",
        source: "uncaught-error",
        errorType: "TypeError",
        message: "Script error.",
        timestamp: 1700000005000,
        occurrenceCount: 3,
      });

      expect(scoreIssueSeverity(noLocationRepeated).severity).toBe("high");
    });

    it("adjusts a single TypeError down to medium when impact evidence shows it is not user-facing", () => {
      const typeError = classifyJavaScriptError({
        id: "err-non-user",
        source: "uncaught-error",
        errorType: "TypeError",
        message: "Optional telemetry hook failed",
        filename: "https://app.example.com/telemetry.js",
        timestamp: 1700000006500,
        occurrenceCount: 1,
      });

      expect(
        scoreIssueSeverity(typeError, { userFacingFailure: false }).severity
      ).toBe("medium");
    });

    it("scores confirmed fetch/xhr network failures as high", () => {
      const dnsIssue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-dns-1",
          statusCode: 0,
          statusText: "net::ERR_NAME_NOT_RESOLVED",
          hasStatusCode: false,
          confirmedFailure: true,
          resourceType: "xhr",
        })
      );

      expect(dnsIssue).not.toBeNull();
      const result = scoreIssueSeverity(dnsIssue!);
      expect(result.severity).toBe("high");
      expect(result.priorityRank).toBe(2);
    });
  });

  describe("missing metadata, invalid inputs, and determinism", () => {
    it("handles missing metadata, malformed payloads, and invalid inputs safely", () => {
      expect(scoreIssueSeverity(null as unknown as Issue).severity).toBe(
        "medium"
      );
      expect(scoreIssueSeverity(undefined as unknown as Issue).severity).toBe(
        "medium"
      );
      expect(scoreIssueSeverity([] as unknown as Issue).severity).toBe("medium");

      const missingMetadataIssue: Issue = {
        id: "issue-no-meta",
        source: "network",
        category: "server-error",
        title: "HTTP 500 Server Error",
        message: "Server failed",
        severity: "medium",
        timestamp: 1700000008000,
        status: "pending",
        occurrenceCount: 1,
      };
      expect(scoreIssueSeverity(missingMetadataIssue).severity).toBe("medium");

      const unreliableCountTypeError = classifyJavaScriptError({
        id: "err-unreliable-count",
        source: "uncaught-error",
        errorType: "TypeError",
        message: "Cannot invoke method",
        filename: "https://app.example.com/app.js",
        stack: "TypeError: Cannot invoke method\n    at app.js:1:1",
        timestamp: 1700000008100,
        occurrenceCount: 1,
      });
      const corruptedIssue: Issue = {
        ...unreliableCountTypeError,
        occurrenceCount: Number.NaN,
      };
      const unreliableResult = scoreIssueSeverity(corruptedIssue);
      expect(unreliableResult.severity).toBe("high");
      expect(
        unreliableResult.reasons.some((reason) => /unreliable/i.test(reason))
      ).toBe(true);

      const mismatchedMetaIssue: Issue = {
        id: "issue-mismatch",
        source: "network",
        category: "client-error",
        title: "Client Error",
        message: "Malformed",
        severity: "medium",
        timestamp: 1700000008200,
        status: "pending",
        occurrenceCount: 1,
        metadata: {
          kind: "javascript",
          errorSource: "uncaught-error",
          firstSeenAt: 1700000008200,
          lastSeenAt: 1700000008200,
        },
      };
      expect(scoreIssueSeverity(mismatchedMetaIssue).severity).toBe("medium");
    });

    it("produces deterministic, immutable updates and priority ordering without deduplication", () => {
      const lowIssue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-low",
          statusCode: 404,
          resourceType: "image",
          timestamp: 1000,
        })
      );
      const mediumIssue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-med",
          statusCode: 401,
          resourceType: "fetch",
          timestamp: 2000,
        })
      );
      const highIssue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-high",
          statusCode: 502,
          resourceType: "fetch",
          timestamp: 3000,
        })
      );
      const criticalIssue = classifyJavaScriptError({
        id: "js-crit",
        source: "uncaught-error",
        errorType: "ReferenceError",
        message: "store is not defined",
        filename: "https://app.example.com/store.js",
        stack: "ReferenceError: store is not defined\n    at store.js:5:2",
        timestamp: 4000,
        occurrenceCount: 4,
      });

      expect(lowIssue).not.toBeNull();
      expect(mediumIssue).not.toBeNull();
      expect(highIssue).not.toBeNull();

      const duplicateHighIssue: Issue = {
        ...highIssue!,
        id: "net-high-dup",
        timestamp: 3500,
      };

      const input = [
        lowIssue!,
        mediumIssue!,
        highIssue!,
        criticalIssue,
        duplicateHighIssue,
      ];

      const applied = applyIssuesSeverity(input);
      expect(applied).toHaveLength(5);
      expect(lowIssue!.severity).toBe("medium");
      expect(applied.map((item) => item.severity)).toEqual([
        "low",
        "medium",
        "high",
        "critical",
        "high",
      ]);

      const prioritizedA = prioritizeIssues(input);
      const prioritizedB = prioritizeIssues(input);
      expect(prioritizedA).toEqual(prioritizedB);
      expect(prioritizedA.map((item) => item.id)).toEqual([
        "js-crit",
        "net-high-dup",
        "net-issue-net-high",
        "net-issue-net-med",
        "net-issue-net-low",
      ]);

      const singleApplied = applyIssueSeverity(lowIssue!);
      expect(singleApplied.severity).toBe("low");
      expect(lowIssue!.severity).toBe("medium");
    });
  });
});
