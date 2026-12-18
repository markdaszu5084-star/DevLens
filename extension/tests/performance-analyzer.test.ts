import { describe, expect, it } from "vitest";
import { analyzePerformanceSnapshot } from "../src/analysis/performance-analyzer.ts";
import { createPerformanceCollector } from "../src/collectors/performance-collector.ts";
import type { RawPagePerformancePayload } from "../src/shared/types.ts";

function createPayload(
  overrides: Partial<RawPagePerformancePayload> = {}
): RawPagePerformancePayload {
  return {
    sessionId: "sess-1",
    pageUrl: "https://app.example.com/",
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
      ttfbMs: 150,
      domInteractiveMs: 380,
      domContentLoadedMs: 520,
      loadEventMs: 920,
      fcpMs: 310,
    },
    lcp: { valueMs: 1800, isFinalized: true, candidateCount: 1 },
    inp: { valueMs: null, interactionCount: 0 },
    cls: { value: 0, shiftCount: 0, windowCount: 0 },
    longTasks: [],
    resources: [],
    timelineEvents: [],
    ...overrides,
  };
}

describe("Stage 6.P2: Performance analysis and CWV thresholds", () => {
  it("evaluates Core Web Vitals boundaries strictly and guards single-navigation trends", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(
      createPayload({
        lcp: { valueMs: 2500, isFinalized: true, candidateCount: 1 },
        inp: { valueMs: 200, interactionCount: 2 },
        cls: { value: 0.1, shiftCount: 1, windowCount: 1 },
      })
    );

    const report = analyzePerformanceSnapshot(collector.getSnapshot(), "session");
    expect(report.kpis.lcp.rating).toBe("good");
    expect(report.kpis.inp.rating).toBe("good");
    expect(report.kpis.cls.rating).toBe("good");
    expect(report.kpis.avgResourceDurationMs).toBeNull();
    expect(report.navigationTrend.available).toBe(false);
    expect(report.cwvTrend.available).toBe(false);
    expect(report.recommendations).toHaveLength(0);
  });

  it("flags Poor CWV metrics, long tasks, TTFB, slow assets, and generates rule-based recommendations", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(
      createPayload({
        sessionId: "sess-1",
        navigation: {
          timestamp: 1_700_000_000_000,
          ttfbMs: 950,
          domInteractiveMs: 1400,
          domContentLoadedMs: 1900,
          loadEventMs: 4200,
          fcpMs: 1200,
        },
        lcp: { valueMs: 4300, isFinalized: true, candidateCount: 2 },
        inp: { valueMs: 540, interactionCount: 3 },
        cls: { value: 0.31, shiftCount: 4, windowCount: 2 },
        longTasks: [
          { startTimeMs: 600, durationMs: 260, containerType: "window", timestamp: 1_700_000_001_000 },
        ],
        resources: [
          {
            url: "https://app.example.com/bundle.js",
            initiatorType: "script",
            startTimeMs: 100,
            durationMs: 1400,
            transferSize: 220000,
            hasDetailedTiming: true,
            timestamp: 1_700_000_000_200,
          },
          {
            url: "https://cdn.example.com/hero.png",
            initiatorType: "img",
            startTimeMs: 200,
            durationMs: 650,
            transferSize: 0,
            hasDetailedTiming: false,
            timestamp: 1_700_000_020_000,
          },
        ],
      })
    );
    collector.ingestPayload(
      createPayload({
        sessionId: "sess-2",
        navigation: {
          timestamp: 1_700_000_030_000,
          ttfbMs: 850,
          domInteractiveMs: 1200,
          domContentLoadedMs: 1650,
          loadEventMs: 3600,
          fcpMs: 1050,
        },
        lcp: { valueMs: 4100, isFinalized: true, candidateCount: 1 },
        inp: { valueMs: 520, interactionCount: 4 },
        cls: { value: 0.28, shiftCount: 2, windowCount: 1 },
      })
    );

    const report = analyzePerformanceSnapshot(collector.getSnapshot(), "session");
    expect(report.kpis.lcp.rating).toBe("poor");
    expect(report.kpis.inp.rating).toBe("poor");
    expect(report.kpis.cls.rating).toBe("poor");
    expect(report.kpis.longTasks.rating).toBe("poor");
    expect(report.kpis.longTasks.totalBlockingTimeMs).toBe(210);
    expect(report.kpis.avgResourceDurationMs).toBe(1025);
    expect(report.navigationTrend.available).toBe(true);
    expect(report.cwvTrend.available).toBe(true);
    expect(report.resourceTrend.available).toBe(true);
    expect(report.slowestResources[0]?.url).toBe("https://app.example.com/bundle.js");
    expect(report.healthOverview.poorCount).toBe(4);
    expect(report.longTaskDistribution.find((b) => b.id === "201-500")?.count).toBe(1);
    expect(report.cwvTrend.availableByMetric).toEqual({
      lcp: true,
      inp: true,
      cls: true,
    });
    expect(report.healthOverview.warnings.some((w) => w.includes("Timing-Allow-Origin"))).toBe(true);

    const metricsWithRecs = new Set(report.recommendations.map((r) => r.metric));
    expect(metricsWithRecs).toContain("LCP");
    expect(metricsWithRecs).toContain("INP");
    expect(metricsWithRecs).toContain("CLS");
    expect(metricsWithRecs).toContain("Long Tasks");
    expect(metricsWithRecs).toContain("TTFB");
    expect(metricsWithRecs).toContain("Resources");
  });

  it("filters telemetry correctly by time range", () => {
    const collector = createPerformanceCollector();
    const now = 1_700_000_500_000;
    collector.ingestPayload(
      createPayload({
        sessionId: "old-nav",
        navigation: {
          timestamp: now - 120_000,
          ttfbMs: 200,
          domInteractiveMs: 300,
          domContentLoadedMs: 400,
          loadEventMs: 600,
          fcpMs: 250,
        },
        longTasks: [
          { startTimeMs: 100, durationMs: 90, timestamp: now - 120_000 },
        ],
      })
    );
    collector.ingestPayload(
      createPayload({
        sessionId: "recent-nav",
        navigation: {
          timestamp: now - 10_000,
          ttfbMs: 180,
          domInteractiveMs: 280,
          domContentLoadedMs: 390,
          loadEventMs: 580,
          fcpMs: 220,
        },
        resources: [
          {
            url: "https://app.example.com/styles.css",
            initiatorType: "link",
            startTimeMs: 50,
            durationMs: 85,
            transferSize: 5000,
            hasDetailedTiming: true,
            timestamp: now - 10_000,
          },
        ],
      })
    );

    const last1m = analyzePerformanceSnapshot(
      collector.getSnapshot(),
      "last-1m",
      now
    );
    expect(last1m.filteredNavigationCount).toBe(1);
    expect(last1m.filteredLongTaskCount).toBe(0);
    expect(last1m.filteredResourceCount).toBe(1);
    expect(last1m.coreAssetComparison.find((c) => c.category === "stylesheet")?.count).toBe(1);
  });
});
