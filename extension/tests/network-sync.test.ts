import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient, type FetchLike } from "../src/services/api-client.ts";
import {
  buildNetworkEventsPayload,
  createNetworkEventSyncService,
  resolveSanitizedNetworkPageUrl,
} from "../src/services/network-sync.ts";
import { normalizeNetworkRequest } from "../src/shared/messaging.ts";
import type {
  NetworkCollectorSnapshot,
  NetworkEventResponse,
  NetworkRequest,
} from "../src/shared/types.ts";

function makeSnapshot(requests: NetworkRequest[]): NetworkCollectorSnapshot {
  return {
    state: "active",
    requests,
    lastUpdatedAt: 1700000010000,
  };
}

function makeAcceptedResponse(
  requestBody: { pageUrl: string; requests: NetworkRequest[] },
  requestId = "net-req-1"
): NetworkEventResponse {
  const reqs = requestBody.requests;
  const avgDurationMs = Math.round(
    reqs.reduce((sum, r) => sum + r.duration, 0) / reqs.length
  );
  return {
    status: "accepted",
    eventType: "network",
    requestId,
    receivedAt: 1700000020000,
    pageUrl: requestBody.pageUrl,
    acceptedCount: reqs.length,
    summary: {
      failedCount: reqs.filter((r) => r.confirmedFailure || r.statusCode >= 400)
        .length,
      clientErrorCount: reqs.filter(
        (r) => r.statusCode >= 400 && r.statusCode < 500
      ).length,
      serverErrorCount: reqs.filter(
        (r) => r.statusCode >= 500 && r.statusCode < 600
      ).length,
      networkFailureCount: reqs.filter(
        (r) => r.confirmedFailure && (!r.hasStatusCode || r.statusCode === 0)
      ).length,
      avgDurationMs,
    },
  };
}

describe("Stage 7.4.3: Network event backend sync", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds sanitized payloads preserving 200, 404, 500, slow requests, and status-less network failures", () => {
    const okReq = normalizeNetworkRequest(
      {
        url: "https://user:secret@api.example.com/session?token=abc#v1",
        method: "get",
        statusCode: 200,
        statusText: "OK",
        resourceType: "fetch",
        duration: 28,
        timestamp: 1700000001000,
        hasStatusCode: true,
        confirmedFailure: false,
      },
      "net-200"
    );
    const err404 = normalizeNetworkRequest(
      {
        url: "https://api.example.com/missing?debug=1",
        method: "GET",
        statusCode: 404,
        statusText: "Not Found",
        resourceType: "fetch",
        duration: 42,
        timestamp: 1700000002000,
        hasStatusCode: true,
        confirmedFailure: false,
      },
      "net-404"
    );
    const err500 = normalizeNetworkRequest(
      {
        url: "https://api.example.com/orders",
        method: "POST",
        statusCode: 500,
        statusText: "Internal Server Error",
        resourceType: "xhr",
        duration: 190,
        timestamp: 1700000003000,
        hasStatusCode: true,
        confirmedFailure: false,
      },
      "net-500"
    );
    const slowReq = normalizeNetworkRequest(
      {
        url: "https://cdn.example.com/heavy.js",
        method: "GET",
        statusCode: 200,
        statusText: "OK",
        resourceType: "script",
        duration: 2450,
        timestamp: 1700000004000,
        hasStatusCode: true,
        confirmedFailure: false,
      },
      "net-slow"
    );
    const failedDns = normalizeNetworkRequest(
      {
        url: "https://down.example.com/ping?auth=xyz",
        method: "GET",
        statusText: "",
        resourceType: "fetch",
        duration: 145,
        timestamp: 1700000005000,
        hasStatusCode: false,
        confirmedFailure: true,
        errorReason: "net::ERR_NAME_NOT_RESOLVED",
      },
      "net-fail"
    );

    const payload = buildNetworkEventsPayload(
      [okReq, err404, err500, slowReq, failedDns],
      "https://user:pass@app.example.com/checkout?token=secret#frag",
      1700000010000
    );

    expect(payload.contractVersion).toBe("1.0.0");
    expect(payload.pageUrl).toBe("https://app.example.com/checkout");
    expect(payload.requests).toHaveLength(5);
    expect(payload.requests[0]?.url).toBe("https://api.example.com/session");
    // 404 and 500 remain HTTP responses (not network failures)
    expect(payload.requests[1]?.confirmedFailure).toBe(false);
    expect(payload.requests[2]?.confirmedFailure).toBe(false);
    // Slow request duration preserved accurately
    expect(payload.requests[3]?.duration).toBe(2450);
    // Failed request without HTTP response does NOT invent a 500 status code
    expect(payload.requests[4]?.hasStatusCode).toBe(false);
    expect(payload.requests[4]?.statusCode).toBe(0);
    expect(payload.requests[4]?.confirmedFailure).toBe(true);
    expect(payload.requests[4]?.errorReason).toBe("net::ERR_NAME_NOT_RESOLVED");

    expect(resolveSanitizedNetworkPageUrl([okReq])).toBe(
      "https://api.example.com"
    );
    expect(resolveSanitizedNetworkPageUrl([])).toBe("unknown");
  });

  it("submits multiple requests, skips snapshot duplicates, yet delivers genuinely repeated requests", async () => {
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as {
        pageUrl: string;
        requests: NetworkRequest[];
      };
      return new Response(JSON.stringify(makeAcceptedResponse(parsed)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const sync = createNetworkEventSyncService({
      client: createApiClient({ fetchFn: fetchMock }),
      debounceMs: 0,
    });

    const req1 = normalizeNetworkRequest(
      {
        url: "https://api.example.com/orders",
        method: "GET",
        statusCode: 200,
        statusText: "OK",
        resourceType: "fetch",
        duration: 35,
        timestamp: 1700000001000,
        hasStatusCode: true,
        confirmedFailure: false,
      },
      "net-1"
    );
    const req404 = normalizeNetworkRequest(
      {
        url: "https://api.example.com/missing",
        method: "GET",
        statusCode: 404,
        statusText: "Not Found",
        resourceType: "fetch",
        duration: 40,
        timestamp: 1700000002000,
        hasStatusCode: true,
        confirmedFailure: false,
      },
      "net-2"
    );

    sync.enqueueSnapshot(makeSnapshot([req1, req404]));
    await sync.flushNow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe("http://127.0.0.1:8000/api/v1/events/network");
    expect(calledInit?.method).toBe("POST");
    expect(sync.getStatus()).toMatchObject({
      state: "synced",
      submittedCount: 2,
      pendingCount: 0,
      lastRequestId: "net-req-1",
    });

    // Re-enqueuing unchanged snapshot must NOT cause duplicate submission
    sync.enqueueSnapshot(makeSnapshot([req1, req404]));
    await sync.flushNow();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Genuinely repeated request to same URL gets a new id ("net-3") -> only net-3 is sent
    const repeatedReq1: NetworkRequest = {
      ...req1,
      id: "net-3",
      timestamp: 1700000009000,
    };
    sync.enqueueSnapshot(makeSnapshot([req1, req404, repeatedReq1]));
    await sync.flushNow();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondPayload = JSON.parse(
      String(fetchMock.mock.calls[1]?.[1]?.body)
    ) as { requests: NetworkRequest[] };
    expect(secondPayload.requests).toHaveLength(1);
    expect(secondPayload.requests[0]?.id).toBe("net-3");
    expect(sync.getStatus().submittedCount).toBe(3);

    sync.dispose();
  });

  it("handles backend unavailable gracefully with cooldown backoff and recovers cleanly", async () => {
    let online = false;
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      if (!online) {
        throw new TypeError("fetch failed");
      }
      const parsed = JSON.parse(String(init?.body)) as {
        pageUrl: string;
        requests: NetworkRequest[];
      };
      return new Response(
        JSON.stringify(makeAcceptedResponse(parsed, "net-recovered")),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    let nowMs = 2_000_000;
    const sync = createNetworkEventSyncService({
      client: createApiClient({ fetchFn: fetchMock }),
      debounceMs: 0,
      unavailableCooldownMs: 10_000,
      now: () => nowMs,
    });

    const req500 = normalizeNetworkRequest(
      {
        url: "https://api.example.com/checkout",
        method: "POST",
        statusCode: 500,
        statusText: "Internal Server Error",
        resourceType: "fetch",
        duration: 120,
        timestamp: nowMs,
        hasStatusCode: true,
        confirmedFailure: false,
      },
      "net-500"
    );

    sync.enqueueSnapshot(makeSnapshot([req500]));
    await sync.flushNow();

    expect(sync.getStatus()).toMatchObject({
      state: "unavailable",
      submittedCount: 0,
      pendingCount: 1,
    });

    // Polling during cooldown does not flood stopped backend
    nowMs += 1500;
    sync.enqueueSnapshot(makeSnapshot([req500, { ...req500, id: "net-500-2" }]));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    online = true;
    await sync.flushNow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sync.getStatus()).toMatchObject({
      state: "synced",
      submittedCount: 2,
      pendingCount: 0,
      lastRequestId: "net-recovered",
    });

    sync.dispose();
  });

  it("handles invalid backend responses safely without unhandled rejections or false confirmations", async () => {
    const fetch422 = vi.fn<FetchLike>(async () => {
      return new Response(JSON.stringify({ detail: "Invalid network batch" }), {
        status: 422,
        statusText: "Unprocessable Content",
      });
    });

    let unhandledRejections = 0;
    const onUnhandled = () => {
      unhandledRejections += 1;
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const sync = createNetworkEventSyncService({
        client: createApiClient({ fetchFn: fetch422 }),
        debounceMs: 0,
      });

      const req = normalizeNetworkRequest(
        {
          url: "https://api.example.com/fail",
          method: "GET",
          statusCode: 0,
          statusText: "Failed",
          resourceType: "fetch",
          duration: 15,
          timestamp: 1700000001000,
          hasStatusCode: false,
          confirmedFailure: true,
          errorReason: "net::ERR_CONNECTION_REFUSED",
        },
        "net-err"
      );

      sync.enqueueSnapshot(makeSnapshot([req]));
      await sync.flushNow();

      expect(sync.getStatus().state).toBe("error");
      expect(sync.getStatus().submittedCount).toBe(0);
      expect(sync.getStatus().pendingCount).toBe(1);

      sync.reset();
      expect(sync.getStatus()).toEqual({
        state: "idle",
        submittedCount: 0,
        pendingCount: 0,
      });
      expect(unhandledRejections).toBe(0);

      sync.dispose();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
