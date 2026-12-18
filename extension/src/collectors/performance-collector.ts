import {
  rateClsScore,
  rateInpMs,
  rateLcpMs,
} from "../analysis/performance-analysis-engine";
import {
  isExtensionNetworkUrl,
  sanitizeErrorText,
  sanitizeNetworkUrl,
} from "../shared/messaging";
import {
  createDrainPerformanceBufferScript,
  createInstallPerformanceListenerScript,
  createTeardownPerformanceListenerScript,
} from "../shared/page-performance-hook";
import type {
  CollectorState,
  CoreWebVitalsObservationPoint,
  NormalizedResourceCategory,
  PerformanceApiSupportFlags,
  PerformanceCollectorSnapshot,
  PerformanceLongTaskRecord,
  PerformanceMetricObservation,
  PerformanceNavigationTimingSample,
  PerformanceResourceRecord,
  PerformanceTimelineEvent,
  PerformanceTimelineEventKind,
  RawPagePerformancePayload,
} from "../shared/types";

const DEFAULT_POLL_INTERVAL_MS = 1000;
const MAX_NAVIGATIONS = 25;
const MAX_CWV_HISTORY = 40;
const MAX_RESOURCES = 400;
const MAX_LONG_TASKS = 200;
const MAX_TIMELINE_EVENTS = 250;

export type PerformanceCollectorListener = (
  snapshot: PerformanceCollectorSnapshot
) => void;

export interface PerformanceCollectorOptions {
  pollIntervalMs?: number;
}

interface EvalResult<T> {
  ok: boolean;
  value?: T;
  errorMessage?: string;
}

function evaluateInInspectedWindow<T>(script: string): Promise<EvalResult<T>> {
  return new Promise((resolve) => {
    if (
      typeof chrome === "undefined" ||
      !chrome.devtools?.inspectedWindow?.eval
    ) {
      resolve({
        ok: false,
        errorMessage: "chrome.devtools.inspectedWindow.eval is unavailable.",
      });
      return;
    }

    try {
      chrome.devtools.inspectedWindow.eval(script, (result, exceptionInfo) => {
        if (exceptionInfo && (exceptionInfo.isError || exceptionInfo.isException)) {
          const detail =
            exceptionInfo.description ||
            exceptionInfo.value ||
            exceptionInfo.code ||
            "Inspected window evaluation failed.";
          resolve({ ok: false, errorMessage: detail });
          return;
        }

        resolve({ ok: true, value: result as T });
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to invoke inspectedWindow.eval.";
      resolve({ ok: false, errorMessage: message });
    }
  });
}

function getExtensionId(): string | undefined {
  if (typeof chrome !== "undefined" && chrome.runtime?.id) {
    return chrome.runtime.id;
  }
  return undefined;
}

export { rateClsScore, rateInpMs, rateLcpMs };

function normalizeResourceCategory(
  rawInitiatorType: string,
  sanitizedUrl: string
): NormalizedResourceCategory {
  const initiator = rawInitiatorType.trim().toLowerCase();
  const pathLower = sanitizedUrl.toLowerCase();

  if (/\.(woff2?|ttf|otf|eot)$/.test(pathLower) || initiator === "font") {
    return "font";
  }
  if (/\.css$/.test(pathLower)) {
    return "stylesheet";
  }
  if (
    /\.(m?js|cjs)$/.test(pathLower) ||
    initiator === "script"
  ) {
    return "script";
  }
  if (
    /\.(png|jpe?g|webp|gif|avif|svg|ico)$/.test(pathLower) ||
    initiator === "img" ||
    initiator === "image"
  ) {
    return "image";
  }
  if (initiator === "css") {
    return "stylesheet";
  }
  if (initiator === "fetch" || initiator === "xmlhttprequest") {
    return "fetch-xhr";
  }
  if (
    initiator === "navigation" ||
    initiator === "document" ||
    initiator === "iframe"
  ) {
    return "document";
  }
  return "other";
}

function createEmptySupportFlags(): PerformanceApiSupportFlags {
  return {
    lcp: false,
    inp: false,
    cls: false,
    longtask: false,
    resource: false,
    navigation: false,
    paint: false,
  };
}

function createEmptyMetricObservation(): PerformanceMetricObservation {
  return {
    value: null,
    rating: "unavailable",
    supported: false,
    isFinalized: false,
    sampleCount: 0,
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ALLOWED_TIMELINE_KINDS: ReadonlySet<PerformanceTimelineEventKind> =
  new Set(["navigation", "fcp", "lcp", "cls", "inp", "longtask"]);

function isRawPayload(value: unknown): value is RawPagePerformancePayload {
  return (
    isObjectRecord(value) &&
    typeof value.sessionId === "string" &&
    value.sessionId.trim().length > 0 &&
    value.sessionId.length <= 120 &&
    typeof value.pageUrl === "string" &&
    value.pageUrl.length <= 2000 &&
    isObjectRecord(value.supported) &&
    isObjectRecord(value.lcp) &&
    isObjectRecord(value.inp) &&
    isObjectRecord(value.cls) &&
    Array.isArray(value.longTasks) &&
    value.longTasks.length <= 300 &&
    Array.isArray(value.resources) &&
    value.resources.length <= 600 &&
    Array.isArray(value.timelineEvents) &&
    value.timelineEvents.length <= 400
  );
}

function areObservationsEqual(
  a: PerformanceMetricObservation,
  b: PerformanceMetricObservation
): boolean {
  return (
    a.value === b.value &&
    a.rating === b.rating &&
    a.supported === b.supported &&
    a.isFinalized === b.isFinalized &&
    a.sampleCount === b.sampleCount
  );
}

/**
 * Collects sanitized Core Web Vitals, navigation timing, resource timing, and
 * main-thread long tasks from the inspected page without touching DOM payloads,
 * cookies, headers, or query parameters.
 */
export class PerformanceCollector {
  private readonly pollIntervalMs: number;
  private readonly snapshotListeners = new Set<PerformanceCollectorListener>();

  private state: CollectorState = "idle";
  private pageUrl: string | undefined;
  private supported: PerformanceApiSupportFlags = createEmptySupportFlags();
  private lcp: PerformanceMetricObservation = createEmptyMetricObservation();
  private inp: PerformanceMetricObservation = createEmptyMetricObservation();
  private cls: PerformanceMetricObservation = createEmptyMetricObservation();
  private navigations: PerformanceNavigationTimingSample[] = [];
  private cwvHistory: CoreWebVitalsObservationPoint[] = [];
  private resources: PerformanceResourceRecord[] = [];
  private longTasks: PerformanceLongTaskRecord[] = [];
  private timelineEvents: PerformanceTimelineEvent[] = [];
  private lastErrorMessage: string | undefined;
  private lastUpdatedAt: number | undefined;

  private pollTimerId: number | null = null;
  private isDraining = false;
  private shouldMonitor = false;
  private isNavigationListenerRegistered = false;
  private idSequence = 0;
  private lifecycleQueue: Promise<void> = Promise.resolve();

  constructor(options: PerformanceCollectorOptions = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  private readonly handleNavigated = (): void => {
    if (!this.shouldMonitor) {
      return;
    }
    void this.runSerialized(async () => {
      if (!this.shouldMonitor) {
        return;
      }
      await this.activateMonitoring();
      await this.drain();
    });
  };

  private runSerialized(task: () => Promise<void>): Promise<void> {
    const next = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  private async activateMonitoring(): Promise<void> {
    this.lastErrorMessage = undefined;
    const installed = await this.installOnInspectedWindow();
    if (!installed || !this.shouldMonitor) {
      return;
    }

    this.state = "active";
    this.lastUpdatedAt = Date.now();
    this.startPolling();
    this.emitSnapshot();
  }

  start(): Promise<void> {
    return this.runSerialized(async () => {
      this.shouldMonitor = true;
      this.registerNavigationListener();

      if (this.state === "active") {
        return;
      }

      await this.activateMonitoring();
    });
  }

  stop(): Promise<void> {
    return this.runSerialized(async () => {
      this.shouldMonitor = false;
      this.stopPolling();
      this.unregisterNavigationListener();

      if (this.state === "active") {
        await this.drain();
      }

      await evaluateInInspectedWindow<boolean>(
        createTeardownPerformanceListenerScript()
      );
      this.state = "stopped";
      this.lastUpdatedAt = Date.now();
      this.emitSnapshot();
    });
  }

  clear(): void {
    this.pageUrl = undefined;
    this.lcp = { ...createEmptyMetricObservation(), supported: this.supported.lcp };
    this.inp = { ...createEmptyMetricObservation(), supported: this.supported.inp };
    this.cls = {
      value: this.supported.cls ? 0 : null,
      rating: this.supported.cls ? "good" : "unavailable",
      supported: this.supported.cls,
      isFinalized: false,
      sampleCount: 0,
    };
    this.navigations = [];
    this.cwvHistory = [];
    this.resources = [];
    this.longTasks = [];
    this.timelineEvents = [];
    this.lastUpdatedAt = Date.now();
    this.emitSnapshot();
  }

  getSnapshot(): PerformanceCollectorSnapshot {
    return {
      state: this.state,
      pageUrl: this.pageUrl,
      supported: { ...this.supported },
      lcp: { ...this.lcp },
      inp: { ...this.inp },
      cls: { ...this.cls },
      navigations: [...this.navigations],
      cwvHistory: [...this.cwvHistory],
      resources: [...this.resources],
      longTasks: [...this.longTasks],
      timelineEvents: [...this.timelineEvents],
      lastErrorMessage: this.lastErrorMessage,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  subscribe(listener: PerformanceCollectorListener): () => void {
    this.snapshotListeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  async drain(): Promise<void> {
    if (this.isDraining) {
      return;
    }

    this.isDraining = true;
    try {
      const result = await evaluateInInspectedWindow<unknown>(
        createDrainPerformanceBufferScript()
      );
      if (!result.ok) {
        this.handleEvalFailure(result.errorMessage);
        return;
      }

      if (result.value === null && this.state === "active") {
        const reinstalled = await this.installOnInspectedWindow();
        if (reinstalled) {
          const afterInstall = await evaluateInInspectedWindow<unknown>(
            createDrainPerformanceBufferScript()
          );
          if (afterInstall.ok && isRawPayload(afterInstall.value)) {
            this.ingestPayload(afterInstall.value);
          }
        }
        return;
      }

      if (isRawPayload(result.value)) {
        this.ingestPayload(result.value);
      }
    } finally {
      this.isDraining = false;
    }
  }

  /**
   * Public ingestion helper (also useful for deterministic unit testing).
   */
  ingestPayload(payload: RawPagePerformancePayload): void {
    const extensionId = getExtensionId();
    const sanitizedPageUrl = sanitizeNetworkUrl(payload.pageUrl) || undefined;
    let hasChanges = false;

    if (sanitizedPageUrl && sanitizedPageUrl !== this.pageUrl) {
      this.pageUrl = sanitizedPageUrl;
      hasChanges = true;
    }

    const nextSupported: PerformanceApiSupportFlags = {
      lcp: Boolean(payload.supported.lcp),
      inp: Boolean(payload.supported.inp),
      cls: Boolean(payload.supported.cls),
      longtask: Boolean(payload.supported.longtask),
      resource: Boolean(payload.supported.resource),
      navigation: Boolean(payload.supported.navigation),
      paint: Boolean(payload.supported.paint),
    };

    if (JSON.stringify(nextSupported) !== JSON.stringify(this.supported)) {
      this.supported = nextSupported;
      hasChanges = true;
    }

    const navigationId = this.upsertNavigation(payload, sanitizedPageUrl ?? "unknown");
    if (navigationId.changed) {
      hasChanges = true;
    }

    const nextLcp: PerformanceMetricObservation = {
      value:
        typeof payload.lcp.valueMs === "number" && Number.isFinite(payload.lcp.valueMs)
          ? Math.max(0, Math.round(payload.lcp.valueMs))
          : null,
      rating: rateLcpMs(
        typeof payload.lcp.valueMs === "number" && Number.isFinite(payload.lcp.valueMs)
          ? payload.lcp.valueMs
          : null
      ),
      supported: nextSupported.lcp,
      isFinalized: Boolean(payload.lcp.isFinalized),
      sampleCount: Math.max(0, payload.lcp.candidateCount || 0),
      ...(payload.lcp.timestamp !== undefined ? { timestamp: payload.lcp.timestamp } : {}),
    };
    if (!areObservationsEqual(this.lcp, nextLcp)) {
      this.lcp = nextLcp;
      hasChanges = true;
    }

    const nextInp: PerformanceMetricObservation = {
      value:
        typeof payload.inp.valueMs === "number" && Number.isFinite(payload.inp.valueMs)
          ? Math.max(0, Math.round(payload.inp.valueMs))
          : null,
      rating: rateInpMs(
        typeof payload.inp.valueMs === "number" && Number.isFinite(payload.inp.valueMs)
          ? payload.inp.valueMs
          : null
      ),
      supported: nextSupported.inp,
      isFinalized: false,
      sampleCount: Math.max(0, payload.inp.interactionCount || 0),
      ...(payload.inp.timestamp !== undefined ? { timestamp: payload.inp.timestamp } : {}),
    };
    if (!areObservationsEqual(this.inp, nextInp)) {
      this.inp = nextInp;
      hasChanges = true;
    }

    const nextClsValue =
      typeof payload.cls.value === "number" && Number.isFinite(payload.cls.value)
        ? Number(Math.max(0, payload.cls.value).toFixed(4))
        : null;
    const nextCls: PerformanceMetricObservation = {
      value: nextClsValue,
      rating: rateClsScore(nextClsValue),
      supported: nextSupported.cls,
      isFinalized: false,
      sampleCount: Math.max(0, payload.cls.shiftCount || 0),
      ...(payload.cls.timestamp !== undefined ? { timestamp: payload.cls.timestamp } : {}),
    };
    if (!areObservationsEqual(this.cls, nextCls)) {
      this.cls = nextCls;
      hasChanges = true;
    }

    if (
      this.appendCwvCheckpointIfChanged(
        navigationId.id,
        nextLcp.value,
        nextInp.value,
        nextCls.value
      )
    ) {
      hasChanges = true;
    }

    for (const rawTask of payload.longTasks) {
      if (!isObjectRecord(rawTask)) {
        continue;
      }
      const durationMs =
        typeof rawTask.durationMs === "number" && Number.isFinite(rawTask.durationMs)
          ? Math.round(rawTask.durationMs)
          : 0;
      if (durationMs <= 50) {
        continue;
      }
      const safeContainer =
        typeof rawTask.containerType === "string" && rawTask.containerType.trim()
          ? sanitizeErrorText(rawTask.containerType, 40)
          : undefined;
      this.idSequence += 1;
      this.longTasks.push({
        id: `lt-${this.idSequence}`,
        navigationId: navigationId.id,
        startTimeMs: Math.max(0, Math.round(rawTask.startTimeMs || 0)),
        durationMs,
        blockingTimeMs: Math.max(0, durationMs - 50),
        ...(safeContainer ? { containerType: safeContainer } : {}),
        timestamp:
          typeof rawTask.timestamp === "number" && Number.isFinite(rawTask.timestamp)
            ? rawTask.timestamp
            : Date.now(),
      });
      hasChanges = true;
    }
    if (this.longTasks.length > MAX_LONG_TASKS) {
      this.longTasks = this.longTasks.slice(this.longTasks.length - MAX_LONG_TASKS);
    }

    for (const rawRes of payload.resources) {
      if (!isObjectRecord(rawRes) || typeof rawRes.url !== "string") {
        continue;
      }
      const sanitizedUrl = sanitizeNetworkUrl(rawRes.url);
      if (!sanitizedUrl || isExtensionNetworkUrl(sanitizedUrl, extensionId)) {
        continue;
      }
      this.idSequence += 1;
      const rawInitiator = (
        typeof rawRes.initiatorType === "string" && rawRes.initiatorType
          ? rawRes.initiatorType
          : "other"
      )
        .toLowerCase()
        .slice(0, 40);
      this.resources.push({
        id: `res-${this.idSequence}`,
        navigationId: navigationId.id,
        url: sanitizedUrl,
        category: normalizeResourceCategory(rawInitiator, sanitizedUrl),
        rawInitiatorType: rawInitiator,
        startTimeMs: Math.max(0, Math.round(rawRes.startTimeMs || 0)),
        durationMs: Math.max(0, Math.round(rawRes.durationMs || 0)),
        transferSize: Math.max(0, Math.round(rawRes.transferSize || 0)),
        hasDetailedTiming: Boolean(rawRes.hasDetailedTiming),
        timestamp:
          typeof rawRes.timestamp === "number" && Number.isFinite(rawRes.timestamp)
            ? rawRes.timestamp
            : Date.now(),
      });
      hasChanges = true;
    }
    if (this.resources.length > MAX_RESOURCES) {
      this.resources = this.resources.slice(this.resources.length - MAX_RESOURCES);
    }

    for (const rawEvent of payload.timelineEvents) {
      if (
        !isObjectRecord(rawEvent) ||
        !ALLOWED_TIMELINE_KINDS.has(rawEvent.kind) ||
        typeof rawEvent.label !== "string"
      ) {
        continue;
      }
      const safeLabel = sanitizeErrorText(rawEvent.label, 120) || rawEvent.kind;
      this.idSequence += 1;
      this.timelineEvents.push({
        id: `evt-${this.idSequence}`,
        navigationId: navigationId.id,
        kind: rawEvent.kind,
        label: safeLabel,
        relativeTimeMs: Math.max(0, Math.round(rawEvent.relativeTimeMs || 0)),
        ...(typeof rawEvent.durationMs === "number" &&
        Number.isFinite(rawEvent.durationMs)
          ? { durationMs: Math.max(0, Math.round(rawEvent.durationMs)) }
          : {}),
        ...(typeof rawEvent.value === "number" && Number.isFinite(rawEvent.value)
          ? { value: rawEvent.value }
          : {}),
        timestamp:
          typeof rawEvent.timestamp === "number" && Number.isFinite(rawEvent.timestamp)
            ? rawEvent.timestamp
            : Date.now(),
      });
      hasChanges = true;
    }
    if (this.timelineEvents.length > MAX_TIMELINE_EVENTS) {
      this.timelineEvents = this.timelineEvents.slice(
        this.timelineEvents.length - MAX_TIMELINE_EVENTS
      );
    }

    if (hasChanges) {
      this.lastUpdatedAt = Date.now();
      this.emitSnapshot();
    }
  }

  private upsertNavigation(
    payload: RawPagePerformancePayload,
    url: string
  ): { id: string; changed: boolean } {
    const existingIndex = this.navigations.findIndex(
      (item) => item.sessionId === payload.sessionId
    );
    const navData = payload.navigation;

    if (existingIndex >= 0) {
      const existing = this.navigations[existingIndex]!;
      if (!navData) {
        return { id: existing.id, changed: false };
      }
      const updated: PerformanceNavigationTimingSample = {
        ...existing,
        url: url !== "unknown" ? url : existing.url,
        ttfbMs: navData.ttfbMs ?? existing.ttfbMs,
        domInteractiveMs: navData.domInteractiveMs ?? existing.domInteractiveMs,
        domContentLoadedMs: navData.domContentLoadedMs ?? existing.domContentLoadedMs,
        loadEventMs: navData.loadEventMs ?? existing.loadEventMs,
        fcpMs: navData.fcpMs ?? existing.fcpMs,
      };
      const changed =
        updated.ttfbMs !== existing.ttfbMs ||
        updated.domInteractiveMs !== existing.domInteractiveMs ||
        updated.domContentLoadedMs !== existing.domContentLoadedMs ||
        updated.loadEventMs !== existing.loadEventMs ||
        updated.fcpMs !== existing.fcpMs;
      if (changed) {
        this.navigations[existingIndex] = updated;
      }
      return { id: existing.id, changed };
    }

    this.idSequence += 1;
    const id = `nav-${this.idSequence}`;
    const sample: PerformanceNavigationTimingSample = {
      id,
      sessionId: payload.sessionId,
      url,
      timestamp: navData?.timestamp ?? Date.now(),
      ttfbMs: navData?.ttfbMs ?? null,
      domInteractiveMs: navData?.domInteractiveMs ?? null,
      domContentLoadedMs: navData?.domContentLoadedMs ?? null,
      loadEventMs: navData?.loadEventMs ?? null,
      fcpMs: navData?.fcpMs ?? null,
    };
    this.navigations.push(sample);
    if (this.navigations.length > MAX_NAVIGATIONS) {
      this.navigations = this.navigations.slice(
        this.navigations.length - MAX_NAVIGATIONS
      );
    }
    return { id, changed: true };
  }

  private appendCwvCheckpointIfChanged(
    navigationId: string,
    lcpMs: number | null,
    inpMs: number | null,
    cls: number | null
  ): boolean {
    if (lcpMs === null && inpMs === null && cls === null) {
      return false;
    }

    const existingIndex = this.cwvHistory.findIndex(
      (item) => item.navigationId === navigationId
    );
    if (existingIndex >= 0) {
      const existing = this.cwvHistory[existingIndex]!;
      if (
        existing.lcpMs === lcpMs &&
        existing.inpMs === inpMs &&
        existing.cls === cls
      ) {
        return false;
      }
      this.cwvHistory[existingIndex] = {
        ...existing,
        lcpMs,
        inpMs,
        cls,
      };
      return true;
    }

    this.cwvHistory.push({
      timestamp: Date.now(),
      navigationId,
      lcpMs,
      inpMs,
      cls,
    });
    if (this.cwvHistory.length > MAX_CWV_HISTORY) {
      this.cwvHistory = this.cwvHistory.slice(
        this.cwvHistory.length - MAX_CWV_HISTORY
      );
    }
    return true;
  }

  private async installOnInspectedWindow(): Promise<boolean> {
    const result = await evaluateInInspectedWindow<{ installed?: boolean }>(
      createInstallPerformanceListenerScript()
    );
    if (!result.ok) {
      this.handleEvalFailure(result.errorMessage);
      return false;
    }
    return true;
  }

  private handleEvalFailure(errorMessage?: string): void {
    this.stopPolling();
    this.state = "error";
    this.lastErrorMessage =
      errorMessage ?? "Unable to access inspected page window.";
    this.lastUpdatedAt = Date.now();
    this.emitSnapshot();
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimerId = window.setInterval(() => {
      void this.drain();
    }, this.pollIntervalMs);
  }

  private stopPolling(): void {
    if (this.pollTimerId !== null) {
      window.clearInterval(this.pollTimerId);
      this.pollTimerId = null;
    }
  }

  private registerNavigationListener(): void {
    if (
      this.isNavigationListenerRegistered ||
      typeof chrome === "undefined" ||
      !chrome.devtools?.network?.onNavigated
    ) {
      return;
    }
    chrome.devtools.network.onNavigated.addListener(this.handleNavigated);
    this.isNavigationListenerRegistered = true;
  }

  private unregisterNavigationListener(): void {
    if (
      !this.isNavigationListenerRegistered ||
      typeof chrome === "undefined" ||
      !chrome.devtools?.network?.onNavigated
    ) {
      return;
    }
    chrome.devtools.network.onNavigated.removeListener(this.handleNavigated);
    this.isNavigationListenerRegistered = false;
  }

  private emitSnapshot(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.snapshotListeners) {
      listener(snapshot);
    }
  }
}

export function createPerformanceCollector(
  options?: PerformanceCollectorOptions
): PerformanceCollector {
  return new PerformanceCollector(options);
}

export const performanceCollector = new PerformanceCollector();
