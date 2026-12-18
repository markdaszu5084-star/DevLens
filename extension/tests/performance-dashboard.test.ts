import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPerformanceCollector } from "../src/collectors/performance-collector.ts";
import { Performance } from "../src/dashboard/pages/Performance.tsx";
import type { RawPagePerformancePayload } from "../src/shared/types.ts";

afterEach(() => {
  cleanup();
});

function createMultiNavSample(
  sessionId: string,
  ts: number,
  lcpMs: number,
  inpMs: number,
  clsVal: number
): RawPagePerformancePayload {
  return {
    sessionId,
    pageUrl: `https://app.example.com/${sessionId}`,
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
      timestamp: ts,
      ttfbMs: 320,
      domInteractiveMs: 680,
      domContentLoadedMs: 920,
      loadEventMs: 2100,
      fcpMs: 540,
    },
    lcp: { valueMs: lcpMs, isFinalized: true, candidateCount: 2 },
    inp: { valueMs: inpMs, interactionCount: 3 },
    cls: { value: clsVal, shiftCount: 2, windowCount: 1 },
    longTasks: [
      {
        startTimeMs: 700,
        durationMs: 240,
        containerType: "window",
        timestamp: ts + 700,
      },
    ],
    resources: [
      {
        url: "https://app.example.com/app.js",
        initiatorType: "script",
        startTimeMs: 120,
        durationMs: 620,
        transferSize: 92000,
        hasDetailedTiming: true,
        timestamp: ts + 120,
      },
      {
        url: "https://app.example.com/site.css",
        initiatorType: "link",
        startTimeMs: 80,
        durationMs: 190,
        transferSize: 18000,
        hasDetailedTiming: true,
        timestamp: ts + 80,
      },
      {
        url: "https://app.example.com/banner.webp",
        initiatorType: "img",
        startTimeMs: 210,
        durationMs: 840,
        transferSize: 140000,
        hasDetailedTiming: true,
        timestamp: ts + 210,
      },
    ],
    timelineEvents: [
      {
        kind: "lcp",
        label: "LCP candidate (IMG)",
        relativeTimeMs: lcpMs,
        value: lcpMs,
        timestamp: ts + lcpMs,
      },
      {
        kind: "longtask",
        label: "Long task (240 ms)",
        relativeTimeMs: 700,
        durationMs: 240,
        timestamp: ts + 700,
      },
    ],
  };
}

describe("Performance Monitor interactive DOM tests (jsdom)", () => {
  it("handles empty performance data, initializing loading state, and error banners", () => {
    const emptySnapshot = createPerformanceCollector().getSnapshot();
    const onRefresh = vi.fn();
    const onClear = vi.fn();

    const { rerender } = render(
      createElement(Performance, {
        performanceSnapshot: emptySnapshot,
        onRefreshPerformance: onRefresh,
        onClearPerformance: onClear,
      })
    );

    expect(
      screen.getByText("Ready to check how your website feels.")
    ).toBeTruthy();
    expect(
      screen.getByText("Starting performance monitoring...")
    ).toBeTruthy();
    expect(document.querySelector("polyline")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Transition to active empty state without metrics
    rerender(
      createElement(Performance, {
        performanceSnapshot: { ...emptySnapshot, state: "active" },
        onRefreshPerformance: onRefresh,
        onClearPerformance: onClear,
      })
    );
    expect(
      screen.getByText("No speed checkups recorded yet")
    ).toBeTruthy();

    // Error state banner renders clearly
    rerender(
      createElement(Performance, {
        performanceSnapshot: {
          ...emptySnapshot,
          state: "error",
          lastErrorMessage: "Cannot inspect chrome://settings page",
        },
      })
    );
    expect(
      screen.getByRole("alert").textContent
    ).toContain("Cannot inspect chrome://settings page");
  });

  it("renders metric cards, unavailable/unsupported metrics cleanly, and toggles metric explainers", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload({
      sessionId: "single-load",
      pageUrl: "https://app.example.com/",
      supported: {
        lcp: true,
        inp: true,
        cls: false,
        longtask: false,
        resource: true,
        navigation: true,
        paint: true,
      },
      navigation: {
        timestamp: 1_700_000_000_000,
        ttfbMs: 140,
        domInteractiveMs: null,
        domContentLoadedMs: null,
        loadEventMs: null,
        fcpMs: 290,
      },
      lcp: { valueMs: 1750, isFinalized: false, candidateCount: 1 },
      inp: { valueMs: null, interactionCount: 0 },
      cls: { value: null, shiftCount: 0, windowCount: 0 },
      longTasks: [],
      resources: [],
      timelineEvents: [
        {
          kind: "fcp",
          label: "First Contentful Paint",
          relativeTimeMs: 290,
          timestamp: 1_700_000_000_290,
        },
      ],
    });

    render(
      createElement(Performance, {
        performanceSnapshot: { ...collector.getSnapshot(), state: "active" },
      })
    );

    // Metric cards rendered with honest unavailable states (never 0 ms)
    expect(screen.getByText("Main Content Load Speed")).toBeTruthy();
    expect(screen.getByText("1.75 seconds")).toBeTruthy();
    expect(screen.getByText("Waiting for click or key press")).toBeTruthy();
    expect(screen.getAllByText("Unavailable").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Pending")).toHaveLength(2);
    expect(screen.getAllByText("No samples")).toHaveLength(4);
    expect(
      screen.getByText(/Still gathering enough measurements/i)
    ).toBeTruthy();

    // Interactive "Explain this metric" button reveals explanation drawer
    const explainButtons = screen.getAllByRole("button", {
      name: /Explain this metric/i,
    });
    expect(screen.queryByText(/In everyday terms:/i)).toBeNull();
    fireEvent.click(explainButtons[0]!);
    expect(screen.getByText(/In everyday terms:/i)).toBeTruthy();

    // Clicking "Technical details" expands API evidence inside card
    const techButtons = screen.getAllByRole("button", {
      name: /Technical details/i,
    });
    fireEvent.click(techButtons[0]!);
    expect(
      screen.getByText("PerformanceObserver (largest-contentful-paint)")
    ).toBeTruthy();
  });

  it("switches cleanly between Beginner and Developer explanation modes without altering underlying data", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(
      createMultiNavSample("m1", 1_700_000_000_000, 1750, 95, 0.04)
    );

    render(
      createElement(Performance, {
        performanceSnapshot: { ...collector.getSnapshot(), state: "active" },
      })
    );

    const simpleBtn = screen.getByRole("button", { name: "Simple View" });
    const devBtn = screen.getByRole("button", { name: "Developer View" });

    // Default Beginner mode
    expect(simpleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Main Content Load Speed")).toBeTruthy();
    expect(screen.getByText("1.75 seconds")).toBeTruthy();

    // Switch to Developer mode via click
    fireEvent.click(devBtn);
    expect(devBtn.getAttribute("aria-pressed")).toBe("true");
    expect(simpleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("LCP (Largest Contentful Paint)")).toBeTruthy();
    expect(screen.getByText("1,750 ms")).toBeTruthy();
    expect(screen.getByText("95 ms")).toBeTruthy();

    // Switch back to Simple mode
    fireEvent.click(simpleBtn);
    expect(simpleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Main Content Load Speed")).toBeTruthy();
    expect(screen.getByText("1.75 seconds")).toBeTruthy();
  });

  it("expands and collapses individual diagnostic findings, technical evidence, and bulk controls", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(
      createMultiNavSample("poor-1", 1_700_000_000_000, 4200, 310, 0.27)
    );

    render(
      createElement(Performance, {
        performanceSnapshot: { ...collector.getSnapshot(), state: "active" },
      })
    );

    expect(
      screen.getByText("Let's investigate what is slowing things down.")
    ).toBeTruthy();
    expect(screen.getByText(/Priority Slowdowns/i)).toBeTruthy();

    // Findings are expanded initially -> click first diagnostic header toggle to collapse it
    const toggleButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".dl-perf-diag-toggle-btn")
    );
    expect(toggleButtons.length).toBeGreaterThanOrEqual(2);
    expect(toggleButtons[0]?.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggleButtons[0]!);
    expect(toggleButtons[0]?.getAttribute("aria-expanded")).toBe("false");

    // Toggle "Show technical evidence" on the second (still-expanded) diagnostic finding
    const evidenceBtn = screen.getAllByRole("button", {
      name: /Show technical evidence/i,
    })[0]!;
    fireEvent.click(evidenceBtn);
    expect(evidenceBtn.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".dl-perf-evidence-list")).not.toBeNull();

    // Bulk "Collapse all" -> then "Expand all"
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryByText("What happened (Confirmed measurement)")).toBeNull();
    expect(screen.getByRole("button", { name: "Expand all" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    expect(
      screen.getAllByText("What happened (Confirmed measurement)").length
    ).toBeGreaterThanOrEqual(2);
  });

  it("renders interactive charts, resource distributions, and updates live when new telemetry arrives", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload(
      createMultiNavSample("load-1", 1_700_000_000_000, 1800, 120, 0.04)
    );

    const { rerender } = render(
      createElement(Performance, {
        performanceSnapshot: { ...collector.getSnapshot(), state: "active" },
      })
    );

    // Single navigation guards trend curve
    expect(screen.getByText(/Single navigation recorded/i)).toBeTruthy();
    expect(document.querySelector("polyline")).toBeNull();

    // Ingest second website/page navigation + update live via rerender
    collector.ingestPayload(
      createMultiNavSample("load-2", 1_700_000_030_000, 4200, 310, 0.27)
    );
    rerender(
      createElement(Performance, {
        performanceSnapshot: { ...collector.getSnapshot(), state: "active" },
      })
    );

    // Multi-navigation line chart now renders
    expect(document.querySelectorAll("polyline").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("4.20 seconds")).toBeTruthy();

    // Interactive LineTrendChart checkpoint selection
    const pointPills = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".dl-chart-point-pill")
    );
    expect(pointPills.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(pointPills[0]!);
    expect(document.querySelector(".dl-chart-detail-strip")?.textContent).toContain(
      "Load 1"
    );

    // Interactive DoughnutChart category slice inspection
    const doughnutButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".dl-doughnut-legend-btn")
    );
    fireEvent.click(doughnutButtons[0]!);
    expect(
      document.querySelectorAll(".dl-chart-detail-strip").length
    ).toBeGreaterThanOrEqual(2);

    // Switch Long-Task view from Distribution to Recent Tasks
    fireEvent.click(screen.getByRole("button", { name: "Recent Tasks" }));
    expect(screen.getByText(/Pause #1/i)).toBeTruthy();

    // Switch CWV trend selector between LCP -> INP -> CLS
    fireEvent.click(screen.getByRole("button", { name: "INP" }));
    expect(
      screen.getByRole("img", { name: "INP observations over time" })
    ).toBeTruthy();
  });

  it("renders subtle backend sync badge without interrupting graphs or local performance analysis", () => {
    const collector = createPerformanceCollector();
    collector.ingestPayload({
      ...createMultiNavSample("perf-sync-1", 1_700_000_000_000, 1750, 95, 0.04),
      longTasks: [],
    });
    const snapshot = { ...collector.getSnapshot(), state: "active" as const };

    const { rerender } = render(
      createElement(Performance, {
        performanceSnapshot: snapshot,
        backendSyncStatus: {
          state: "unavailable",
          submittedCount: 0,
          pendingCount: 1,
          errorMessage: "Unable to reach DevLens backend",
        },
      })
    );

    expect(screen.getByText("Backend: Offline")).toBeTruthy();
    expect(screen.getByText("Your website is responding well.")).toBeTruthy();
    expect(
      screen.getByRole("img", { name: "Resource type distribution doughnut chart" })
    ).toBeTruthy();

    rerender(
      createElement(Performance, {
        performanceSnapshot: snapshot,
        backendSyncStatus: {
          state: "synced",
          submittedCount: 1,
          pendingCount: 0,
          lastRequestId: "perf-99",
        },
      })
    );
    expect(screen.getByText("Backend: Confirmed (1)")).toBeTruthy();
  });
});
