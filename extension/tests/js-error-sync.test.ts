import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient, type FetchLike } from "../src/services/api-client.ts";
import {
  buildJavaScriptEventsPayload,
  createJavaScriptErrorSyncService,
  resolveSanitizedPageUrl,
} from "../src/services/js-error-sync.ts";
import { normalizeCapturedError } from "../src/shared/messaging.ts";
import type {
  ErrorCollectorSnapshot,
  JavaScriptErrorRecord,
  JavaScriptEventResponse,
} from "../src/shared/types.ts";

function makeSnapshot(errors: JavaScriptErrorRecord[]): ErrorCollectorSnapshot {
  return {
    state: "active",
    errors,
    lastUpdatedAt: 1700000010000,
  };
}

function makeAcceptedResponse(
  requestBody: { pageUrl: string; events: JavaScriptErrorRecord[] },
  requestId = "js-req-1"
): JavaScriptEventResponse {
  const fingerprints = new Set(requestBody.events.map((e) => e.fingerprint));
  const totalOccurrences = requestBody.events.reduce(
    (sum, e) => sum + e.occurrenceCount,
    0
  );
  return {
    status: "accepted",
    eventType: "javascript",
    requestId,
    receivedAt: 1700000020000,
    pageUrl: requestBody.pageUrl,
    acceptedCount: requestBody.events.length,
    summary: {
      uniqueFingerprints: fingerprints.size,
      totalOccurrences,
      uncaughtErrorCount: requestBody.events.filter(
        (e) => e.source === "uncaught-error"
      ).length,
      unhandledRejectionCount: requestBody.events.filter(
        (e) => e.source === "unhandled-rejection"
      ).length,
      severityCounts: {
        critical: 0,
        high: requestBody.events.filter((e) => e.severity === "High").length,
        medium: requestBody.events.filter((e) => e.severity === "Medium").length,
        low: 0,
      },
    },
  };
}

describe("Stage 7.4.2: JavaScript error backend sync", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds schema-exact sanitized JavaScriptEventsRequest for ReferenceError, TypeError, and unhandled Promise rejection", () => {
    const refErr = normalizeCapturedError(
      {
        message: "foo is not defined",
        errorType: "ReferenceError",
        source: "uncaught-error",
        filename: "https://user:pass@app.example.com/main.js?token=secret#line",
        lineNumber: 12,
        columnNumber: 5,
        stack: "ReferenceError: foo is not defined\n    at main.js:12:5",
        timestamp: 1700000001000,
      },
      "err-1"
    );
    const typeErr = normalizeCapturedError(
      {
        message: "Cannot read properties of null (reading 'id')",
        errorType: "TypeError",
        source: "uncaught-error",
        filename: "https://app.example.com/checkout.js",
        lineNumber: 42,
        columnNumber: 9,
        timestamp: 1700000002000,
      },
      "err-2"
    );
    const rejectionErr = normalizeCapturedError(
      {
        message: "Unhandled promise rejection: Bearer secretToken123",
        errorType: "Error",
        source: "unhandled-rejection",
        filename: "https://app.example.com/api.js?auth=xyz",
        lineNumber: 88,
        columnNumber: 3,
        timestamp: 1700000003000,
      },
      "err-3"
    );

    const payload = buildJavaScriptEventsPayload(
      [refErr, typeErr, rejectionErr],
      "https://user:pass@app.example.com/checkout?session=secret#top",
      1700000010000
    );

    expect(payload.contractVersion).toBe("1.0.0");
    expect(payload.capturedAt).toBe(1700000010000);
    expect(payload.pageUrl).toBe("https://app.example.com/checkout");
    expect(payload.events).toHaveLength(3);
    expect(payload.events[0]?.errorType).toBe("ReferenceError");
    expect(payload.events[0]?.filename).toBe("https://app.example.com/main.js");
    expect(payload.events[1]?.errorType).toBe("TypeError");
    expect(payload.events[2]?.source).toBe("unhandled-rejection");
    expect(payload.events[2]?.message).toContain("Bearer [REDACTED]");
    expect(resolveSanitizedPageUrl([typeErr])).toBe(
      "https://app.example.com/checkout.js"
    );
    expect(resolveSanitizedPageUrl([])).toBe("unknown");
  });

  it("submits ReferenceError, TypeError, and unhandled rejection batch to POST /api/v1/events/javascript and avoids duplicate submissions", async () => {
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as {
        pageUrl: string;
        events: JavaScriptErrorRecord[];
      };
      return new Response(JSON.stringify(makeAcceptedResponse(parsed)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const client = createApiClient({ fetchFn: fetchMock });
    const sync = createJavaScriptErrorSyncService({
      client,
      debounceMs: 0,
    });

    const refErr = normalizeCapturedError(
      {
        message: "missingVar is not defined",
        errorType: "ReferenceError",
        source: "uncaught-error",
        filename: "https://app.example.com/main.js",
        lineNumber: 10,
        columnNumber: 2,
        timestamp: 1700000001000,
      },
      "err-1"
    );
    const rejErr = normalizeCapturedError(
      {
        message: "Async fetch failed",
        errorType: "TypeError",
        source: "unhandled-rejection",
        filename: "https://app.example.com/api.js",
        lineNumber: 25,
        columnNumber: 6,
        timestamp: 1700000002000,
      },
      "err-2"
    );

    sync.enqueueSnapshot(makeSnapshot([refErr, rejErr]));
    await sync.flushNow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe("http://127.0.0.1:8000/api/v1/events/javascript");
    expect(calledInit?.method).toBe("POST");
    expect(sync.getStatus()).toMatchObject({
      state: "synced",
      submittedCount: 2,
      pendingCount: 0,
      lastRequestId: "js-req-1",
    });

    // Re-enqueuing exact same snapshot must NOT trigger a duplicate submission
    sync.enqueueSnapshot(makeSnapshot([refErr, rejErr]));
    await sync.flushNow();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Repeating same error updates occurrenceCount -> only updated record is sent
    const updatedRefErr: JavaScriptErrorRecord = {
      ...refErr,
      occurrenceCount: 2,
      lastSeenAt: 1700000009000,
    };
    sync.enqueueSnapshot(makeSnapshot([updatedRefErr, rejErr]));
    await sync.flushNow();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondPayload = JSON.parse(
      String(fetchMock.mock.calls[1]?.[1]?.body)
    ) as { events: JavaScriptErrorRecord[] };
    expect(secondPayload.events).toHaveLength(1);
    expect(secondPayload.events[0]?.occurrenceCount).toBe(2);
    expect(sync.getStatus().submittedCount).toBe(3);

    sync.dispose();
  });

  it("handles backend unavailable gracefully with cooldown backoff and recovers on manual flush", async () => {
    let serverOnline = false;
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      if (!serverOnline) {
        throw new TypeError("fetch failed");
      }
      const parsed = JSON.parse(String(init?.body)) as {
        pageUrl: string;
        events: JavaScriptErrorRecord[];
      };
      return new Response(
        JSON.stringify(makeAcceptedResponse(parsed, "js-recovered")),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    let currentTime = 1_000_000;
    const sync = createJavaScriptErrorSyncService({
      client: createApiClient({ fetchFn: fetchMock }),
      debounceMs: 0,
      unavailableCooldownMs: 10_000,
      now: () => currentTime,
    });

    const err = normalizeCapturedError(
      {
        message: "Cannot set properties of undefined",
        errorType: "TypeError",
        source: "uncaught-error",
        filename: "https://app.example.com/ui.js",
        timestamp: 1_000_000,
      },
      "err-1"
    );

    sync.enqueueSnapshot(makeSnapshot([err]));
    await sync.flushNow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sync.getStatus()).toMatchObject({
      state: "unavailable",
      submittedCount: 0,
      pendingCount: 1,
    });

    // Subsequent poll updates within cooldown must NOT hammer offline backend
    currentTime += 1000;
    sync.enqueueSnapshot(makeSnapshot([{ ...err, occurrenceCount: 2, lastSeenAt: currentTime }]));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Backend comes online + explicit flushNow() succeeds and preserves submitted confirmation
    serverOnline = true;
    await sync.flushNow();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sync.getStatus()).toMatchObject({
      state: "synced",
      submittedCount: 1,
      pendingCount: 0,
      lastRequestId: "js-recovered",
    });

    sync.dispose();
  });

  it("handles HTTP 422 / malformed backend responses without claiming submission or throwing rejections", async () => {
    const fetch422 = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({ detail: "Validation error on events[0].pageUrl" }),
        { status: 422, statusText: "Unprocessable Content" }
      );
    });

    let unhandledRejections = 0;
    const onUnhandled = () => {
      unhandledRejections += 1;
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const sync = createJavaScriptErrorSyncService({
        client: createApiClient({ fetchFn: fetch422 }),
        debounceMs: 0,
      });

      const err = normalizeCapturedError(
        {
          message: "Bad payload test",
          errorType: "Error",
          source: "uncaught-error",
          timestamp: 1700000001000,
        },
        "err-bad"
      );

      sync.enqueueSnapshot(makeSnapshot([err]));
      await sync.flushNow();

      expect(sync.getStatus().state).toBe("error");
      expect(sync.getStatus().submittedCount).toBe(0);
      expect(sync.getStatus().pendingCount).toBe(1);
      expect(sync.getStatus().errorMessage).toContain("422");

      // Clearing errors resets pending & submitted sync state cleanly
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
