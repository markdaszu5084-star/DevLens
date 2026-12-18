import type {
  PerformanceApiSupportFlags,
  PerformanceTimelineEventKind,
  RawPagePerformancePayload,
} from "./types";

export const PAGE_PERFORMANCE_HOOK_KEY = "__devlensPerformanceCollector";
export const PAGE_PERFORMANCE_HOOK_VERSION = 1;
export const MAX_PERF_RESOURCE_BUFFER = 300;
export const MAX_PERF_LONGTASK_BUFFER = 150;
export const MAX_PERF_TIMELINE_BUFFER = 200;

export interface PagePerformanceHookInstallResult {
  installed: boolean;
  alreadyInstalled: boolean;
  replacedStaleHook: boolean;
  version: number;
}

export interface PagePerformanceCollectorApi {
  installed: boolean;
  version: number;
  drain: () => RawPagePerformancePayload;
  teardown: () => boolean;
}

/**
 * Installs the MAIN-world Web Performance observer hook on `targetWindow`.
 * Must stay strictly self-contained (using only parameters and standard browser
 * globals) so `createInstallPerformanceListenerScript()` can serialize it
 * cleanly for `chrome.devtools.inspectedWindow.eval`.
 */
export function installPagePerformanceHook(
  targetWindow: Window & Record<string, unknown>,
  hookKey: string,
  hookVersion: number,
  maxResources: number,
  maxLongTasks: number,
  maxTimeline: number
): PagePerformanceHookInstallResult {
  const existingRaw = targetWindow[hookKey];
  const existing =
    existingRaw !== null && typeof existingRaw === "object"
      ? (existingRaw as Partial<PagePerformanceCollectorApi>)
      : undefined;

  if (
    existing &&
    existing.installed === true &&
    existing.version === hookVersion &&
    typeof existing.drain === "function" &&
    typeof existing.teardown === "function"
  ) {
    return {
      installed: true,
      alreadyInstalled: true,
      replacedStaleHook: false,
      version: hookVersion,
    };
  }

  let replacedStaleHook = false;
  if (existing) {
    replacedStaleHook = true;
    if (typeof existing.teardown === "function") {
      try {
        existing.teardown();
      } catch {
        // Ignore teardown failures on stale hooks.
      }
    }
    try {
      delete targetWindow[hookKey];
    } catch {
      targetWindow[hookKey] = undefined;
    }
  }

  let isTornDown = false;
  const sessionStartedAt = Date.now();
  const sessionId =
    String(sessionStartedAt) + "-" + String(Math.random()).slice(2, 8);

  function sanitizeRawUrl(rawUrl: unknown): string {
    if (typeof rawUrl !== "string" || !rawUrl) {
      return "";
    }
    const noHash = rawUrl.split("#")[0] ?? "";
    const noQuery = noHash.split("?")[0] ?? "";
    return noQuery
      .replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1")
      .slice(0, 500);
  }

  function pushBounded<T>(list: T[], item: T, cap: number): void {
    if (list.length >= cap) {
      list.shift();
    }
    list.push(item);
  }

  const perf = targetWindow.performance as
    | (Performance & {
        getEntriesByType?: (type: string) => PerformanceEntryList;
      })
    | undefined;
  const PerfObserverCtor = (
    targetWindow as unknown as {
      PerformanceObserver?: typeof PerformanceObserver;
    }
  ).PerformanceObserver;

  const supportedTypes: string[] = Array.isArray(
    PerfObserverCtor?.supportedEntryTypes
  )
    ? (PerfObserverCtor?.supportedEntryTypes as string[])
    : [];

  function hasEntryTypeSupport(type: string): boolean {
    if (typeof PerfObserverCtor !== "function") {
      return false;
    }
    if (supportedTypes.length > 0) {
      return supportedTypes.indexOf(type) !== -1;
    }
    return true;
  }

  const supported: PerformanceApiSupportFlags = {
    lcp: hasEntryTypeSupport("largest-contentful-paint"),
    inp: hasEntryTypeSupport("event"),
    cls: hasEntryTypeSupport("layout-shift"),
    longtask: hasEntryTypeSupport("longtask"),
    resource:
      hasEntryTypeSupport("resource") ||
      typeof perf?.getEntriesByType === "function",
    navigation: typeof perf?.getEntriesByType === "function",
    paint:
      hasEntryTypeSupport("paint") ||
      typeof perf?.getEntriesByType === "function",
  };

  let lcpValueMs: number | null = null;
  let lcpFinalized = false;
  let lcpCandidateCount = 0;
  let lcpTimestamp: number | undefined;
  let lcpElementTag: string | undefined;

  const interactionMaxById: Record<string, number> = {};
  const interactionIds: string[] = [];
  let inpValueMs: number | null = null;
  let inpTimestamp: number | undefined;

  let clsWindowValue = 0;
  let clsFirstShiftTime = 0;
  let clsLastShiftTime = 0;
  let clsMaxValue = 0;
  let clsShiftCount = 0;
  let clsWindowCount = 0;
  let clsTimestamp: number | undefined;

  let recordedDclTimeline = false;
  let recordedLoadTimeline = false;
  let recordedFcpTimeline = false;
  let fallbackResourceCursor = 0;

  const pendingLongTasks: RawPagePerformancePayload["longTasks"] = [];
  const pendingResources: RawPagePerformancePayload["resources"] = [];
  const pendingTimelineEvents: RawPagePerformancePayload["timelineEvents"] = [];

  const observers: PerformanceObserver[] = [];

  function recordTimeline(
    kind: PerformanceTimelineEventKind,
    label: string,
    relativeTimeMs: number,
    timestamp: number,
    durationMs?: number,
    value?: number
  ): void {
    pushBounded(
      pendingTimelineEvents,
      {
        kind,
        label,
        relativeTimeMs: Math.max(0, Math.round(relativeTimeMs)),
        timestamp,
        ...(typeof durationMs === "number" && Number.isFinite(durationMs)
          ? { durationMs: Math.max(0, Math.round(durationMs)) }
          : {}),
        ...(typeof value === "number" && Number.isFinite(value)
          ? { value }
          : {}),
      },
      maxTimeline
    );
  }

  function finalizeLcp(): void {
    lcpFinalized = true;
  }

  function onVisibilityChange(): void {
    const doc = targetWindow.document as { visibilityState?: string } | undefined;
    if (doc?.visibilityState === "hidden") {
      finalizeLcp();
    }
  }

  targetWindow.addEventListener("pointerdown", finalizeLcp, { capture: true });
  targetWindow.addEventListener("keydown", finalizeLcp, { capture: true });
  targetWindow.addEventListener("pagehide", finalizeLcp, { capture: true });
  if (
    targetWindow.document &&
    typeof targetWindow.document.addEventListener === "function"
  ) {
    targetWindow.document.addEventListener("visibilitychange", onVisibilityChange);
  }

  function computeInpScore(): number | null {
    if (interactionIds.length === 0) {
      return null;
    }
    const durations: number[] = [];
    for (let i = 0; i < interactionIds.length; i += 1) {
      const id = interactionIds[i];
      if (id !== undefined) {
        const val = interactionMaxById[id];
        if (typeof val === "number" && Number.isFinite(val)) {
          durations.push(val);
        }
      }
    }
    if (durations.length === 0) {
      return null;
    }
    durations.sort((a, b) => b - a);
    const highPercentileIdx = Math.min(
      durations.length - 1,
      Math.floor(durations.length / 50)
    );
    const chosen = durations[highPercentileIdx];
    return typeof chosen === "number" ? Math.round(chosen) : null;
  }

  function observeType(
    type: string,
    handler: (entries: readonly PerformanceEntry[]) => void,
    extraOptions?: Record<string, unknown>
  ): boolean {
    if (typeof PerfObserverCtor !== "function") {
      return false;
    }
    if (supportedTypes.length > 0 && supportedTypes.indexOf(type) === -1) {
      return false;
    }
    try {
      const obs = new PerfObserverCtor((list) => {
        if (isTornDown) {
          return;
        }
        handler(list.getEntries());
      });
      const options: Record<string, unknown> = { type, buffered: true };
      if (extraOptions) {
        const keys = Object.keys(extraOptions);
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i];
          if (k !== undefined) {
            options[k] = extraOptions[k];
          }
        }
      }
      obs.observe(options as PerformanceObserverInit);
      observers.push(obs);
      return true;
    } catch {
      return false;
    }
  }

  supported.lcp = observeType("largest-contentful-paint", (entries) => {
    if (lcpFinalized) {
      return;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i] as PerformanceEntry & {
        renderTime?: number;
        loadTime?: number;
        element?: { tagName?: string } | null;
      };
      const rawStart =
        typeof entry.startTime === "number" && Number.isFinite(entry.startTime)
          ? entry.startTime
          : 0;
      if (rawStart < 0) {
        continue;
      }
      lcpValueMs = Math.round(rawStart);
      lcpCandidateCount += 1;
      lcpTimestamp = Date.now();
      const rawTag = entry.element?.tagName;
      if (typeof rawTag === "string" && rawTag) {
        lcpElementTag = rawTag.toUpperCase().slice(0, 32);
      }
      recordTimeline(
        "lcp",
        `LCP candidate${lcpElementTag ? ` (${lcpElementTag})` : ""}`,
        rawStart,
        lcpTimestamp,
        undefined,
        lcpValueMs
      );
    }
  });

  supported.inp = observeType(
    "event",
    (entries) => {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i] as PerformanceEntry & {
          interactionId?: number;
        };
        const interactionId = entry.interactionId;
        if (
          typeof interactionId !== "number" ||
          !Number.isFinite(interactionId) ||
          interactionId <= 0
        ) {
          continue;
        }
        const duration =
          typeof entry.duration === "number" && Number.isFinite(entry.duration)
            ? Math.max(0, entry.duration)
            : 0;
        const key = String(interactionId);
        const existingDuration = interactionMaxById[key];
        if (existingDuration === undefined) {
          if (interactionIds.length >= 200) {
            const oldestKey = interactionIds.shift();
            if (oldestKey !== undefined) {
              delete interactionMaxById[oldestKey];
            }
          }
          interactionIds.push(key);
          interactionMaxById[key] = duration;
        } else if (duration > existingDuration) {
          interactionMaxById[key] = duration;
        }
        inpTimestamp = Date.now();
        recordTimeline(
          "inp",
          `Interaction (${entry.name || "event"})`,
          entry.startTime,
          inpTimestamp,
          duration
        );
      }
      inpValueMs = computeInpScore();
    },
    { durationThreshold: 16 }
  );

  supported.cls = observeType("layout-shift", (entries) => {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i] as PerformanceEntry & {
        hadRecentInput?: boolean;
        value?: number;
      };
      if (entry.hadRecentInput) {
        continue;
      }
      const value =
        typeof entry.value === "number" &&
        Number.isFinite(entry.value) &&
        entry.value >= 0
          ? entry.value
          : 0;
      const startTime =
        typeof entry.startTime === "number" && Number.isFinite(entry.startTime)
          ? Math.max(0, entry.startTime)
          : 0;

      const startsNewWindow =
        clsWindowCount === 0 ||
        startTime - clsLastShiftTime > 1000 ||
        startTime - clsFirstShiftTime > 5000;

      if (startsNewWindow) {
        clsWindowValue = value;
        clsFirstShiftTime = startTime;
        clsWindowCount += 1;
      } else {
        clsWindowValue += value;
      }

      clsLastShiftTime = startTime;
      if (clsWindowValue > clsMaxValue) {
        clsMaxValue = clsWindowValue;
      }
      clsShiftCount += 1;
      clsTimestamp = Date.now();
      if (value > 0) {
        recordTimeline(
          "cls",
          "Unexpected layout shift",
          startTime,
          clsTimestamp,
          undefined,
          Number(value.toFixed(4))
        );
      }
    }
  });

  supported.longtask = observeType("longtask", (entries) => {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i] as PerformanceEntry & {
        attribution?: Array<{ containerType?: string }>;
      };
      const durationMs =
        typeof entry.duration === "number" && Number.isFinite(entry.duration)
          ? Math.round(entry.duration)
          : 0;
      if (durationMs <= 50) {
        continue;
      }
      const startTimeMs =
        typeof entry.startTime === "number" && Number.isFinite(entry.startTime)
          ? Math.max(0, Math.round(entry.startTime))
          : 0;
      const containerType = entry.attribution?.[0]?.containerType;
      const now = Date.now();
      pushBounded(
        pendingLongTasks,
        {
          startTimeMs,
          durationMs,
          ...(typeof containerType === "string" && containerType
            ? { containerType: containerType.slice(0, 40) }
            : {}),
          timestamp: now,
        },
        maxLongTasks
      );
      recordTimeline(
        "longtask",
        `Long task (${durationMs} ms)`,
        startTimeMs,
        now,
        durationMs
      );
    }
  });

  function recordResourceEntries(entries: readonly PerformanceEntry[]): void {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i] as PerformanceResourceTiming;
      const safeUrl = sanitizeRawUrl(entry.name);
      if (!safeUrl) {
        continue;
      }
      const durationMs =
        typeof entry.duration === "number" &&
        Number.isFinite(entry.duration) &&
        entry.duration >= 0
          ? Math.round(entry.duration)
          : 0;
      const startTimeMs =
        typeof entry.startTime === "number" &&
        Number.isFinite(entry.startTime) &&
        entry.startTime >= 0
          ? Math.round(entry.startTime)
          : 0;
      const transferSize =
        typeof entry.transferSize === "number" &&
        Number.isFinite(entry.transferSize) &&
        entry.transferSize >= 0
          ? Math.round(entry.transferSize)
          : 0;
      const responseStart =
        typeof entry.responseStart === "number" ? entry.responseStart : 0;
      pushBounded(
        pendingResources,
        {
          url: safeUrl,
          initiatorType:
            typeof entry.initiatorType === "string" && entry.initiatorType
              ? entry.initiatorType.toLowerCase().slice(0, 40)
              : "other",
          startTimeMs,
          durationMs,
          transferSize,
          hasDetailedTiming: responseStart > 0 || transferSize > 0,
          timestamp: Date.now(),
        },
        maxResources
      );
    }
  }

  const resourceObserved = observeType("resource", recordResourceEntries);
  supported.resource =
    resourceObserved || typeof perf?.getEntriesByType === "function";

  function readNavigationAndFcp(): RawPagePerformancePayload["navigation"] {
    if (typeof perf?.getEntriesByType !== "function") {
      return null;
    }

    let fcpMs: number | null = null;
    try {
      const paintEntries = perf.getEntriesByType("paint");
      for (let i = 0; i < paintEntries.length; i += 1) {
        const paint = paintEntries[i];
        if (
          paint?.name === "first-contentful-paint" &&
          typeof paint.startTime === "number" &&
          Number.isFinite(paint.startTime) &&
          paint.startTime >= 0
        ) {
          fcpMs = Math.round(paint.startTime);
          if (!recordedFcpTimeline) {
            recordedFcpTimeline = true;
            recordTimeline(
              "fcp",
              "First Contentful Paint",
              fcpMs,
              sessionStartedAt + fcpMs,
              undefined,
              fcpMs
            );
          }
          break;
        }
      }
    } catch {
      // Ignore paint API errors
    }

    try {
      const navEntries = perf.getEntriesByType("navigation");
      const nav = navEntries[0] as PerformanceNavigationTiming | undefined;
      if (!nav) {
        return fcpMs !== null
          ? {
              timestamp: sessionStartedAt,
              ttfbMs: null,
              domInteractiveMs: null,
              domContentLoadedMs: null,
              loadEventMs: null,
              fcpMs,
            }
          : null;
      }

      const ttfbMs =
        typeof nav.responseStart === "number" &&
        typeof nav.requestStart === "number" &&
        nav.responseStart > 0 &&
        nav.responseStart >= nav.requestStart
          ? Math.round(nav.responseStart - nav.requestStart)
          : null;
      const domInteractiveMs =
        typeof nav.domInteractive === "number" && nav.domInteractive > 0
          ? Math.round(nav.domInteractive - (nav.startTime || 0))
          : null;
      const domContentLoadedMs =
        typeof nav.domContentLoadedEventEnd === "number" &&
        nav.domContentLoadedEventEnd > 0
          ? Math.round(nav.domContentLoadedEventEnd - (nav.startTime || 0))
          : null;
      const loadEventMs =
        typeof nav.loadEventEnd === "number" && nav.loadEventEnd > 0
          ? Math.round(nav.loadEventEnd - (nav.startTime || 0))
          : null;

      if (!recordedDclTimeline && domContentLoadedMs !== null) {
        recordedDclTimeline = true;
        recordTimeline(
          "navigation",
          "DOMContentLoaded",
          domContentLoadedMs,
          sessionStartedAt + domContentLoadedMs,
          undefined,
          domContentLoadedMs
        );
      }

      if (!recordedLoadTimeline && loadEventMs !== null) {
        recordedLoadTimeline = true;
        recordTimeline(
          "navigation",
          "Load Event",
          loadEventMs,
          sessionStartedAt + loadEventMs,
          undefined,
          loadEventMs
        );
      }

      return {
        timestamp: sessionStartedAt,
        ttfbMs,
        domInteractiveMs,
        domContentLoadedMs,
        loadEventMs,
        fcpMs,
      };
    } catch {
      return null;
    }
  }

  const collectorApi: PagePerformanceCollectorApi = Object.freeze({
    installed: true,
    version: hookVersion,
    drain(): RawPagePerformancePayload {
      if (!resourceObserved && typeof perf?.getEntriesByType === "function") {
        try {
          const allResourceEntries = perf.getEntriesByType("resource");
          if (allResourceEntries.length > fallbackResourceCursor) {
            recordResourceEntries(
              allResourceEntries.slice(fallbackResourceCursor)
            );
            fallbackResourceCursor = allResourceEntries.length;
          }
        } catch {
          // Ignore resource timing fallback errors
        }
      }
      const navigation = readNavigationAndFcp();
      const pageUrl = sanitizeRawUrl(targetWindow.location?.href);
      return {
        sessionId,
        pageUrl,
        supported: { ...supported },
        navigation,
        lcp: {
          valueMs: lcpValueMs,
          isFinalized: lcpFinalized,
          candidateCount: lcpCandidateCount,
          ...(lcpTimestamp !== undefined ? { timestamp: lcpTimestamp } : {}),
          ...(lcpElementTag ? { elementTag: lcpElementTag } : {}),
        },
        inp: {
          valueMs: inpValueMs,
          interactionCount: interactionIds.length,
          ...(inpTimestamp !== undefined ? { timestamp: inpTimestamp } : {}),
        },
        cls: {
          value: supported.cls ? Number(clsMaxValue.toFixed(4)) : null,
          shiftCount: clsShiftCount,
          windowCount: clsWindowCount,
          ...(clsTimestamp !== undefined ? { timestamp: clsTimestamp } : {}),
        },
        longTasks: pendingLongTasks.splice(0, pendingLongTasks.length),
        resources: pendingResources.splice(0, pendingResources.length),
        timelineEvents: pendingTimelineEvents.splice(
          0,
          pendingTimelineEvents.length
        ),
      };
    },
    teardown(): boolean {
      isTornDown = true;
      for (let i = 0; i < observers.length; i += 1) {
        try {
          observers[i]?.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }
      observers.length = 0;
      targetWindow.removeEventListener("pointerdown", finalizeLcp, {
        capture: true,
      });
      targetWindow.removeEventListener("keydown", finalizeLcp, {
        capture: true,
      });
      targetWindow.removeEventListener("pagehide", finalizeLcp, {
        capture: true,
      });
      if (
        targetWindow.document &&
        typeof targetWindow.document.removeEventListener === "function"
      ) {
        targetWindow.document.removeEventListener(
          "visibilitychange",
          onVisibilityChange
        );
      }
      pendingLongTasks.length = 0;
      pendingResources.length = 0;
      pendingTimelineEvents.length = 0;
      try {
        delete targetWindow[hookKey];
      } catch {
        targetWindow[hookKey] = undefined;
      }
      return true;
    },
  });

  try {
    Object.defineProperty(targetWindow, hookKey, {
      value: collectorApi,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  } catch {
    targetWindow[hookKey] = collectorApi;
  }

  return {
    installed: true,
    alreadyInstalled: false,
    replacedStaleHook,
    version: hookVersion,
  };
}

export function createInstallPerformanceListenerScript(): string {
  return `(${installPagePerformanceHook.toString()})(window, ${JSON.stringify(PAGE_PERFORMANCE_HOOK_KEY)}, ${JSON.stringify(PAGE_PERFORMANCE_HOOK_VERSION)}, ${JSON.stringify(MAX_PERF_RESOURCE_BUFFER)}, ${JSON.stringify(MAX_PERF_LONGTASK_BUFFER)}, ${JSON.stringify(MAX_PERF_TIMELINE_BUFFER)})`;
}

export function createDrainPerformanceBufferScript(): string {
  return `(() => {
  const collector = window[${JSON.stringify(PAGE_PERFORMANCE_HOOK_KEY)}];
  if (!collector || typeof collector.drain !== "function") {
    return null;
  }
  return collector.drain();
})()`;
}

export function createTeardownPerformanceListenerScript(): string {
  return `(() => {
  const collector = window[${JSON.stringify(PAGE_PERFORMANCE_HOOK_KEY)}];
  if (collector && typeof collector.teardown === "function") {
    return collector.teardown();
  }
  return false;
})()`;
}
