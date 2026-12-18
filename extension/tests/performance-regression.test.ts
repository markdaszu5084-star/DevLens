import { createElement } from "react";
import vm from "node:vm";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { analyzePerformanceSnapshot } from "../src/analysis/performance-analyzer.ts";
import { buildPerformanceNarrative } from "../src/analysis/performance-narrator.ts";
import { createPerformanceCollector } from "../src/collectors/performance-collector.ts";
import { Overview } from "../src/dashboard/pages/Overview.tsx";
import { Performance } from "../src/dashboard/pages/Performance.tsx";
import {
  buildErrorFingerprint,
  normalizeCapturedError,
  normalizeNetworkRequest,
} from "../src/shared/messaging.ts";
import {
  PAGE_HOOK_KEY,
  createDrainBufferScript,
  createInstallListenerScript,
  createTeardownListenerScript,
} from "../src/shared/page-error-hook.ts";
import {
  PAGE_PERFORMANCE_HOOK_KEY,
  createDrainPerformanceBufferScript,
  createInstallPerformanceListenerScript,
  createTeardownPerformanceListenerScript,
} from "../src/shared/page-performance-hook.ts";
import type {
  ErrorCollectorSnapshot,
  JavaScriptErrorRecord,
  NetworkCollectorSnapshot,
  RawPagePerformancePayload,
} from "../src/shared/types.ts";

afterEach(() => {
  cleanup();
});

interface SimulatedObserverRecord {
  type: string;
  disconnected: boolean;
  callback: (list: { getEntries: () => unknown[] }) => void;
}

interface SimulatedBrowserEnv {
  context: vm.Context;
  emitEntries: (entryType: string, entries: unknown[]) => void;
  triggerWindowEvent: (type: string, event: unknown) => void;
  setResources: (entries: unknown[]) => void;
  getObserverCount: (type?: string) => number;
  getActiveObserverCount: () => number;
}

function createSimulatedBrowserEnv(options: {
  pageUrl: string;
  supportedEntryTypes?: string[];
  navigationEntry?: Record<string, unknown>;
  paintEntries?: Array<Record<string, unknown>>;
  initialResources?: Array<Record<string, unknown>>;
  initialBufferedByType?: Record<string, Array<Record<string, unknown>>>;
}): SimulatedBrowserEnv {
  const windowListeners = new Map<string, Set<(ev: unknown) => void>>();
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const observers: SimulatedObserverRecord[] = [];
  let resources: Array<Record<string, unknown>> = [
    ...(options.initialResources ?? []),
  ];
  const bufferedByType = options.initialBufferedByType ?? {};

  const supportedEntryTypes = options.supportedEntryTypes ?? [
    "largest-contentful-paint",
    "event",
    "layout-shift",
    "longtask",
    "resource",
    "navigation",
    "paint",
  ];

  class MockPerformanceObserver {
    static supportedEntryTypes = supportedEntryTypes;
    private readonly record: SimulatedObserverRecord;

    constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
      this.record = {
        type: "",
        disconnected: false,
        callback: cb,
      };
      observers.push(this.record);
    }

    observe(init: { type?: string; buffered?: boolean }): void {
      const targetType = init.type ?? "";
      this.record.type = targetType;
      if (init.buffered) {
        const seeded = bufferedByType[targetType];
        if (seeded && seeded.length > 0 && !this.record.disconnected) {
          this.record.callback({ getEntries: () => seeded });
        }
      }
    }

    disconnect(): void {
      this.record.disconnected = true;
    }
  }

  const fakeWindow: Record<string, unknown> = {
    location: { href: options.pageUrl },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      windowListeners.get(type)?.delete(fn);
    },
    document: {
      visibilityState: "visible",
      addEventListener(type: string, fn: (ev: unknown) => void) {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        docListeners.get(type)?.delete(fn);
      },
    },
    performance: {
      timeOrigin: 1_700_000_000_000,
      getEntriesByType(type: string) {
        if (type === "navigation") {
          return options.navigationEntry ? [options.navigationEntry] : [];
        }
        if (type === "paint") {
          return options.paintEntries ?? [];
        }
        if (type === "resource") {
          return resources;
        }
        return [];
      },
    },
    PerformanceObserver: MockPerformanceObserver,
  };

  fakeWindow.window = fakeWindow;

  const context = vm.createContext({
    window: fakeWindow,
    PerformanceObserver: MockPerformanceObserver,
    Object,
    Array,
    String,
    Number,
    Math,
    Date,
    JSON,
    Set,
    Error,
  });

  return {
    context,
    emitEntries(entryType: string, entries: unknown[]) {
      for (const obs of observers) {
        if (!obs.disconnected && obs.type === entryType) {
          obs.callback({ getEntries: () => entries });
        }
      }
    },
    triggerWindowEvent(type: string, event: unknown) {
      for (const fn of windowListeners.get(type) ?? []) {
        fn(event);
      }
    },
    setResources(nextResources: unknown[]) {
      resources = nextResources as Array<Record<string, unknown>>;
    },
    getObserverCount(type?: string) {
      return type
        ? observers.filter((o) => o.type === type).length
        : observers.length;
    },
    getActiveObserverCount() {
      return observers.filter((o) => !o.disconnected).length;
    },
  };
}

function drainPerfPayload(env: SimulatedBrowserEnv): RawPagePerformancePayload {
  const payload = vm.runInContext(
    createDrainPerformanceBufferScript(),
    env.context
  ) as RawPagePerformancePayload | null;
  if (!payload) {
    throw new Error("Expected performance hook payload after drain.");
  }
  return payload;
}

describe("Stage 6.6 — Performance Regression & Controlled Scenario Tests", () => {
  it("Scenario 1 (Baseline): fast navigation + good LCP, zero false warnings, honest unavailable INP, then responds well after click", () => {
    const env = createSimulatedBrowserEnv({
      pageUrl: "http://127.0.0.1:4179/perf-baseline.html?token=secret",
      navigationEntry: {
        name: "http://127.0.0.1:4179/perf-baseline.html?token=secret",
        requestStart: 20,
        responseStart: 120,
        domInteractive: 260,
        domContentLoadedEventEnd: 310,
        loadEventEnd: 480,
      },
      paintEntries: [{ name: "first-contentful-paint", startTime: 220 }],
      initialResources: [
        {
          name: "http://127.0.0.1:4179/perf-assets/fast.css",
          initiatorType: "link",
          startTime: 40,
          duration: 38,
          transferSize: 1200,
        },
        {
          name: "http://127.0.0.1:4179/perf-assets/hero-fast.svg",
          initiatorType: "img",
          startTime: 90,
          duration: 45,
          transferSize: 640,
        },
      ],
      initialBufferedByType: {
        "largest-contentful-paint": [
          { startTime: 390, element: { tagName: "IMG" } },
        ],
        "layout-shift": [],
      },
    });

    const installResult = vm.runInContext(
      createInstallPerformanceListenerScript(),
      env.context
    ) as { installed: boolean; alreadyInstalled: boolean };
    expect(installResult.installed).toBe(true);
    expect(installResult.alreadyInstalled).toBe(false);

    // Re-running install must NOT register duplicate PerformanceObservers.
    const countBefore = env.getObserverCount();
    const reinstallResult = vm.runInContext(
      createInstallPerformanceListenerScript(),
      env.context
    ) as { alreadyInstalled: boolean };
    expect(reinstallResult.alreadyInstalled).toBe(true);
    expect(env.getObserverCount()).toBe(countBefore);

    const collector = createPerformanceCollector();
    collector.ingestPayload(drainPerfPayload(env));

    let snapshot = { ...collector.getSnapshot(), state: "active" as const };
    // URL query stripped during collection
    expect(snapshot.pageUrl).toBe("http://127.0.0.1:4179/perf-baseline.html");
    expect(snapshot.lcp.value).toBe(390);
    expect(snapshot.lcp.rating).toBe("good");
    // No click/keypress occurred -> INP stays null / unavailable, NOT 0 ms!
    expect(snapshot.inp.value).toBeNull();
    expect(snapshot.inp.rating).toBe("unavailable");

    const preClickReport = analyzePerformanceSnapshot(snapshot);
    expect(preClickReport.findings).toHaveLength(0);
    expect(preClickReport.criticalAndHighFindings).toHaveLength(0);

    const { rerender } = render(
      createElement(Performance, { performanceSnapshot: snapshot })
    );
    expect(screen.getByText("Waiting for click or key press")).toBeTruthy();
    expect(
      screen.getByText(
        "Your page loaded well so far — click or type to finish checking responsiveness."
      )
    ).toBeTruthy();

    // Now simulate a snappy 24 ms user interaction
    env.emitEntries("event", [{ interactionId: 101, duration: 24 }]);
    collector.ingestPayload(drainPerfPayload(env));
    snapshot = { ...collector.getSnapshot(), state: "active" as const };

    expect(snapshot.inp.value).toBe(24);
    expect(snapshot.inp.rating).toBe("good");

    const postClickReport = analyzePerformanceSnapshot(snapshot);
    expect(postClickReport.overallAssessment).toBe("healthy");
    expect(postClickReport.findings).toHaveLength(0);

    rerender(createElement(Performance, { performanceSnapshot: snapshot }));
    expect(screen.getByText("Your website is responding well.")).toBeTruthy();
    expect(
      screen.getByText(
        "No slowdowns or layout jumps crossed warning limits in what we measured so far."
      )
    ).toBeTruthy();
  });

  it("Scenario 2 (Slow Loading): delayed CSS/JS/hero SVG yields Poor LCP & slow-resource findings with evidence", () => {
    const env = createSimulatedBrowserEnv({
      pageUrl: "http://127.0.0.1:4179/perf-slow-loading.html",
      navigationEntry: {
        name: "http://127.0.0.1:4179/perf-slow-loading.html",
        requestStart: 10,
        responseStart: 120,
        domInteractive: 1520,
        domContentLoadedEventEnd: 1560,
        loadEventEnd: 4320,
      },
      paintEntries: [{ name: "first-contentful-paint", startTime: 1410 }],
      initialBufferedByType: {
        resource: [
          {
            name: "http://127.0.0.1:4179/perf-assets/slow.css?delay=1350",
            initiatorType: "link",
            startTime: 40,
            duration: 1365,
            transferSize: 1050,
          },
          {
            name: "http://127.0.0.1:4179/perf-assets/slow-script.js?delay=1500",
            initiatorType: "script",
            startTime: 45,
            duration: 1515,
            transferSize: 1120,
          },
          {
            name: "http://127.0.0.1:4179/perf-assets/slow-hero.svg?delay=2700",
            initiatorType: "img",
            startTime: 1420,
            duration: 2720,
            transferSize: 980,
          },
        ],
        "largest-contentful-paint": [
          { startTime: 4160, element: { tagName: "IMG" } },
        ],
      },
    });

    vm.runInContext(createInstallPerformanceListenerScript(), env.context);
    const collector = createPerformanceCollector();
    collector.ingestPayload(drainPerfPayload(env));
    const snapshot = { ...collector.getSnapshot(), state: "active" as const };

    expect(snapshot.lcp.value).toBe(4160);
    expect(snapshot.lcp.rating).toBe("poor");
    expect(snapshot.resources).toHaveLength(3);

    const report = analyzePerformanceSnapshot(snapshot);
    const findingIds = report.findings.map((f) => f.id);
    expect(findingIds).toContain("cwv:lcp");
    expect(findingIds.some((id) => id.startsWith("resource:slow:"))).toBe(true);

    // Slowest resources ordered descending: slow-hero.svg (2720 ms) first
    expect(report.slowestResources[0]?.url).toBe(
      "http://127.0.0.1:4179/perf-assets/slow-hero.svg"
    );
    expect(report.slowestResources[0]?.durationMs).toBe(2720);

    render(createElement(Performance, { performanceSnapshot: snapshot }));
    expect(
      screen.getByText("Let's investigate what is slowing things down.")
    ).toBeTruthy();

    // Expand technical evidence on first finding & switch to Developer View
    const evidenceBtns = screen.getAllByRole("button", {
      name: /Show technical evidence/i,
    });
    fireEvent.click(evidenceBtns[0]!);
    expect(document.querySelector(".dl-perf-evidence-list")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Developer View" }));
    expect(screen.getByText("4,160 ms")).toBeTruthy();
  });

  it("Scenario 3 (Main-Thread Blocking): distinguishes isolated 95 ms task from repeated ~120 ms tasks and slow 240 ms INP", () => {
    const env = createSimulatedBrowserEnv({
      pageUrl: "http://127.0.0.1:4179/perf-long-task.html",
      navigationEntry: {
        requestStart: 10,
        responseStart: 70,
        domInteractive: 140,
        domContentLoadedEventEnd: 170,
        loadEventEnd: 260,
      },
    });
    vm.runInContext(createInstallPerformanceListenerScript(), env.context);

    // Part A: Single isolated 95 ms long task -> low severity & restrained confidence
    env.emitEntries("longtask", [
      {
        startTime: 620,
        duration: 95,
        attribution: [{ containerType: "window" }],
      },
      // <= 50 ms entries must be ignored per Long Tasks spec
      {
        startTime: 800,
        duration: 42,
        attribution: [{ containerType: "window" }],
      },
    ]);

    const collector = createPerformanceCollector();
    collector.ingestPayload(drainPerfPayload(env));
    const snapshotA = collector.getSnapshot();
    expect(snapshotA.longTasks).toHaveLength(1);

    const reportA = analyzePerformanceSnapshot(snapshotA);
    expect(reportA.kpis.longTasks.maxDurationMs).toBe(95);
    const isolatedFinding = reportA.findings.find(
      (f) => f.id === "long-task:isolated"
    );
    expect(isolatedFinding?.severity).toBe("low");
    expect(isolatedFinding?.confidence).toBe("low");

    // Part B: 2 more repeated ~120 ms tasks + slow 240 ms button click INP
    env.emitEntries("longtask", [
      {
        startTime: 900,
        duration: 120,
        attribution: [{ containerType: "window" }],
      },
      {
        startTime: 1120,
        duration: 124,
        attribution: [{ containerType: "window" }],
      },
    ]);
    env.emitEntries("event", [{ interactionId: 202, duration: 240 }]);

    collector.ingestPayload(drainPerfPayload(env));
    const snapshotB = { ...collector.getSnapshot(), state: "active" as const };
    expect(snapshotB.longTasks).toHaveLength(3);
    expect(snapshotB.inp.value).toBe(240);
    expect(snapshotB.inp.rating).toBe("needs-improvement");

    const reportB = analyzePerformanceSnapshot(snapshotB);
    expect(reportB.kpis.longTasks.totalBlockingTimeMs).toBe(
      (95 - 50) + (120 - 50) + (124 - 50)
    );
    const repeatedFinding = reportB.findings.find(
      (f) => f.id === "long-task:repeated"
    );
    expect(repeatedFinding?.severity).toBe("high");
    expect(repeatedFinding?.confidence).toBe("high");
    expect(reportB.findings.some((f) => f.id === "cwv:inp")).toBe(true);

    // Long task duration distribution buckets must match 95 ms (51-100) and 120/124 ms (101-200)
    expect(reportB.longTaskDistribution).toHaveLength(4);
    const b51 = reportB.longTaskDistribution.find((b) => b.id === "51-100");
    const b101 = reportB.longTaskDistribution.find((b) => b.id === "101-200");
    expect(b51?.count).toBe(1);
    expect(b101?.count).toBe(2);

    render(createElement(Performance, { performanceSnapshot: snapshotB }));
    expect(screen.getByText("3 pauses")).toBeTruthy();
  });

  it("Scenario 4 (Layout Instability): captures unexpected post-paint shifts (ignoring hadRecentInput: true) and classifies Poor CLS", () => {
    const env = createSimulatedBrowserEnv({
      pageUrl: "http://127.0.0.1:4179/perf-cls.html",
      navigationEntry: {
        requestStart: 5,
        responseStart: 45,
        domInteractive: 90,
        domContentLoadedEventEnd: 110,
        loadEventEnd: 180,
      },
      initialBufferedByType: {
        "largest-contentful-paint": [
          { startTime: 160, element: { tagName: "H1" } },
        ],
      },
    });

    vm.runInContext(createInstallPerformanceListenerScript(), env.context);

    // 1. User-initiated shift (hadRecentInput: true) must NOT count toward CLS
    env.emitEntries("layout-shift", [
      { startTime: 250, value: 0.45, hadRecentInput: true },
    ]);
    const collector = createPerformanceCollector();
    collector.ingestPayload(drainPerfPayload(env));
    expect(collector.getSnapshot().cls.value).toBe(0);
    expect(collector.getSnapshot().cls.rating).toBe("good");

    // 2. Unexpected banner insertion 350 ms after load + second shift inside same 1s session window
    env.emitEntries("layout-shift", [
      { startTime: 530, value: 0.19, hadRecentInput: false },
      { startTime: 890, value: 0.14, hadRecentInput: false },
    ]);
    collector.ingestPayload(drainPerfPayload(env));

    const snapshot = { ...collector.getSnapshot(), state: "active" as const };
    expect(snapshot.cls.value).toBeCloseTo(0.33, 3);
    expect(snapshot.cls.rating).toBe("poor");
    expect(snapshot.cls.sampleCount).toBe(2);

    const report = analyzePerformanceSnapshot(snapshot);
    const clsFinding = report.findings.find((f) => f.id === "cwv:cls");
    expect(clsFinding).toBeDefined();
    expect(clsFinding?.severity).toBe("high");
    expect(
      clsFinding?.supportingEvidence.some((e) =>
        e.includes("2 unexpected layout shift")
      )
    ).toBe(true);

    const devNarrative = buildPerformanceNarrative(report, "developer");
    expect(devNarrative.diagnostics.some((f) => f.id === "cwv:cls")).toBe(
      true
    );

    render(createElement(Performance, { performanceSnapshot: snapshot }));
    expect(
      screen.getByText("Page elements shifted unexpectedly on screen")
    ).toBeTruthy();
  });

  it("Scenario 5 (Resource Overload): categorises multiple CSS/JS/images, transfer sizes, large bundles, and intra-session duplicates", () => {
    const env = createSimulatedBrowserEnv({
      pageUrl: "http://127.0.0.1:4179/perf-resources.html",
      navigationEntry: {
        requestStart: 10,
        responseStart: 60,
        domInteractive: 450,
        domContentLoadedEventEnd: 520,
        loadEventEnd: 1120,
      },
      initialBufferedByType: {
        resource: [
          {
            name: "http://127.0.0.1:4179/perf-assets/fast.css",
            initiatorType: "link",
            startTime: 20,
            duration: 35,
            transferSize: 1100,
          },
          {
            name: "http://127.0.0.1:4179/perf-assets/heavy-styles.css",
            initiatorType: "link",
            startTime: 25,
            duration: 420,
            transferSize: 48000,
          },
          {
            name: "http://127.0.0.1:4179/perf-assets/large-bundle.js",
            initiatorType: "script",
            startTime: 50,
            duration: 510,
            transferSize: 588082,
          },
          {
            name: "http://127.0.0.1:4179/perf-assets/hero-fast.svg",
            initiatorType: "img",
            startTime: 70,
            duration: 48,
            transferSize: 640,
          },
          {
            name: "http://127.0.0.1:4179/perf-assets/duplicate-logo.svg?v=1",
            initiatorType: "img",
            startTime: 90,
            duration: 60,
            transferSize: 900,
          },
          {
            name: "http://127.0.0.1:4179/perf-assets/duplicate-logo.svg?v=2",
            initiatorType: "fetch",
            startTime: 180,
            duration: 55,
            transferSize: 900,
          },
        ],
        "largest-contentful-paint": [
          { startTime: 780, element: { tagName: "IMG" } },
        ],
      },
    });

    vm.runInContext(createInstallPerformanceListenerScript(), env.context);
    const collector = createPerformanceCollector();
    collector.ingestPayload(drainPerfPayload(env));

    // Re-draining same session with unchanged buffered observers must NOT duplicate resources
    collector.ingestPayload(drainPerfPayload(env));

    const snapshot = { ...collector.getSnapshot(), state: "active" as const };
    expect(snapshot.resources).toHaveLength(6);

    const report = analyzePerformanceSnapshot(snapshot);
    const byCategory = Object.fromEntries(
      report.resourceDistribution.map((c) => [c.category, c])
    );
    expect(byCategory.stylesheet?.count).toBe(2);
    expect(byCategory.script?.count).toBe(1);
    expect(byCategory.script?.totalTransferBytes).toBe(588082);
    expect(byCategory.image?.count).toBe(3);

    // Large bundle finding (>= 500 KB) & duplicate-logo.svg finding triggered
    expect(
      report.findings.some((f) => f.id.startsWith("resource:size:"))
    ).toBe(true);
    expect(
      report.findings.some(
        (f) =>
          f.id.startsWith("resource:duplicate:") &&
          f.id.endsWith("http://127.0.0.1:4179/perf-assets/duplicate-logo.svg")
      )
    ).toBe(true);

    render(createElement(Performance, { performanceSnapshot: snapshot }));
    expect(screen.getByText("6 files")).toBeTruthy();
    expect(
      screen.getByText("A large file may be slowing downloads down")
    ).toBeTruthy();
  });

  it("Scenario 6 (Regression): page-error-hook and page-performance-hook coexist on same window, teardown cleanly, and Overview JS/Network flow stays intact", () => {
    const env = createSimulatedBrowserEnv({
      pageUrl: "http://127.0.0.1:4179/error-test.html",
      navigationEntry: {
        requestStart: 10,
        responseStart: 50,
        domInteractive: 120,
        domContentLoadedEventEnd: 150,
        loadEventEnd: 240,
      },
      initialBufferedByType: {
        "largest-contentful-paint": [{ startTime: 210 }],
      },
    });

    // Install BOTH MAIN-world hooks onto the same window without collisions
    const errInstall = vm.runInContext(
      createInstallListenerScript(),
      env.context
    ) as { installed: boolean };
    const perfInstall = vm.runInContext(
      createInstallPerformanceListenerScript(),
      env.context
    ) as { installed: boolean };

    expect(errInstall.installed).toBe(true);
    expect(perfInstall.installed).toBe(true);
    expect(PAGE_HOOK_KEY).not.toBe(PAGE_PERFORMANCE_HOOK_KEY);

    // Emit initial page-load error + repeated runtime error
    const runtimeErr = new TypeError(
      "Cannot read properties of null (reading 'id')"
    );
    env.triggerWindowEvent("error", {
      message: runtimeErr.message,
      error: runtimeErr,
      filename: "http://127.0.0.1:4179/error-test.html",
      lineno: 14,
      colno: 9,
    });
    env.triggerWindowEvent("error", {
      message: runtimeErr.message,
      error: runtimeErr,
      filename: "http://127.0.0.1:4179/error-test.html",
      lineno: 14,
      colno: 9,
    });

    const drainedErrors = vm.runInContext(
      createDrainBufferScript(),
      env.context
    ) as Array<{
      message: string;
      errorType?: string;
      source: "uncaught-error";
      timestamp: number;
    }>;
    expect(drainedErrors).toHaveLength(2);

    // Performance hook still operates cleanly on same window
    const perfCollector = createPerformanceCollector();
    perfCollector.ingestPayload(drainPerfPayload(env));
    expect(perfCollector.getSnapshot().lcp.value).toBe(210);

    // Teardown performance hook leaves error hook intact, and teardown error hook disconnects cleanly
    expect(
      vm.runInContext(createTeardownPerformanceListenerScript(), env.context)
    ).toBe(true);
    expect(env.getActiveObserverCount()).toBe(0);
    expect(vm.runInContext(createTeardownListenerScript(), env.context)).toBe(
      true
    );

    // Normalize & deduplicate JS errors + 500/404 network failures and render Overview
    const errByFingerprint = new Map<string, JavaScriptErrorRecord>();
    drainedErrors.forEach((raw, idx) => {
      const fp = buildErrorFingerprint(raw);
      const existing = errByFingerprint.get(fp);
      if (existing) {
        errByFingerprint.set(fp, {
          ...existing,
          occurrenceCount: existing.occurrenceCount + 1,
          lastSeenAt: Math.max(existing.lastSeenAt, raw.timestamp),
        });
      } else {
        errByFingerprint.set(fp, normalizeCapturedError(raw, `err-${idx}`));
      }
    });

    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: Array.from(errByFingerprint.values()),
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        normalizeNetworkRequest(
          {
            url: "http://127.0.0.1:4179/api/server-error",
            method: "GET",
            statusCode: 500,
            statusText: "Internal Server Error",
            resourceType: "fetch",
            duration: 85,
            timestamp: 1_700_000_000_500,
            hasStatusCode: true,
            confirmedFailure: false,
          },
          "net-500"
        ),
        normalizeNetworkRequest(
          {
            url: "http://127.0.0.1:4179/api/not-found",
            method: "GET",
            statusCode: 404,
            statusText: "Not Found",
            resourceType: "fetch",
            duration: 30,
            timestamp: 1_700_000_000_600,
            hasStatusCode: true,
            confirmedFailure: false,
          },
          "net-404"
        ),
      ],
    };

    render(createElement(Overview, { errorSnapshot, networkSnapshot }));
    expect(
      screen.getAllByText(/Cannot read properties of null/i).length
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/HTTP 500/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/HTTP 404/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("High").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Medium").length).toBeGreaterThanOrEqual(1);
  });
});
