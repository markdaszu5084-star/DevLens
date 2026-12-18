import { describe, expect, it } from "vitest";
import { analyzePerformanceSnapshot } from "../src/analysis/performance-analyzer.ts";
import {
  buildPerformanceNarrative,
  formatTimelineEventNarrative,
} from "../src/analysis/performance-narrator.ts";
import { createPerformanceCollector } from "../src/collectors/performance-collector.ts";
import type { RawPagePerformancePayload } from "../src/shared/types.ts";

function makeSamplePayload(
  overrides: Partial<RawPagePerformancePayload> = {}
): RawPagePerformancePayload {
  return {
    sessionId: "narr-sess-1",
    pageUrl: "https://shop.example.com/",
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
      ttfbMs: 140,
      domInteractiveMs: 360,
      domContentLoadedMs: 510,
      loadEventMs: 900,
      fcpMs: 300,
    },
    lcp: { valueMs: 1820, isFinalized: true, candidateCount: 1 },
    inp: { valueMs: 135, interactionCount: 2 },
    cls: { value: 0.02, shiftCount: 1, windowCount: 1 },
    longTasks: [],
    resources: [],
    timelineEvents: [],
    ...overrides,
  };
}

describe("Stage 6.U1: Human-centred performance narrator", () => {
  it("never reports a misleading Good health headline when no data or partial data exists", () => {
    const collector = createPerformanceCollector();
    const emptyReport = analyzePerformanceSnapshot(collector.getSnapshot());
    const emptyNarrative = buildPerformanceNarrative(emptyReport, "beginner");

    expect(emptyNarrative.hero.tone).toBe("neutral");
    expect(emptyNarrative.hero.headline).toContain("Ready to check");
    expect(emptyNarrative.hero.completenessLabel).toBe("No observations yet");

    // Partial: LCP + CLS Good, but INP awaiting interaction
    collector.ingestPayload(
      makeSamplePayload({
        inp: { valueMs: null, interactionCount: 0 },
      })
    );
    const partialReport = analyzePerformanceSnapshot(collector.getSnapshot());
    const partialNarrative = buildPerformanceNarrative(partialReport, "beginner");

    expect(partialNarrative.hero.tone).toBe("neutral");
    expect(partialNarrative.hero.completenessLabel).toBe("Partial session data");
    expect(partialNarrative.hero.headline).toContain("click or type");

    const inpCard = partialNarrative.cards.find((c) => c.id === "inp");
    expect(inpCard?.displayValue).toBe("Waiting for click or key press");
    expect(inpCard?.rating).toBe("unavailable");
  });

  it("reports friendly healthy summary when all core Web Vitals pass Good thresholds", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(makeSamplePayload());

    const report = analyzePerformanceSnapshot(collector.getSnapshot());
    const beginner = buildPerformanceNarrative(report, "beginner");
    const developer = buildPerformanceNarrative(report, "developer");

    expect(beginner.hero.tone).toBe("good");
    expect(beginner.hero.headline).toBe("Your website is responding well.");
    expect(developer.hero.tone).toBe("good");
    expect(beginner.diagnostics).toHaveLength(0);

    const beginnerLcp = beginner.cards.find((c) => c.id === "lcp");
    const devLcp = developer.cards.find((c) => c.id === "lcp");
    expect(beginnerLcp?.title).toBe("Main Content Load Speed");
    expect(beginnerLcp?.displayValue).toBe("1.82 seconds");
    expect(devLcp?.title).toBe("LCP (Largest Contentful Paint)");
    expect(devLcp?.displayValue).toBe("1,820 ms");
  });

  it("generates distinct Beginner and Developer wording from the exact same bottleneck measurements", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(
      makeSamplePayload({
        lcp: { valueMs: 4300, isFinalized: true, candidateCount: 2 },
        inp: { valueMs: 280, interactionCount: 3 },
        cls: { value: 0.3, shiftCount: 3, windowCount: 2 },
        longTasks: [
          {
            startTimeMs: 450,
            durationMs: 240,
            containerType: "window",
            timestamp: 1_700_000_000_450,
          },
        ],
      })
    );

    const report = analyzePerformanceSnapshot(collector.getSnapshot());
    const beginner = buildPerformanceNarrative(report, "beginner");
    const developer = buildPerformanceNarrative(report, "developer");

    expect(beginner.hero.tone).toBe("poor");
    expect(beginner.hero.headline).toBe(
      "Let's investigate what is slowing things down."
    );
    expect(beginner.diagnostics.length).toBeGreaterThanOrEqual(4);
    expect(developer.diagnostics.length).toBe(beginner.diagnostics.length);

    const beginnerLcpDiag = beginner.diagnostics.find((d) => d.metric === "LCP");
    const devLcpDiag = developer.diagnostics.find((d) => d.metric === "LCP");
    expect(beginnerLcpDiag?.whatHappened).toContain("4.30 s");
    expect(devLcpDiag?.whatHappened).toContain("4.30 s");
    expect(beginnerLcpDiag?.title).toBe(
      "Main content took longer than ideal to appear"
    );
    expect(devLcpDiag?.title).toContain("Largest Contentful Paint");
    expect(beginnerLcpDiag?.possibleCauses.length).toBeGreaterThan(0);
    expect(beginnerLcpDiag?.nextSteps.length).toBeGreaterThan(0);
  });

  it("formats timeline labels cleanly for Beginner and Developer modes", () => {
    const event = {
      id: "evt-1",
      navigationId: "nav-1",
      kind: "fcp" as const,
      label: "First Contentful Paint",
      relativeTimeMs: 320,
      timestamp: 1_700_000_000_320,
    };

    expect(formatTimelineEventNarrative(event, "beginner")).toEqual({
      badge: "FIRST PAINT",
      label: "First text or visuals appeared",
    });
    expect(formatTimelineEventNarrative(event, "developer")).toEqual({
      badge: "FCP",
      label: "First Contentful Paint",
    });
  });
});
