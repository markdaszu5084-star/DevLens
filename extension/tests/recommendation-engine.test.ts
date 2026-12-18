import { describe, expect, it } from "vitest";
import { classifyJavaScriptError } from "../src/analysis/error-classifier.ts";
import { deduplicateIssues } from "../src/analysis/issue-deduplicator.ts";
import { classifyNetworkRequest } from "../src/analysis/network-classifier.ts";
import {
  applyRecommendationsToIssues,
  generateIssueRecommendation,
  generateRecommendations,
} from "../src/analysis/recommendation-engine.ts";
import {
  applyIssueSeverity,
  prioritizeIssues,
} from "../src/analysis/severity-scorer.ts";
import type {
  DebuggingRecommendation,
  Issue,
  NetworkRequest,
} from "../src/shared/types.ts";

function makeNetworkRequest(
  overrides: Partial<NetworkRequest> = {}
): NetworkRequest {
  return {
    id: "net-1",
    url: "https://api.example.com/resource",
    method: "GET",
    statusCode: 500,
    statusText: "Internal Server Error",
    resourceType: "fetch",
    duration: 45,
    timestamp: 1700000000000,
    success: false,
    hasStatusCode: true,
    confirmedFailure: false,
    ...overrides,
  };
}

function assertCompleteRecommendation(rec: DebuggingRecommendation): void {
  expect(rec.fingerprint.length).toBeGreaterThan(0);
  expect(rec.problemDescription.length).toBeGreaterThan(0);
  expect(rec.possibleCauses.length).toBeGreaterThan(0);
  expect(rec.potentialImpact.length).toBeGreaterThan(0);
  expect(rec.debuggingActions.length).toBeGreaterThan(0);
  expect(rec.verificationSteps.length).toBeGreaterThan(0);
  expect(rec.summary.length).toBeGreaterThan(0);
  expect(rec.generatedBy).toBe("deterministic-rules");
}

describe("recommendation-engine", () => {
  describe("JavaScript error recommendations", () => {
    it("generates structured recommendations for ReferenceError, TypeError, and SyntaxError", () => {
      const refIssue = applyIssueSeverity(
        classifyJavaScriptError({
          id: "js-ref",
          source: "uncaught-error",
          errorType: "ReferenceError",
          message: "userProfile is not defined",
          filename: "https://app.example.com/main.js",
          lineNumber: 18,
          columnNumber: 7,
          timestamp: 1700000001000,
          occurrenceCount: 1,
        })
      );
      const typeIssue = applyIssueSeverity(
        classifyJavaScriptError({
          id: "js-type",
          source: "uncaught-error",
          errorType: "TypeError",
          message: "Cannot read properties of null (reading 'innerHTML')",
          filename: "https://app.example.com/form.js",
          lineNumber: 30,
          timestamp: 1700000002000,
          occurrenceCount: 1,
        })
      );
      const syntaxIssue = applyIssueSeverity(
        classifyJavaScriptError({
          id: "js-syntax",
          source: "uncaught-error",
          errorType: "SyntaxError",
          message: "Unexpected token '<'",
          filename: "https://app.example.com/chunk.js",
          lineNumber: 1,
          timestamp: 1700000003000,
          occurrenceCount: 1,
        })
      );

      const refRec = generateIssueRecommendation(refIssue);
      const typeRec = generateIssueRecommendation(typeIssue);
      const syntaxRec = generateIssueRecommendation(syntaxIssue);

      assertCompleteRecommendation(refRec);
      assertCompleteRecommendation(typeRec);
      assertCompleteRecommendation(syntaxRec);

      expect(refRec.problemDescription).toContain("ReferenceError");
      expect(refRec.problemDescription).toContain("main.js:18:7");
      expect(refRec.possibleCauses.join(" ")).toMatch(/may|could/i);

      expect(typeRec.problemDescription).toContain("TypeError");
      expect(typeRec.debuggingActions.join(" ")).toMatch(/null|undefined|guard/i);

      expect(syntaxRec.problemDescription).toContain("SyntaxError");
      expect(syntaxRec.possibleCauses.join(" ")).toMatch(/HTML|syntax|JSON/i);
    });

    it("generates recommendations for unhandled Promise rejections and other runtime exceptions", () => {
      const rejectionIssue = applyIssueSeverity(
        classifyJavaScriptError({
          id: "js-rej",
          source: "unhandled-rejection",
          errorType: "TypeError",
          message: "Failed to fetch",
          timestamp: 1700000004000,
          occurrenceCount: 2,
        })
      );
      const rangeIssue = applyIssueSeverity(
        classifyJavaScriptError({
          id: "js-range",
          source: "uncaught-error",
          errorType: "RangeError",
          message: "Maximum call stack size exceeded",
          timestamp: 1700000005000,
          occurrenceCount: 1,
        })
      );
      const uriIssue = applyIssueSeverity(
        classifyJavaScriptError({
          id: "js-uri",
          source: "uncaught-error",
          errorType: "URIError",
          message: "URI malformed",
          timestamp: 1700000006000,
          occurrenceCount: 1,
        })
      );

      const rejRec = generateIssueRecommendation(rejectionIssue);
      const rangeRec = generateIssueRecommendation(rangeIssue);
      const uriRec = generateIssueRecommendation(uriIssue);

      assertCompleteRecommendation(rejRec);
      assertCompleteRecommendation(rangeRec);
      assertCompleteRecommendation(uriRec);

      expect(rejRec.problemDescription).toMatch(/unhandled Promise rejection/i);
      expect(rejRec.problemDescription).toContain("observed 2 times");
      expect(rejRec.debuggingActions.join(" ")).toMatch(/\.catch|try\/catch/i);
      expect(rangeRec.debuggingActions.join(" ")).toMatch(/recursive|bounds/i);
      expect(uriRec.debuggingActions.join(" ")).toMatch(/decode/i);
    });
  });

  describe("Network error recommendations", () => {
    it("generates distinct structured recommendations for HTTP 400, 401, 403, 404, 500, 502, and 503", () => {
      const statuses: Array<[number, RegExp]> = [
        [400, /payload|parameters|validation/i],
        [401, /credential|token|session|authentication/i],
        [403, /permission|role|authorization|CSRF/i],
        [404, /route|path|asset|exist/i],
        [500, /server logs|backend/i],
        [502, /proxy|gateway|upstream/i],
        [503, /unavailable|overloaded|health/i],
      ];

      for (const [statusCode, expectedPattern] of statuses) {
        const classified = classifyNetworkRequest(
          makeNetworkRequest({
            id: `net-${statusCode}`,
            url: `https://api.example.com/status/${statusCode}?token=secret123`,
            statusCode,
            statusText: `Status ${statusCode}`,
          })
        );
        expect(classified).not.toBeNull();
        const scored = applyIssueSeverity(classified!);
        const rec = generateIssueRecommendation(scored);

        assertCompleteRecommendation(rec);
        expect(rec.problemDescription).toContain(`HTTP ${statusCode}`);
        expect(rec.problemDescription).not.toContain("secret123");
        expect(
          [...rec.possibleCauses, ...rec.debuggingActions].join(" ")
        ).toMatch(expectedPattern);
      }
    });

    it("generates recommendations for request timeouts and genuine network failures", () => {
      const timeoutIssue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-timeout",
          statusCode: 0,
          statusText: "net::ERR_CONNECTION_TIMED_OUT",
          hasStatusCode: false,
          confirmedFailure: true,
        })
      );
      const dnsIssue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-dns",
          url: "https://missing.invalid/api",
          statusCode: 0,
          statusText: "net::ERR_NAME_NOT_RESOLVED",
          hasStatusCode: false,
          confirmedFailure: true,
        })
      );
      const refusedIssue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-refused",
          statusCode: 0,
          statusText: "net::ERR_CONNECTION_REFUSED",
          hasStatusCode: false,
          confirmedFailure: true,
        })
      );

      const otherFailureIssue = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-other-fail",
          statusCode: 0,
          statusText: "Failed",
          errorReason: "net::ERR_INTERNET_DISCONNECTED",
          hasStatusCode: false,
          confirmedFailure: true,
        })
      );

      expect(timeoutIssue).not.toBeNull();
      expect(dnsIssue).not.toBeNull();
      expect(refusedIssue).not.toBeNull();
      expect(otherFailureIssue).not.toBeNull();

      const timeoutRec = generateIssueRecommendation(timeoutIssue!);
      const dnsRec = generateIssueRecommendation(dnsIssue!);
      const refusedRec = generateIssueRecommendation(refusedIssue!);
      const otherRec = generateIssueRecommendation(otherFailureIssue!);

      assertCompleteRecommendation(timeoutRec);
      assertCompleteRecommendation(dnsRec);
      assertCompleteRecommendation(refusedRec);
      assertCompleteRecommendation(otherRec);

      expect(timeoutRec.possibleCauses.join(" ")).toMatch(/timeout|stalled/i);
      expect(dnsRec.possibleCauses.join(" ")).toMatch(/DNS|hostname/i);
      expect(refusedRec.debuggingActions.join(" ")).toMatch(/port|listening|server/i);
      expect(otherRec.problemDescription).toContain("net::ERR_INTERNET_DISCONNECTED");
      expect(otherRec.possibleCauses.join(" ")).toMatch(/aborted|CORS|TLS/i);
    });
  });

  describe("unknown errors, missing metadata, duplicates, and severity preservation", () => {
    it("provides meaningful fallback recommendations for unknown errors and missing metadata", () => {
      const maskedScriptError = classifyJavaScriptError({
        id: "js-masked",
        source: "uncaught-error",
        message: "Script error.",
        timestamp: 1700000007000,
      });
      const maskedRec = generateIssueRecommendation(maskedScriptError);
      assertCompleteRecommendation(maskedRec);
      expect(maskedRec.possibleCauses.join(" ")).toMatch(/cross-origin|CORS/i);

      const missingMetaNetwork: Issue = {
        id: "net-no-meta",
        source: "network",
        category: "server-error",
        title: "HTTP Server Error",
        message: "Server failure",
        severity: "medium",
        timestamp: 1700000007100,
        status: "pending",
        occurrenceCount: 1,
      };
      const missingMetaRec = generateIssueRecommendation(missingMetaNetwork);
      assertCompleteRecommendation(missingMetaRec);
      expect(missingMetaRec.problemDescription).toMatch(/unavailable/i);

      const unknownPayloadRec = generateIssueRecommendation(
        null as unknown as Issue
      );
      assertCompleteRecommendation(unknownPayloadRec);
      expect(unknownPayloadRec.problemDescription).toMatch(/unclassified/i);
    });

    it("connects recommendations by fingerprint, avoids duplicate recommendations, and preserves severity & priority", () => {
      const repeatedRequests = Array.from({ length: 5 }, (_, index) =>
        makeNetworkRequest({
          id: `net-dup-${index + 1}`,
          url: `https://api.example.com/orders?retry=${index}`,
          statusCode: 500,
          timestamp: 1700000010000 + index * 1000,
        })
      );
      const issue404 = classifyNetworkRequest(
        makeNetworkRequest({
          id: "net-404",
          url: "https://api.example.com/missing",
          statusCode: 404,
          statusText: "Not Found",
          timestamp: 1700000020000,
        })
      )!;

      const classified = [
        ...repeatedRequests.map((req) => classifyNetworkRequest(req)!),
        issue404,
      ];
      const grouped = deduplicateIssues(classified);
      const prioritized = prioritizeIssues(grouped);

      const byFingerprint = generateRecommendations(prioritized);
      expect(byFingerprint.size).toBe(2);

      const enriched = applyRecommendationsToIssues(prioritized);
      expect(enriched).toHaveLength(2);
      expect(enriched[0]?.severity).toBe("critical");
      expect(enriched[0]?.occurrenceCount).toBe(5);
      expect(enriched[0]?.debuggingRecommendation?.fingerprint).toBe(
        enriched[0]?.fingerprint
      );
      expect(enriched[0]?.recommendation).toBe(
        enriched[0]?.debuggingRecommendation?.summary
      );
      expect(enriched[1]?.severity).toBe("medium");
      expect(enriched[1]?.occurrenceCount).toBe(1);

      // Even if ungrouped duplicates are passed to generateRecommendations, only 1 per fingerprint is produced
      const rawRecommendations = generateRecommendations(classified);
      expect(rawRecommendations.size).toBe(2);
    });
  });
});
