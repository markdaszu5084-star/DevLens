import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPerformanceCollector } from "../src/collectors/performance-collector.ts";
import {
  PAGE_PERFORMANCE_HOOK_KEY,
  PAGE_PERFORMANCE_HOOK_VERSION,
  createDrainPerformanceBufferScript,
  createInstallPerformanceListenerScript,
  createTeardownPerformanceListenerScript,
  type PagePerformanceHookInstallResult,
} from "../src/shared/page-performance-hook.ts";
import type { RawPagePerformancePayload } from "../src/shared/types.ts";

describe("Stage 6.P1: Performance listener hook & collector", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { chrome?: unknown }).chrome;
  });

  function setupMockPerformanceEnv() {
    const domListeners = new Map<string, Set<(event?: unknown) => void>>();
    const docListeners = new Map<string, Set<(event?: unknown) => void>>();
    const observerCallbacks = new Map<
      string,
      (list: { getEntries: () => unknown[] }) => void
    >();

    class MockPerformanceObserver {
      static supportedEntryTypes = [
        "largest-contentful-paint",
        "event",
        "layout-shift",
        "longtask",
        "resource",
        "paint",
      ];
      private readonly cb: (list: { getEntries: () => unknown[] }) => void;

      constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
        this.cb = cb;
      }

      observe(options: { type?: string }) {
        if (options.type) {
          observerCallbacks.set(options.type, this.cb);
        }
      }

      disconnect = vi.fn();
    }

    const navEntries: unknown[] = [
      {
        startTime: 0,
        requestStart: 20,
        responseStart: 140,
        domInteractive: 420,
        domContentLoadedEventEnd: 610,
        loadEventEnd: 1120,
      },
    ];
    const paintEntries: unknown[] = [
      { name: "first-contentful-paint", startTime: 340 },
    ];

    const mockWindow: Record<string, unknown> & {
      location: { href: string };
      document: {
        visibilityState: string;
        addEventListener: (type: string, cb: () => void) => void;
        removeEventListener: (type: string, cb: () => void) => void;
      };
      performance: {
        getEntriesByType: (type: string) => unknown[];
      };
      PerformanceObserver: typeof MockPerformanceObserver;
      addEventListener: (type: string, cb: () => void) => void;
      removeEventListener: (type: string, cb: () => void) => void;
    } = {
      location: { href: "https://app.example.com/checkout?token=secret123#step2" },
      document: {
        visibilityState: "visible",
        addEventListener: vi.fn((type: string, cb: () => void) => {
          const set = docListeners.get(type) ?? new Set();
          set.add(cb);
          docListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, cb: () => void) => {
          docListeners.get(type)?.delete(cb);
        }),
      },
      performance: {
        getEntriesByType: (type: string) => {
          if (type === "navigation") return navEntries;
          if (type === "paint") return paintEntries;
          return [];
        },
      },
      PerformanceObserver: MockPerformanceObserver,
      addEventListener: vi.fn((type: string, cb: () => void) => {
        const set = domListeners.get(type) ?? new Set();
        set.add(cb);
        domListeners.set(type, set);
      }),
      removeEventListener: vi.fn((type: string, cb: () => void) => {
        domListeners.get(type)?.delete(cb);
      }),
    };

    return {
      mockWindow,
      evalScript<T = unknown>(script: string): T {
        const context = vm.createContext({
          window: mockWindow,
          Object,
          Array,
          Number,
          String,
          Date,
          Math,
        });
        return vm.runInContext(script, context) as T;
      },
      emitPerformanceEntries(type: string, entries: unknown[]) {
        observerCallbacks.get(type)?.({ getEntries: () => entries });
      },
      triggerWindowEvent(type: string) {
        for (const cb of [...(domListeners.get(type) ?? [])]) {
          cb();
        }
      },
      domListenerCount(type: string) {
        return domListeners.get(type)?.size ?? 0;
      },
    };
  }

  it("captures LCP finalization, INP interaction gating, CLS windows, long tasks, and sanitized resources", () => {
    const env = setupMockPerformanceEnv();

    const first = env.evalScript<PagePerformanceHookInstallResult>(
      createInstallPerformanceListenerScript()
    );
    expect(first).toEqual({
      installed: true,
      alreadyInstalled: false,
      replacedStaleHook: false,
      version: PAGE_PERFORMANCE_HOOK_VERSION,
    });

    // Duplicate installation does not register duplicate listeners
    const second = env.evalScript<PagePerformanceHookInstallResult>(
      createInstallPerformanceListenerScript()
    );
    expect(second.alreadyInstalled).toBe(true);
    expect(env.domListenerCount("pointerdown")).toBe(1);

    // Before user interaction: INP must remain null (never 0) and CLS is 0 when supported
    const initialDrain = env.evalScript<RawPagePerformancePayload>(
      createDrainPerformanceBufferScript()
    );
    expect(initialDrain.pageUrl).toBe("https://app.example.com/checkout");
    expect(initialDrain.inp.valueMs).toBeNull();
    expect(initialDrain.cls.value).toBe(0);
    expect(initialDrain.navigation?.ttfbMs).toBe(120);
    expect(initialDrain.navigation?.fcpMs).toBe(340);

    // Emit LCP candidate -> finalize on pointerdown -> later LCP candidate must be ignored
    env.emitPerformanceEntries("largest-contentful-paint", [
      { startTime: 1850, element: { tagName: "img" } },
    ]);
    env.triggerWindowEvent("pointerdown");
    env.emitPerformanceEntries("largest-contentful-paint", [
      { startTime: 3900, element: { tagName: "div" } },
    ]);

    // Emit user interactions (hover has interactionId 0 and must be ignored)
    env.emitPerformanceEntries("event", [
      { name: "mousemove", interactionId: 0, duration: 999, startTime: 100 },
      { name: "click", interactionId: 101, duration: 180, startTime: 1900 },
      { name: "keydown", interactionId: 102, duration: 95, startTime: 2200 },
    ]);

    // Emit CLS: one hadRecentInput shift (ignored) + two within 1s window + one new window > 1s later
    env.emitPerformanceEntries("layout-shift", [
      { hadRecentInput: true, value: 0.45, startTime: 500 },
      { hadRecentInput: false, value: 0.08, startTime: 800 },
      { hadRecentInput: false, value: 0.07, startTime: 1200 },
      { hadRecentInput: false, value: 0.04, startTime: 3000 },
    ]);

    // Emit long task + resource URLs with sensitive query params
    env.emitPerformanceEntries("longtask", [
      {
        startTime: 400,
        duration: 140,
        attribution: [{ containerType: "window" }],
      },
      { startTime: 600, duration: 40 },
    ]);
    env.emitPerformanceEntries("resource", [
      {
        name: "https://cdn.example.com/app.js?api_key=secret#hash",
        initiatorType: "script",
        startTime: 100,
        duration: 320,
        transferSize: 45000,
        responseStart: 210,
      },
      {
        name: "https://fonts.example.com/inter.woff2?v=1",
        initiatorType: "css",
        startTime: 150,
        duration: 120,
        transferSize: 0,
        responseStart: 0,
      },
    ]);

    const drained = env.evalScript<RawPagePerformancePayload>(
      createDrainPerformanceBufferScript()
    );
    expect(drained.lcp.valueMs).toBe(1850);
    expect(drained.lcp.isFinalized).toBe(true);
    expect(drained.lcp.candidateCount).toBe(1);
    expect(drained.inp.valueMs).toBe(180);
    expect(drained.inp.interactionCount).toBe(2);
    expect(drained.cls.value).toBe(0.15);
    expect(drained.cls.windowCount).toBe(2);
    expect(drained.longTasks).toHaveLength(1);
    expect(drained.longTasks[0]?.durationMs).toBe(140);
    expect(drained.resources).toHaveLength(2);
    expect(drained.resources[0]?.url).toBe("https://cdn.example.com/app.js");

    expect(env.evalScript<boolean>(createTeardownPerformanceListenerScript())).toBe(
      true
    );
    expect(env.domListenerCount("pointerdown")).toBe(0);
    expect(env.mockWindow[PAGE_PERFORMANCE_HOOK_KEY]).toBeUndefined();
  });

  it("replaces stale hooks cleanly without duplicating DOM listeners", () => {
    const env = setupMockPerformanceEnv();
    const staleTeardown = vi.fn(() => true);
    env.mockWindow[PAGE_PERFORMANCE_HOOK_KEY] = {
      installed: true,
      version: PAGE_PERFORMANCE_HOOK_VERSION - 1,
      teardown: staleTeardown,
    };

    const result = env.evalScript<PagePerformanceHookInstallResult>(
      createInstallPerformanceListenerScript()
    );
    expect(result.replacedStaleHook).toBe(true);
    expect(staleTeardown).toHaveBeenCalledTimes(1);
    expect(env.domListenerCount("pointerdown")).toBe(1);
  });

  it("retains multi-navigation history across reloads in PerformanceCollector", () => {
    const collector = createPerformanceCollector({ pollIntervalMs: 60000 });
    const basePayload = (sessionId: string, ttfb: number, lcp: number): RawPagePerformancePayload => ({
      sessionId,
      pageUrl: `https://app.example.com/${sessionId}?secret=abc`,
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
        timestamp: ttfb * 1000,
        ttfbMs: ttfb,
        domInteractiveMs: ttfb + 200,
        domContentLoadedMs: ttfb + 350,
        loadEventMs: ttfb + 700,
        fcpMs: ttfb + 150,
      },
      lcp: {
        valueMs: lcp,
        isFinalized: true,
        candidateCount: 1,
      },
      inp: {
        valueMs: null,
        interactionCount: 0,
      },
      cls: {
        value: 0,
        shiftCount: 0,
        windowCount: 0,
      },
      longTasks: [],
      resources: [
        {
          url: "https://cdn.example.com/fonts/sans.woff2?token=1",
          initiatorType: "css",
          startTimeMs: 40,
          durationMs: 110,
          transferSize: 12000,
          hasDetailedTiming: true,
          timestamp: ttfb * 1000 + 50,
        },
      ],
      timelineEvents: [],
    });

    collector.ingestPayload(basePayload("nav-a", 120, 1400));
    collector.ingestPayload(basePayload("nav-b", 380, 2900));

    const snapshot = collector.getSnapshot();
    expect(snapshot.pageUrl).toBe("https://app.example.com/nav-b");
    expect(snapshot.navigations).toHaveLength(2);
    expect(snapshot.cwvHistory).toHaveLength(2);
    expect(snapshot.resources[0]?.category).toBe("font");
    expect(snapshot.resources[0]?.url).toBe(
      "https://cdn.example.com/fonts/sans.woff2"
    );
    expect(snapshot.lcp.rating).toBe("needs-improvement");
    expect(snapshot.inp.rating).toBe("unavailable");
    expect(snapshot.cls.rating).toBe("good");
  });

  it("captures Load Event after earlier DOMContentLoaded drain and handles single-nav CWV upsert + site navigation lifecycle", async () => {
    const navEntries: unknown[] = [
      {
        startTime: 0,
        requestStart: 10,
        responseStart: 120,
        domInteractive: 300,
        domContentLoadedEventEnd: 480,
        loadEventEnd: 0,
      },
    ];
    const resourceEntries: unknown[] = [
      {
        name: "https://site-a.example/bundle.js?v=1",
        initiatorType: "script",
        startTime: 25,
        duration: 180,
        transferSize: 55000,
        responseStart: 80,
      },
    ];

    class FallbackOnlyObserver {
      static supportedEntryTypes = [
        "largest-contentful-paint",
        "event",
        "layout-shift",
        "longtask",
      ];
      cb: (list: { getEntries: () => unknown[] }) => void;
      constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
        this.cb = cb;
      }
      observe() {}
      disconnect = vi.fn();
    }

    const domListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const mockWin: Record<string, unknown> = {
      location: { href: "https://site-a.example/home" },
      document: {
        visibilityState: "visible",
        addEventListener: vi.fn((t: string, cb: () => void) => {
          const s = docListeners.get(t) ?? new Set();
          s.add(cb);
          docListeners.set(t, s);
        }),
        removeEventListener: vi.fn((t: string, cb: () => void) => {
          docListeners.get(t)?.delete(cb);
        }),
      },
      performance: {
        getEntriesByType: (type: string) => {
          if (type === "navigation") return navEntries;
          if (type === "resource") return resourceEntries;
          return [];
        },
      },
      PerformanceObserver: FallbackOnlyObserver,
      addEventListener: vi.fn((t: string, cb: () => void) => {
        const s = domListeners.get(t) ?? new Set();
        s.add(cb);
        domListeners.set(t, s);
      }),
      removeEventListener: vi.fn((t: string, cb: () => void) => {
        domListeners.get(t)?.delete(cb);
      }),
    };

    const runScript = <T,>(script: string): T =>
      vm.runInContext(
        script,
        vm.createContext({ window: mockWin, Object, Array, Number, String, Date, Math })
      ) as T;

    // 1. Drain while loadEventEnd === 0: captures DOMContentLoaded + resource fallback
    runScript(createInstallPerformanceListenerScript());
    const firstDrain = runScript<RawPagePerformancePayload>(
      createDrainPerformanceBufferScript()
    );
    expect(firstDrain.navigation?.domContentLoadedMs).toBe(480);
    expect(firstDrain.navigation?.loadEventMs).toBeNull();
    expect(firstDrain.resources).toHaveLength(1);
    expect(firstDrain.timelineEvents.map((e) => e.label)).toEqual([
      "DOMContentLoaded",
    ]);

    // 2. Finish loadEventEnd > 0: Load Event must still be captured on next drain!
    (navEntries[0] as { loadEventEnd: number }).loadEventEnd = 960;
    const secondDrain = runScript<RawPagePerformancePayload>(
      createDrainPerformanceBufferScript()
    );
    expect(secondDrain.navigation?.loadEventMs).toBe(960);
    expect(secondDrain.resources).toHaveLength(0);
    expect(secondDrain.timelineEvents.map((e) => e.label)).toEqual([
      "Load Event",
    ]);

    // 3. Verify collector upserts CWV per navigationId (no fake multi-point trend on 1 load)
    const navCallbacks = new Set<() => void>();
    (globalThis as { window?: unknown }).window = {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
    (globalThis as { chrome?: unknown }).chrome = {
      devtools: {
        inspectedWindow: {
          eval: (script: string, cb: (res: unknown) => void) => {
            cb(runScript(script));
          },
        },
        network: {
          onNavigated: {
            addListener: vi.fn((cb: () => void) => navCallbacks.add(cb)),
            removeListener: vi.fn((cb: () => void) => navCallbacks.delete(cb)),
          },
        },
      },
    };

    const collector = createPerformanceCollector({ pollIntervalMs: 60000 });
    await collector.start();
    // Repeated start() must not register duplicate onNavigated listeners
    await collector.start();
    expect(navCallbacks.size).toBe(1);

    // Same navigation receiving updated CLS + LCP keeps 1 cwvHistory point
    collector.ingestPayload({
      ...secondDrain,
      sessionId: "same-nav",
      lcp: { valueMs: null, isFinalized: false, candidateCount: 0 },
    });
    collector.ingestPayload({
      ...secondDrain,
      sessionId: "same-nav",
      lcp: { valueMs: 1450, isFinalized: true, candidateCount: 1 },
    });
    expect(collector.getSnapshot().cwvHistory).toHaveLength(1);
    expect(collector.getSnapshot().cwvHistory[0]?.lcpMs).toBe(1450);

    // Navigating to a new site wipes window hook -> onNavigated reinstalls + drains immediately
    runScript(createTeardownPerformanceListenerScript());
    mockWin.location = { href: "https://site-b.example/pricing" };
    for (const cb of navCallbacks) {
      cb();
    }
    await new Promise((r) => setTimeout(r, 15));

    const afterNav = collector.getSnapshot();
    expect(afterNav.pageUrl).toBe("https://site-b.example/pricing");
    expect(afterNav.navigations.length).toBeGreaterThanOrEqual(2);

    await collector.stop();
    expect(navCallbacks.size).toBe(0);
    delete (globalThis as { window?: unknown }).window;
  });

  it("freezes collector API and filters malformed/spoofed drained performance events safely", async () => {
    const env = setupMockPerformanceEnv();
    env.evalScript(createInstallPerformanceListenerScript());
    expect(Object.isFrozen(env.mockWindow[PAGE_PERFORMANCE_HOOK_KEY])).toBe(true);

    const collector = createPerformanceCollector({ pollIntervalMs: 60000 });
    collector.ingestPayload({
      sessionId: "sec-1",
      pageUrl: "https://user:pass@app.example.com/home?secret=1#hash",
      supported: {
        lcp: true,
        inp: true,
        cls: true,
        longtask: true,
        resource: true,
        navigation: true,
        paint: true,
      },
      navigation: null,
      lcp: { valueMs: null, isFinalized: false, candidateCount: 0 },
      inp: { valueMs: null, interactionCount: 0 },
      cls: { value: null, shiftCount: 0, windowCount: 0 },
      longTasks: [],
      resources: [],
      timelineEvents: [
        {
          kind: "spoofed-event" as unknown as "lcp",
          label: "Should be dropped",
          relativeTimeMs: 10,
          timestamp: 1700000001000,
        },
        {
          kind: "lcp",
          label: "LCP token=secretvalue",
          relativeTimeMs: 500,
          timestamp: 1700000002000,
        },
      ],
    });

    const snap = collector.getSnapshot();
    expect(snap.pageUrl).toBe("https://app.example.com/home");
    expect(snap.timelineEvents).toHaveLength(1);
    expect(snap.timelineEvents[0]?.kind).toBe("lcp");
    expect(snap.timelineEvents[0]?.label).toContain("[REDACTED]");
    await collector.stop();
  });
});
