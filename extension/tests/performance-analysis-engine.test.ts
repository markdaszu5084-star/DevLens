import { describe, expect, it } from "vitest";
import {
  PERFORMANCE_THRESHOLDS,
  analyzePerformanceData,
  rateClsScore,
  rateInpMs,
  rateLcpMs,
  type PerformanceAnalysisInput,
} from "../src/analysis/performance-analysis-engine.ts";
import type {
  PerformanceMetricObservation,
  PerformanceResourceRecord,
} from "../src/shared/types.ts";

function makeObs(
  value: number | null,
  rating: PerformanceMetricObservation["rating"] = "unavailable",
  overrides: Partial<PerformanceMetricObservation> = {}
): PerformanceMetricObservation {
  return {
    value,
    rating,
    supported: true,
    isFinalized: true,
    sampleCount: value === null ? 0 : 1,
    ...overrides,
  };
}

function makeBaseInput(
  overrides: Partial<PerformanceAnalysisInput> = {}
): PerformanceAnalysisInput {
  return {
    lcp: makeObs(1800, "good"),
    inp: makeObs(120, "good"),
    cls: makeObs(0.05, "good"),
    navigations: [
      {
        id: "nav-1",
        sessionId: "s-1",
        url: "https://app.example.com/",
        timestamp: 1_700_000_000_000,
        ttfbMs: 200,
        domInteractiveMs: 400,
        domContentLoadedMs: 600,
        loadEventMs: 1100,
        fcpMs: 350,
      },
    ],
    resources: [],
    longTasks: [],
    longTaskApiSupported: true,
    ...overrides,
  };
}

describe("Stage 6.4: Deterministic Performance Analysis Engine", () => {
  it("evaluates Core Web Vitals thresholds accurately and never converts null to zero or good", () => {
    expect(rateLcpMs(null)).toBe("unavailable");
    expect(rateLcpMs(2500)).toBe("good");
    expect(rateLcpMs(2501)).toBe("needs-improvement");
    expect(rateLcpMs(4000)).toBe("needs-improvement");
    expect(rateLcpMs(4001)).toBe("poor");

    expect(rateInpMs(null)).toBe("unavailable");
    expect(rateInpMs(200)).toBe("good");
    expect(rateInpMs(201)).toBe("needs-improvement");
    expect(rateInpMs(500)).toBe("needs-improvement");
    expect(rateInpMs(501)).toBe("poor");

    expect(rateClsScore(null)).toBe("unavailable");
    expect(rateClsScore(0)).toBe("good");
    expect(rateClsScore(0.1)).toBe("good");
    expect(rateClsScore(0.101)).toBe("needs-improvement");
    expect(rateClsScore(0.25)).toBe("needs-improvement");
    expect(rateClsScore(0.251)).toBe("poor");

    // Empty / unavailable telemetry produces insufficient-data and zero fabricated findings
    const emptyResult = analyzePerformanceData({
      lcp: makeObs(null, "unavailable", { supported: false }),
      inp: makeObs(null, "unavailable"),
      cls: makeObs(null, "unavailable", { supported: false }),
      navigations: [],
      resources: [],
      longTasks: [],
      longTaskApiSupported: false,
    });
    expect(emptyResult.overallAssessment).toBe("insufficient-data");
    expect(emptyResult.findings).toHaveLength(0);
  });

  it("assigns critical, high, and medium severities accurately for CWV findings with all required fields", () => {
    const criticalResult = analyzePerformanceData(
      makeBaseInput({
        lcp: makeObs(6500, "poor", { isFinalized: true, sampleCount: 2 }),
        inp: makeObs(1150, "poor", { sampleCount: 3 }),
        cls: makeObs(0.62, "poor", { sampleCount: 4 }),
      })
    );

    expect(criticalResult.overallAssessment).toBe("degraded");
    expect(criticalResult.criticalAndHighFindings).toHaveLength(3);
    expect(criticalResult.improvementOpportunities).toHaveLength(0);

    for (const finding of criticalResult.findings) {
      expect(finding.severity).toBe("critical");
      expect(finding.confidence).toBe("high");
      expect(finding.id).toBeTruthy();
      expect(finding.metricOrResource).toBeTruthy();
      expect(finding.observedValue).toBeTruthy();
      expect(finding.title).toBeTruthy();
      expect(finding.simpleExplanation).toBeTruthy();
      expect(finding.whyItMatters).toBeTruthy();
      expect(finding.possibleCauses.length).toBeGreaterThan(0);
      expect(finding.suggestedNextSteps.length).toBeGreaterThan(0);
      expect(finding.verificationSteps.length).toBeGreaterThan(0);
      expect(finding.supportingEvidence.length).toBeGreaterThan(0);
    }

    const mediumResult = analyzePerformanceData(
      makeBaseInput({
        lcp: makeObs(3100, "needs-improvement", { isFinalized: false }),
        inp: makeObs(280, "needs-improvement", { sampleCount: 1 }),
        cls: makeObs(0.18, "needs-improvement", { sampleCount: 1 }),
      })
    );
    expect(mediumResult.overallAssessment).toBe("needs-attention");
    expect(mediumResult.criticalAndHighFindings).toHaveLength(0);
    expect(mediumResult.improvementOpportunities).toHaveLength(3);
    expect(mediumResult.findings.every((f) => f.severity === "medium")).toBe(true);
    expect(mediumResult.findings.every((f) => f.confidence === "medium")).toBe(true);
  });

  it("distinguishes isolated minor long tasks from repeated blocking long tasks", () => {
    // 1 isolated moderate task (90 ms) + sub-50ms task (ignored) -> low severity, cautious wording
    const isolated = analyzePerformanceData(
      makeBaseInput({
        longTasks: [
          { id: "lt-0", navigationId: "nav-1", startTimeMs: 100, durationMs: 45, blockingTimeMs: 0, timestamp: 1000 },
          { id: "lt-1", navigationId: "nav-1", startTimeMs: 300, durationMs: 90, blockingTimeMs: 40, timestamp: 1200 },
        ],
      })
    );
    expect(isolated.longTaskSummary.count).toBe(1);
    expect(isolated.longTaskSummary.isRepeated).toBe(false);
    expect(isolated.findings).toHaveLength(1);
    expect(isolated.findings[0]?.severity).toBe("low");
    expect(isolated.findings[0]?.confidence).toBe("low");
    expect(isolated.findings[0]?.simpleExplanation).toContain(
      "may not always be noticeable"
    );

    // Repeated long tasks (>= 3) -> high severity, high confidence
    const repeated = analyzePerformanceData(
      makeBaseInput({
        longTasks: [
          { id: "lt-1", navigationId: "nav-1", startTimeMs: 200, durationMs: 140, blockingTimeMs: 90, timestamp: 1000 },
          { id: "lt-2", navigationId: "nav-1", startTimeMs: 450, durationMs: 160, blockingTimeMs: 110, timestamp: 1300 },
          { id: "lt-3", navigationId: "nav-1", startTimeMs: 700, durationMs: 180, blockingTimeMs: 130, timestamp: 1600 },
        ],
      })
    );
    expect(repeated.longTaskSummary.isRepeated).toBe(true);
    expect(repeated.longTaskSummary.totalBlockingTimeMs).toBe(330);
    expect(repeated.findings[0]?.id).toBe("long-task:repeated");
    expect(repeated.findings[0]?.severity).toBe("high");
    expect(repeated.findings[0]?.confidence).toBe("high");
  });

  it("analyzes slow resources, large transfer sizes, category costs, and deduplicates findings cleanly", () => {
    const resources: PerformanceResourceRecord[] = [
      // Slow + large critical JS bundle
      {
        id: "r1",
        navigationId: "nav-1",
        url: "https://app.example.com/vendor.js",
        category: "script",
        rawInitiatorType: "script",
        startTimeMs: 50,
        durationMs: PERFORMANCE_THRESHOLDS.CRITICAL_RESOURCE_DURATION_MS + 300,
        transferSize: PERFORMANCE_THRESHOLDS.CRITICAL_CODE_ASSET_BYTES + 20_000,
        hasDetailedTiming: true,
        timestamp: 1000,
      },
      // Fast script with transferSize 0 (cached/TAO) -> must NOT flag as oversized, lifts script category avg > 500
      {
        id: "r2",
        navigationId: "nav-1",
        url: "https://app.example.com/utils.js",
        category: "script",
        rawInitiatorType: "script",
        startTimeMs: 80,
        durationMs: 150,
        transferSize: 0,
        hasDetailedTiming: false,
        timestamp: 1100,
      },
      // Duplicate resource in same navigation (nav-1)
      {
        id: "r3",
        navigationId: "nav-1",
        url: "https://app.example.com/logo.png",
        category: "image",
        rawInitiatorType: "img",
        startTimeMs: 120,
        durationMs: 90,
        transferSize: 20_000,
        hasDetailedTiming: true,
        timestamp: 1200,
      },
      {
        id: "r4",
        navigationId: "nav-1",
        url: "https://app.example.com/logo.png",
        category: "image",
        rawInitiatorType: "img",
        startTimeMs: 160,
        durationMs: 80,
        transferSize: 20_000,
        hasDetailedTiming: true,
        timestamp: 1300,
      },
      // Reloading logo.png in nav-2 must NOT falsely group with nav-1
      {
        id: "r5",
        navigationId: "nav-2",
        url: "https://app.example.com/logo.png",
        category: "image",
        rawInitiatorType: "img",
        startTimeMs: 40,
        durationMs: 70,
        transferSize: 20_000,
        hasDetailedTiming: true,
        timestamp: 5000,
      },
    ];

    const result = analyzePerformanceData(makeBaseInput({ resources }));
    const ids = result.findings.map((f) => f.id);

    // No duplicate finding IDs
    expect(new Set(ids).size).toBe(ids.length);

    expect(ids).toContain("resource:slow:https://app.example.com/vendor.js");
    expect(ids).toContain("resource:size:https://app.example.com/vendor.js");
    expect(ids).not.toContain("resource:size:https://app.example.com/utils.js");
    expect(ids).toContain("resource:category:script");
    expect(ids).toContain(
      "resource:duplicate:nav-1:https://app.example.com/logo.png"
    );
    expect(ids).not.toContain(
      "resource:duplicate:nav-2:https://app.example.com/logo.png"
    );

    const dupGroup = result.duplicateResourceRequests[0];
    expect(dupGroup?.count).toBe(2);
    expect(dupGroup?.navigationId).toBe("nav-1");
  });
});
