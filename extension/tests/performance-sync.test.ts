import { afterEach, describe, expect, it, vi } from "vitest";
import { createPerformanceCollector } from "../src/collectors/performance-collector.ts";
import { createApiClient, type FetchLike } from "../src/services/api-client.ts";
import {
  buildPerformanceEventsPayload,
  createPerformanceEventSyncService,
  resolveSanitizedPerformancePageUrl,
} from "../src/services/performance-sync.ts";
import type {
  PerformanceAnalysisRequest,
  PerformanceEventResponse,
  RawPagePerformancePayload,
} from "../src/shared/types.ts";

function makeRawPayload(
  overrides: Partial<RawPagePerformancePayload> = {}
): RawPagePerformancePayload {
  return {
    sessionId: "sess-1",
    pageUrl: "https://user:pass@app.example.com/checkout?token=secret#step",
    supported: {
      lcp: true,
      inp: true,
      cls: true,
      longtask: true,
      resource: true,
      navigation: true,
      paint: true,
    },
    navigation: {
      timestamp: 1_700_000_000_000,
      ttfbMs: 110,
      domInteractiveMs: 320,
      domContentLoadedMs: 440,
      loadEventMs: 820,
      fcpMs: 260,
    },
    lcp: { valueMs: 1150, isFinalized: true, candidateCount: 1 },
    inp: { valueMs: 42, interactionCount: 1 },
    cls: { value: 0.02, shiftCount: 0, windowCount: 0 },
    longTasks: [],
    resources: [
      {
        url: "https://cdn.example.com/app.css?v=1",
        initiatorType: "link",
        startTimeMs: 40,
        durationMs: 65,
        transferSize: 12000,
        hasDetailedTiming: true,
        timestamp: 1_700_000_000_040,
      },
    ],
    timelineEvents: [],
    ...overrides,
  };
}

function makeAcceptedPerfResponse(
  req: PerformanceAnalysisRequest,
  requestId = "perf-req-1"
): PerformanceEventResponse {
  const unavailableMetrics: Array<"lcp" | "inp" | "cls"> = [];
  if (req.measurements.coreWebVitals.lcp.value === null) {
    unavailableMetrics.push("lcp");
  }
  if (req.measurements.coreWebVitals.inp.value === null) {
    unavailableMetrics.push("inp");
  }
  if (req.measurements.coreWebVitals.cls.value === null) {
    unavailableMetrics.push("cls");
  }
  return {
    status: "accepted",
    eventType: "performance",
    requestId,
    receivedAt: 1_700_000_020_000,
    pageUrl: req.pageContext.pageUrl,
    summary: {
      overallAssessment: req.measurements.overallAssessment,
      navigationsCount: req.measurements.navigations.length,
      resourcesObserved: req.measurements.resourceSummary.totalResourcesObserved,
      longTasksCount: req.measurements.longTaskSummary.count,
      findingsCount: req.deterministicFindings.length,
      unavailableMetrics,
    },
  };
}

describe("Stage 7.4.4: Performance telemetry backend sync", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ignores empty idle snapshots with no observed measurements", () => {
    const emptySnapshot = createPerformanceCollector().getSnapshot();
    expect(buildPerformanceEventsPayload(emptySnapshot)).toBeNull();
  });

  it("builds valid sanitized payloads for normal pages with zero long tasks (maxDurationMs: null) and unavailable INP", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(
      makeRawPayload({
        inp: { valueMs: null, interactionCount: 0 },
        longTasks: [],
      })
    );
    const snapshot = { ...collector.getSnapshot(), state: "active" as const };
    const payload = buildPerformanceEventsPayload(
      snapshot,
      "https://user:pass@app.example.com/checkout?session=xyz#hash",
      1_700_000_010_000
    );

    expect(payload).not.toBeNull();
    expect(payload?.pageContext.pageUrl).toBe(
      "https://app.example.com/checkout"
    );
    expect(payload?.pageContext.measurementScope).toBe(
      "single-browser-lab-session"
    );
    // Unavailable INP stays null (never 0) with rating "unavailable"
    expect(payload?.measurements.coreWebVitals.inp.value).toBeNull();
    expect(payload?.measurements.coreWebVitals.inp.rating).toBe("unavailable");
    // Empty long-task list uses maxDurationMs: null (never 0)
    expect(payload?.measurements.longTaskSummary).toEqual({
      count: 0,
      totalBlockingTimeMs: 0,
      maxDurationMs: null,
      isRepeated: false,
      rating: "good",
    });
    expect(payload?.measurements.slowestResources[0]?.url).toBe(
      "https://cdn.example.com/app.css"
    );
    expect(resolveSanitizedPerformancePageUrl(snapshot)).toBe(
      "https://app.example.com/checkout"
    );
  });

  it("covers slow loading, main-thread blocking, layout shifts, and resource overload payloads cleanly", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(
      makeRawPayload({
        lcp: { valueMs: 4160, isFinalized: true, candidateCount: 2 },
        cls: { value: 0.33, shiftCount: 2, windowCount: 1 },
        longTasks: [
          {
            startTimeMs: 500,
            durationMs: 120,
            containerType: "window",
            timestamp: 1_700_000_000_500,
          },
          {
            startTimeMs: 700,
            durationMs: 140,
            containerType: "window",
            timestamp: 1_700_000_000_700,
          },
          {
            startTimeMs: 920,
            durationMs: 160,
            containerType: "window",
            timestamp: 1_700_000_000_920,
          },
        ],
        resources: [
          {
            url: "https://cdn.example.com/slow-hero.svg?delay=2700",
            initiatorType: "img",
            startTimeMs: 1200,
            durationMs: 2720,
            transferSize: 980,
            hasDetailedTiming: true,
            timestamp: 1_700_000_001_200,
          },
          {
            url: "https://cdn.example.com/large-bundle.js",
            initiatorType: "script",
            startTimeMs: 60,
            durationMs: 540,
            transferSize: 588082,
            hasDetailedTiming: true,
            timestamp: 1_700_000_000_060,
          },
        ],
      })
    );

    const payload = buildPerformanceEventsPayload({
      ...collector.getSnapshot(),
      state: "active",
    });

    expect(payload).not.toBeNull();
    expect(payload?.measurements.overallAssessment).toBe("degraded");
    expect(payload?.measurements.longTaskSummary).toMatchObject({
      count: 3,
      totalBlockingTimeMs: 70 + 90 + 110,
      maxDurationMs: 160,
      isRepeated: true,
      rating: "poor",
    });
    expect(payload?.measurements.longTasks).toHaveLength(3);
    expect(
      payload?.deterministicFindings.some((f) => f.id === "cwv:lcp")
    ).toBe(true);
    expect(
      payload?.deterministicFindings.some((f) => f.id === "cwv:cls")
    ).toBe(true);
    expect(
      payload?.deterministicFindings.some((f) => f.id === "long-task:repeated")
    ).toBe(true);
    expect(
      payload?.deterministicFindings.some((f) =>
        f.id.startsWith("resource:size:")
      )
    ).toBe(true);
  });

  it("submits performance telemetry once per distinct telemetry digest and avoids duplicate transmissions", async () => {
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const parsed = JSON.parse(
        String(init?.body)
      ) as PerformanceAnalysisRequest;
      return new Response(
        JSON.stringify(makeAcceptedPerfResponse(parsed, "perf-1")),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const sync = createPerformanceEventSyncService({
      client: createApiClient({ fetchFn: fetchMock }),
      debounceMs: 0,
    });

    const collector = createPerformanceCollector();
    collector.ingestPayload(makeRawPayload());
    const snap1 = { ...collector.getSnapshot(), state: "active" as const };

    sync.enqueueSnapshot(snap1);
    await sync.flushNow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe("http://127.0.0.1:8000/api/v1/events/performance");
    expect(calledInit?.method).toBe("POST");
    expect(sync.getStatus()).toMatchObject({
      state: "synced",
      submittedCount: 1,
      pendingCount: 0,
      lastRequestId: "perf-1",
    });

    // Re-enqueuing unchanged snapshot must NOT cause a duplicate POST
    sync.enqueueSnapshot(snap1);
    await sync.flushNow();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // New user interaction changes INP -> triggers exactly one new POST
    collector.ingestPayload(
      makeRawPayload({ inp: { valueMs: 245, interactionCount: 2 } })
    );
    sync.enqueueSnapshot({
      ...collector.getSnapshot(),
      state: "active" as const,
    });
    await sync.flushNow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sync.getStatus().submittedCount).toBe(2);

    sync.dispose();
  });

  it("handles backend unavailable gracefully with cooldown backoff and recovers on manual flush", async () => {
    let online = false;
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      if (!online) {
        throw new TypeError("fetch failed");
      }
      const parsed = JSON.parse(
        String(init?.body)
      ) as PerformanceAnalysisRequest;
      return new Response(
        JSON.stringify(makeAcceptedPerfResponse(parsed, "perf-recovered")),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    let nowMs = 3_000_000;
    const sync = createPerformanceEventSyncService({
      client: createApiClient({ fetchFn: fetchMock }),
      debounceMs: 0,
      unavailableCooldownMs: 10_000,
      now: () => nowMs,
    });

    const collector = createPerformanceCollector();
    collector.ingestPayload(makeRawPayload());
    sync.enqueueSnapshot({
      ...collector.getSnapshot(),
      state: "active" as const,
    });
    await sync.flushNow();

    expect(sync.getStatus()).toMatchObject({
      state: "unavailable",
      submittedCount: 0,
      pendingCount: 1,
    });

    // Update within cooldown should not hit stopped backend
    nowMs += 2000;
    collector.ingestPayload(
      makeRawPayload({ inp: { valueMs: 190, interactionCount: 1 } })
    );
    sync.enqueueSnapshot({
      ...collector.getSnapshot(),
      state: "active" as const,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    online = true;
    await sync.flushNow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sync.getStatus()).toMatchObject({
      state: "synced",
      submittedCount: 1,
      pendingCount: 0,
      lastRequestId: "perf-recovered",
    });

    sync.reset();
    expect(sync.getStatus()).toEqual({
      state: "idle",
      submittedCount: 0,
      pendingCount: 0,
    });

    sync.dispose();
  });
});
