import { describe, expect, it } from "vitest";
import {
  classifyNetworkCollectorEvent,
  classifyNetworkCollectorEvents,
  classifyNetworkFailureSubtype,
  classifyNetworkRequest,
  classifyNetworkRequests,
} from "../src/analysis/network-classifier.ts";
import type { NetworkCollectorEvent } from "../src/shared/messaging.ts";
import type { NetworkRequest } from "../src/shared/types.ts";

function makeRequest(
  overrides: Partial<NetworkRequest> = {}
): NetworkRequest {
  return {
    id: "net-1",
    url: "https://api.example.com/resource",
    method: "GET",
    statusCode: 200,
    statusText: "OK",
    resourceType: "fetch",
    duration: 42,
    timestamp: 1700000000000,
    success: true,
    hasStatusCode: true,
    confirmedFailure: false,
    ...overrides,
  };
}

describe("network-classifier", () => {
  describe("HTTP 4xx client errors", () => {
    it("classifies HTTP 401 authentication errors", () => {
      const issue = classifyNetworkRequest(
        makeRequest({
          id: "net-401",
          url: "https://api.example.com/auth/profile",
          method: "GET",
          statusCode: 401,
          statusText: "Unauthorized",
          success: false,
          timestamp: 1700000000401,
        })
      );

      expect(issue).not.toBeNull();
      expect(issue?.id).toBe("net-issue-net-401");
      expect(issue?.source).toBe("network");
      expect(issue?.category).toBe("client-error");
      expect(issue?.title).toBe("HTTP 401 Authentication Error");
      expect(issue?.message).toMatch(/HTTP 401/);
      expect(issue?.message).toMatch(/authentication/i);
      expect(issue?.timestamp).toBe(1700000000401);
      expect(issue?.occurrenceCount).toBe(1);
      expect(issue?.recommendation).toBeUndefined();
      expect(issue?.metadata).toEqual({
        kind: "network",
        requestId: "net-401",
        url: "https://api.example.com/auth/profile",
        method: "GET",
        statusCode: 401,
        statusText: "Unauthorized",
        resourceType: "fetch",
        duration: 42,
      });
    });

    it("classifies HTTP 403 permission errors", () => {
      const issue = classifyNetworkRequest(
        makeRequest({
          id: "net-403",
          url: "https://api.example.com/admin",
          method: "POST",
          statusCode: 403,
          statusText: "Forbidden",
          success: false,
          timestamp: 1700000000403,
        })
      );

      expect(issue).not.toBeNull();
      expect(issue?.source).toBe("network");
      expect(issue?.category).toBe("client-error");
      expect(issue?.title).toBe("HTTP 403 Permission Error");
      expect(issue?.message).toMatch(/HTTP 403/);
      expect(issue?.message).toMatch(/permission|forbidden/i);
      expect(issue?.metadata?.kind).toBe("network");
      if (issue?.metadata?.kind === "network") {
        expect(issue.metadata.statusCode).toBe(403);
        expect(issue.metadata.method).toBe("POST");
      }
    });

    it("classifies HTTP 404 resource-not-found errors", () => {
      const issue = classifyNetworkRequest(
        makeRequest({
          id: "net-404",
          url: "https://api.example.com/items/missing",
          statusCode: 404,
          statusText: "Not Found",
          success: false,
          timestamp: 1700000000404,
        })
      );

      expect(issue).not.toBeNull();
      expect(issue?.source).toBe("network");
      expect(issue?.category).toBe("client-error");
      expect(issue?.title).toBe("HTTP 404 Resource Not Found");
      expect(issue?.message).toMatch(/HTTP 404/);
      expect(issue?.message).toMatch(/not found/i);
      expect(issue?.timestamp).toBe(1700000000404);
      if (issue?.metadata?.kind === "network") {
        expect(issue.metadata.statusCode).toBe(404);
      }
    });

    it("classifies HTTP 429 rate-limit errors", () => {
      const issue = classifyNetworkRequest(
        makeRequest({
          id: "net-429",
          url: "https://api.example.com/search",
          statusCode: 429,
          statusText: "Too Many Requests",
          success: false,
          timestamp: 1700000000429,
        })
      );

      expect(issue).not.toBeNull();
      expect(issue?.source).toBe("network");
      expect(issue?.category).toBe("client-error");
      expect(issue?.title).toBe("HTTP 429 Rate Limit Exceeded");
      expect(issue?.message).toMatch(/HTTP 429/);
      expect(issue?.message).toMatch(/rate-limited|too many requests/i);
      if (issue?.metadata?.kind === "network") {
        expect(issue.metadata.statusCode).toBe(429);
      }
    });

    it("classifies general HTTP 4xx client errors such as 400 and 422", () => {
      const badRequest = classifyNetworkRequest(
        makeRequest({
          id: "net-400",
          statusCode: 400,
          statusText: "Bad Request",
          success: false,
        })
      );
      const unprocessable = classifyNetworkRequest(
        makeRequest({
          id: "net-422",
          statusCode: 422,
          statusText: "Unprocessable Entity",
          success: false,
        })
      );

      expect(badRequest).not.toBeNull();
      expect(badRequest?.category).toBe("client-error");
      expect(badRequest?.title).toBe("HTTP 400 Client Error");
      if (badRequest?.metadata?.kind === "network") {
        expect(badRequest.metadata.statusCode).toBe(400);
      }

      expect(unprocessable).not.toBeNull();
      expect(unprocessable?.category).toBe("client-error");
      expect(unprocessable?.title).toBe("HTTP 422 Client Error");
      if (unprocessable?.metadata?.kind === "network") {
        expect(unprocessable.metadata.statusCode).toBe(422);
      }
    });
  });

  describe("HTTP 5xx server errors", () => {
    it("classifies HTTP 502 gateway errors", () => {
      const issue = classifyNetworkRequest(
        makeRequest({
          id: "net-502",
          url: "https://api.example.com/gateway",
          statusCode: 502,
          statusText: "Bad Gateway",
          success: false,
          timestamp: 1700000000502,
        })
      );

      expect(issue).not.toBeNull();
      expect(issue?.source).toBe("network");
      expect(issue?.category).toBe("server-error");
      expect(issue?.title).toBe("HTTP 502 Bad Gateway");
      expect(issue?.message).toMatch(/HTTP 502/);
      expect(issue?.message).toMatch(/gateway|upstream/i);
      if (issue?.metadata?.kind === "network") {
        expect(issue.metadata.statusCode).toBe(502);
      }
    });

    it("classifies HTTP 503 service availability errors", () => {
      const issue = classifyNetworkRequest(
        makeRequest({
          id: "net-503",
          url: "https://api.example.com/billing",
          statusCode: 503,
          statusText: "Service Unavailable",
          success: false,
          timestamp: 1700000000503,
        })
      );

      expect(issue).not.toBeNull();
      expect(issue?.source).toBe("network");
      expect(issue?.category).toBe("server-error");
      expect(issue?.title).toBe("HTTP 503 Service Unavailable");
      expect(issue?.message).toMatch(/HTTP 503/);
      expect(issue?.message).toMatch(/unavailable|overloaded/i);
      if (issue?.metadata?.kind === "network") {
        expect(issue.metadata.statusCode).toBe(503);
      }
    });

    it("classifies general HTTP 5xx server errors such as 500 and 504", () => {
      const internalError = classifyNetworkRequest(
        makeRequest({
          id: "net-500",
          statusCode: 500,
          statusText: "Internal Server Error",
          success: false,
        })
      );
      const gatewayTimeout = classifyNetworkRequest(
        makeRequest({
          id: "net-504",
          statusCode: 504,
          statusText: "Gateway Timeout",
          success: false,
        })
      );

      expect(internalError).not.toBeNull();
      expect(internalError?.category).toBe("server-error");
      expect(internalError?.title).toBe("HTTP 500 Server Error");
      if (internalError?.metadata?.kind === "network") {
        expect(internalError.metadata.statusCode).toBe(500);
      }

      expect(gatewayTimeout).not.toBeNull();
      expect(gatewayTimeout?.category).toBe("server-error");
      expect(gatewayTimeout?.title).toBe("HTTP 504 Server Error");
      if (gatewayTimeout?.metadata?.kind === "network") {
        expect(gatewayTimeout.metadata.statusCode).toBe(504);
      }
    });
  });

  describe("genuine network failures", () => {
    it("classifies confirmed DNS failures with collector evidence", () => {
      const issue = classifyNetworkRequest(
        makeRequest({
          id: "net-dns",
          url: "https://nonexistent.invalid/api/data",
          statusCode: 0,
          statusText: "net::ERR_NAME_NOT_RESOLVED",
          hasStatusCode: false,
          confirmedFailure: true,
          success: false,
          timestamp: 1700000000600,
        })
      );

      expect(issue).not.toBeNull();
      expect(issue?.source).toBe("network");
      expect(issue?.category).toBe("network-failure");
      expect(issue?.title).toBe("Network DNS Failure");
      expect(issue?.message).toMatch(/DNS resolution failure/i);
      expect(issue?.message).toMatch(/ERR_NAME_NOT_RESOLVED/);
      expect(issue?.timestamp).toBe(1700000000600);
      if (issue?.metadata?.kind === "network") {
        expect(issue.metadata.statusCode).toBeUndefined();
        expect(issue.metadata.statusText).toBe("net::ERR_NAME_NOT_RESOLVED");
      }
    });

    it("classifies confirmed connection and timeout failures", () => {
      const refused = classifyNetworkRequest(
        makeRequest({
          id: "net-refused",
          url: "http://127.0.0.1:59999/health",
          statusCode: 0,
          statusText: "net::ERR_CONNECTION_REFUSED",
          hasStatusCode: true,
          confirmedFailure: true,
          success: false,
        })
      );
      const timedOut = classifyNetworkRequest(
        makeRequest({
          id: "net-timeout",
          url: "https://slow.example.com/api",
          statusCode: 0,
          statusText: "net::ERR_CONNECTION_TIMED_OUT",
          hasStatusCode: true,
          confirmedFailure: true,
          success: false,
        })
      );
      const genericConfirmed = classifyNetworkRequest(
        makeRequest({
          id: "net-generic-fail",
          statusCode: 0,
          statusText: "Failed",
          hasStatusCode: true,
          confirmedFailure: true,
          success: false,
        })
      );

      expect(refused?.category).toBe("network-failure");
      expect(refused?.title).toBe("Network Connection Failure");
      if (refused?.metadata?.kind === "network") {
        expect(refused.metadata.failureSubtype).toBe(
          "connection-refused-or-reset"
        );
      }

      expect(timedOut?.category).toBe("network-failure");
      expect(timedOut?.title).toBe("Network Connection Timeout");
      if (timedOut?.metadata?.kind === "network") {
        expect(timedOut.metadata.failureSubtype).toBe("connection-timeout");
      }

      expect(genericConfirmed?.category).toBe("network-failure");
      expect(genericConfirmed?.title).toBe("Network Request Failure");
      if (genericConfirmed?.metadata?.kind === "network") {
        expect(genericConfirmed.metadata.failureSubtype).toBe(
          "other-network-failure"
        );
      }

      expect(classifyNetworkFailureSubtype("net::ERR_NAME_NOT_RESOLVED")).toBe(
        "dns-resolution"
      );
      expect(classifyNetworkFailureSubtype("net::ERR_TIMED_OUT")).toBe(
        "connection-timeout"
      );
      expect(classifyNetworkFailureSubtype("net::ERR_CONNECTION_RESET")).toBe(
        "connection-refused-or-reset"
      );
      expect(classifyNetworkFailureSubtype("Failed")).toBe(
        "other-network-failure"
      );
      expect(classifyNetworkFailureSubtype(undefined, undefined)).toBe(
        "other-network-failure"
      );
    });

    it("supports explicit Chrome network error statusText when confirmedFailure is omitted", () => {
      const issue = classifyNetworkRequest({
        id: "net-partial-dns",
        url: "https://missing.example.invalid/ping",
        method: "GET",
        statusCode: 0,
        statusText: "net::ERR_NAME_NOT_RESOLVED",
        timestamp: 1700000000650,
      });

      expect(issue).not.toBeNull();
      expect(issue?.category).toBe("network-failure");
      expect(issue?.title).toBe("Network DNS Failure");
    });
  });

  describe("classification guardrails", () => {
    it("does not classify HTTP 2xx or 3xx redirects as failures", () => {
      const statuses = [200, 201, 204, 301, 302, 304, 307, 308];
      for (const statusCode of statuses) {
        const issue = classifyNetworkRequest(
          makeRequest({
            id: `net-${statusCode}`,
            statusCode,
            statusText: statusCode >= 300 ? "Redirect" : "OK",
            confirmedFailure: false,
          })
        );
        expect(issue).toBeNull();
      }
    });

    it("does not classify status 0 without supporting failure evidence", () => {
      const unconfirmedExplicitFalse = classifyNetworkRequest(
        makeRequest({
          id: "net-zero-false",
          statusCode: 0,
          statusText: "",
          hasStatusCode: true,
          confirmedFailure: false,
          success: false,
        })
      );
      const unconfirmedPartial = classifyNetworkRequest({
        id: "net-zero-partial",
        url: "https://example.com/opaque",
        method: "GET",
        statusCode: 0,
        statusText: "",
        timestamp: 1700000000700,
      });
      const abortedWithoutConfirmation = classifyNetworkRequest(
        makeRequest({
          id: "net-aborted",
          statusCode: 0,
          statusText: "aborted",
          hasStatusCode: true,
          confirmedFailure: false,
          success: false,
        })
      );

      expect(unconfirmedExplicitFalse).toBeNull();
      expect(unconfirmedPartial).toBeNull();
      expect(abortedWithoutConfirmation).toBeNull();
    });

    it("does not treat a resolved fetch Promise (success: true) as proof of HTTP success", () => {
      const fetch404 = classifyNetworkRequest(
        makeRequest({
          id: "net-fetch-404",
          resourceType: "fetch",
          statusCode: 404,
          statusText: "Not Found",
          success: true,
        })
      );
      const fetch500 = classifyNetworkRequest(
        makeRequest({
          id: "net-fetch-500",
          resourceType: "fetch",
          statusCode: 500,
          statusText: "Internal Server Error",
          success: true,
        })
      );

      expect(fetch404?.category).toBe("client-error");
      expect(fetch404?.title).toBe("HTTP 404 Resource Not Found");

      expect(fetch500?.category).toBe("server-error");
      expect(fetch500?.title).toBe("HTTP 500 Server Error");
    });
  });

  describe("URL sanitization and malformed data safety", () => {
    it("sanitizes query parameters, fragments, credentials, and sensitive statusText", () => {
      const issue = classifyNetworkRequest(
        makeRequest({
          id: "net-sanitize",
          url: "https://alice:s3cr3t@api.example.com/v1/orders?token=secret123&api_key=xyz#receipt",
          method: "post",
          statusCode: 401,
          statusText: "Unauthorized token=supersecret Bearer abcdef12345",
          success: false,
        })
      );

      expect(issue).not.toBeNull();
      expect(issue?.message).not.toMatch(
        /s3cr3t|secret123|xyz|receipt|abcdef12345|supersecret/
      );
      expect(issue?.message).toMatch(/https:\/\/api\.example\.com\/v1\/orders/);
      if (issue?.metadata?.kind === "network") {
        expect(issue.metadata.url).toBe("https://api.example.com/v1/orders");
        expect(issue.metadata.method).toBe("POST");
        expect(issue.metadata.statusText ?? "").not.toMatch(
          /supersecret|abcdef12345/
        );
      }
    });

    it("handles missing or malformed network data safely without throwing", () => {
      expect(classifyNetworkRequest(null as unknown as NetworkRequest)).toBeNull();
      expect(
        classifyNetworkRequest(undefined as unknown as NetworkRequest)
      ).toBeNull();
      expect(classifyNetworkRequest([] as unknown as NetworkRequest)).toBeNull();
      expect(
        classifyNetworkRequest(
          makeRequest({
            statusCode: Number.NaN,
            confirmedFailure: false,
          })
        )
      ).toBeNull();
      expect(
        classifyNetworkRequest(
          makeRequest({
            statusCode: 999,
            confirmedFailure: false,
          })
        )
      ).toBeNull();
      expect(
        classifyNetworkRequest(
          makeRequest({
            statusCode: 500,
            hasStatusCode: false,
            confirmedFailure: false,
          })
        )
      ).toBeNull();

      const partialFailure = classifyNetworkRequest({
        statusCode: 503,
        url: "   ",
        method: "",
        duration: -15,
        timestamp: -1,
        resourceType: "custom-type" as NetworkRequest["resourceType"],
      });

      expect(partialFailure).not.toBeNull();
      expect(partialFailure?.source).toBe("network");
      expect(partialFailure?.category).toBe("server-error");
      expect((partialFailure?.timestamp ?? 0) > 0).toBe(true);
      expect(partialFailure?.metadata?.kind).toBe("network");
      if (partialFailure?.metadata?.kind === "network") {
        expect(partialFailure.metadata.url).toBe("unknown");
        expect(partialFailure.metadata.method).toBe("GET");
        expect(partialFailure.metadata.duration).toBeUndefined();
        expect(partialFailure.metadata.resourceType).toBe("other");
      }
    });
  });

  describe("NetworkCollectorEvent integration and Stage 5.3 scope", () => {
    it("converts NETWORK_COLLECTOR_CAPTURED and NETWORK_COLLECTOR_SNAPSHOT events", () => {
      const capturedErrorEvent: NetworkCollectorEvent = {
        type: "NETWORK_COLLECTOR_CAPTURED",
        request: makeRequest({
          id: "evt-404",
          statusCode: 404,
          statusText: "Not Found",
          success: false,
        }),
      };
      const capturedRedirectEvent: NetworkCollectorEvent = {
        type: "NETWORK_COLLECTOR_CAPTURED",
        request: makeRequest({
          id: "evt-302",
          statusCode: 302,
          statusText: "Found",
          success: true,
        }),
      };
      const snapshotEvent: NetworkCollectorEvent = {
        type: "NETWORK_COLLECTOR_SNAPSHOT",
        snapshot: {
          state: "active",
          requests: [
            makeRequest({ id: "s-200", statusCode: 200 }),
            makeRequest({ id: "s-302", statusCode: 302 }),
            makeRequest({
              id: "s-401",
              statusCode: 401,
              statusText: "Unauthorized",
              success: false,
            }),
            makeRequest({
              id: "s-503",
              statusCode: 503,
              statusText: "Service Unavailable",
              success: false,
            }),
            makeRequest({
              id: "s-0-unconfirmed",
              statusCode: 0,
              statusText: "",
              confirmedFailure: false,
              success: false,
            }),
            makeRequest({
              id: "s-0-confirmed",
              statusCode: 0,
              statusText: "net::ERR_CONNECTION_REFUSED",
              confirmedFailure: true,
              success: false,
            }),
          ],
        },
      };

      const capturedIssues = classifyNetworkCollectorEvents([
        capturedErrorEvent,
        capturedRedirectEvent,
      ]);
      expect(capturedIssues).toHaveLength(1);
      expect(capturedIssues[0]?.category).toBe("client-error");

      const snapshotIssues = classifyNetworkCollectorEvent(snapshotEvent);
      expect(snapshotIssues.map((issue) => issue.id)).toEqual([
        "net-issue-s-401",
        "net-issue-s-503",
        "net-issue-s-0-confirmed",
      ]);
    });

    it("remains deterministic and excludes deduplication, severity scoring, and recommendations", () => {
      const duplicateA = makeRequest({
        id: "dup-1",
        url: "https://api.example.com/v1/data",
        statusCode: 404,
        statusText: "Not Found",
        timestamp: 1700000001000,
      });
      const duplicateB = makeRequest({
        id: "dup-2",
        url: "https://api.example.com/v1/data",
        statusCode: 503,
        statusText: "Service Unavailable",
        timestamp: 1700000002000,
      });
      const duplicateC = makeRequest({
        id: "dup-3",
        url: "https://api.example.com/v1/data",
        statusCode: 404,
        statusText: "Not Found",
        timestamp: 1700000003000,
      });

      const firstRun = classifyNetworkRequests([
        duplicateA,
        duplicateB,
        duplicateC,
      ]);
      const secondRun = classifyNetworkRequests([
        duplicateA,
        duplicateB,
        duplicateC,
      ]);

      expect(firstRun).toEqual(secondRun);
      expect(firstRun).toHaveLength(3);
      for (const issue of firstRun) {
        expect(issue.occurrenceCount).toBe(1);
        expect(issue.severity).toBe("medium");
        expect(issue.recommendation).toBeUndefined();
      }
    });
  });
});
