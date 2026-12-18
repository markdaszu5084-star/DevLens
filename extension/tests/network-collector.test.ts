import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyNetworkRequest } from "../src/analysis/network-classifier.ts";
import { generateIssueRecommendation } from "../src/analysis/recommendation-engine.ts";
import { createNetworkCollector } from "../src/collectors/network-collector.ts";
import { normalizeNetworkRequest } from "../src/shared/messaging.ts";

describe("network-collector failure subtype forwarding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { chrome?: unknown }).chrome;
  });

  function setupCollector() {
    const requestListeners: Array<
      (entry: chrome.devtools.network.Request) => void
    > = [];

    (globalThis as { chrome?: unknown }).chrome = {
      devtools: {
        network: {
          onRequestFinished: {
            addListener: vi.fn((listener) => {
              requestListeners.push(listener);
            }),
            removeListener: vi.fn(),
          },
        },
      },
    };

    const collector = createNetworkCollector();
    collector.start();

    return {
      collector,
      emitEntry(entry: unknown) {
        requestListeners[0]?.(entry as chrome.devtools.network.Request);
      },
    };
  }

  it("forwards sanitized Chrome response._error into NetworkRequest and classifies DNS, timeout, refused/reset, and other subtypes", () => {
    const { collector, emitEntry } = setupCollector();

    const cases: Array<{
      url: string;
      rawError: string;
      expectedSubtype: string;
      expectedTitle: string;
    }> = [
      {
        url: "https://missing.invalid/api?token=secret1",
        rawError: "net::ERR_NAME_NOT_RESOLVED",
        expectedSubtype: "dns-resolution",
        expectedTitle: "Network DNS Failure",
      },
      {
        url: "https://slow.example.com/api?auth=secret2",
        rawError: "net::ERR_CONNECTION_TIMED_OUT",
        expectedSubtype: "connection-timeout",
        expectedTitle: "Network Connection Timeout",
      },
      {
        url: "http://127.0.0.1:59999/api",
        rawError: "net::ERR_CONNECTION_REFUSED",
        expectedSubtype: "connection-refused-or-reset",
        expectedTitle: "Network Connection Failure",
      },
      {
        url: "https://reset.example.com/api",
        rawError: "net::ERR_CONNECTION_RESET",
        expectedSubtype: "connection-refused-or-reset",
        expectedTitle: "Network Connection Failure",
      },
      {
        url: "https://offline.example.com/api",
        rawError: "net::ERR_INTERNET_DISCONNECTED",
        expectedSubtype: "other-network-failure",
        expectedTitle: "Network Request Failure",
      },
    ];

    cases.forEach((testCase, idx) => {
      emitEntry({
        request: { url: testCase.url, method: "GET" },
        response: {
          status: 0,
          statusText: "",
          _error: testCase.rawError,
        },
        time: 25,
        startedDateTime: "2026-12-09T10:00:00.000Z",
        _resourceType: "fetch",
      });

      const req = collector.getSnapshot().requests[idx]!;
      expect(req.confirmedFailure).toBe(true);
      expect(req.errorReason).toBe(testCase.rawError);

      const issue = classifyNetworkRequest(req);
      expect(issue).not.toBeNull();
      expect(issue?.category).toBe("network-failure");
      expect(issue?.title).toBe(testCase.expectedTitle);
      if (issue?.metadata?.kind === "network") {
        expect(issue.metadata.failureSubtype).toBe(testCase.expectedSubtype);
        expect(issue.metadata.errorReason).toBe(testCase.rawError);
      }

      const rec = generateIssueRecommendation(issue!);
      expect(rec.problemDescription).toContain(testCase.rawError);
      expect(rec.debuggingActions.length).toBeGreaterThan(0);
    });
  });

  it("does not assume status 0 without _error or failure evidence is a network failure", () => {
    const { collector, emitEntry } = setupCollector();

    emitEntry({
      request: { url: "https://opaque.example.com/pixel", method: "GET" },
      response: { status: 0, statusText: "" },
      time: 12,
      startedDateTime: "2026-12-09T10:01:00.000Z",
      _resourceType: "fetch",
    });

    const req = collector.getSnapshot().requests[0]!;
    expect(req.statusCode).toBe(0);
    expect(req.confirmedFailure).toBe(false);
    expect(req.errorReason).toBeUndefined();
    expect(classifyNetworkRequest(req)).toBeNull();

    const normalizedZero = normalizeNetworkRequest(
      {
        url: "https://opaque.example.com/no-cors",
        method: "GET",
        statusCode: 0,
        statusText: "",
        duration: 10,
        timestamp: 1700000000000,
      },
      "norm-0"
    );
    expect(normalizedZero.confirmedFailure).toBe(false);
    expect(classifyNetworkRequest(normalizedZero)).toBeNull();
  });

  it("sanitizes embedded URL query params and credentials inside errorReason and preserves 4xx/5xx", () => {
    const { collector, emitEntry } = setupCollector();

    emitEntry({
      request: {
        url: "https://api.example.com/login?token=urlsecret",
        method: "POST",
      },
      response: {
        status: 0,
        statusText: "",
        _error:
          "net::ERR_FAILED for https://user:pw@api.example.com/login?token=errsecret Bearer rawjwt123",
      },
      time: 18,
      startedDateTime: "2026-12-09T10:02:00.000Z",
      _resourceType: "fetch",
    });

    emitEntry({
      request: { url: "https://api.example.com/missing", method: "GET" },
      response: { status: 404, statusText: "Not Found" },
      time: 14,
      startedDateTime: "2026-12-09T10:02:05.000Z",
      _resourceType: "fetch",
    });

    emitEntry({
      request: { url: "https://api.example.com/crash", method: "GET" },
      response: { status: 500, statusText: "Internal Server Error" },
      time: 40,
      startedDateTime: "2026-12-09T10:02:10.000Z",
      _resourceType: "fetch",
    });

    const requests = collector.getSnapshot().requests;
    const failedReq = requests[0]!;
    expect(failedReq.errorReason).not.toMatch(/urlsecret|errsecret|pw|rawjwt123/);
    expect(failedReq.errorReason).toContain("[REDACTED]");

    const issue404 = classifyNetworkRequest(requests[1]!);
    const issue500 = classifyNetworkRequest(requests[2]!);
    expect(issue404?.category).toBe("client-error");
    expect(issue500?.category).toBe("server-error");
    if (issue404?.metadata?.kind === "network") {
      expect(issue404.metadata.failureSubtype).toBeUndefined();
    }
  });
});
