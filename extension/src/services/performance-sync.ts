import {
  rateClsScore,
  rateInpMs,
  rateLcpMs,
  rateLongTasks,
  type PerformanceFinding,
} from "../analysis/performance-analysis-engine";
import { analyzePerformanceSnapshot } from "../analysis/performance-analyzer";
import { sanitizeNetworkUrl } from "../shared/messaging";
import type {
  BackendSyncStatus,
  PerformanceAnalysisRequest,
  PerformanceCollectorSnapshot,
  PerformanceLongTaskRecord,
  PerformanceMetricObservation,
  PerformanceMetricRating,
  PerformanceNavigationTimingSample,
  PerformanceResourceRecord,
} from "../shared/types";
import { apiClient, type DevLensApiClient } from "./api-client";
import { classifySyncError, normalizeSyncPageUrl } from "./sync-utils";

const MAX_NAVIGATIONS = 25;
const MAX_SLOWEST_RESOURCES = 20;
const MAX_LONG_TASKS = 50;
const MAX_FINDINGS = 30;
const MAX_CATEGORIES = 10;
const DEFAULT_PERF_DEBOUNCE_MS = 600;
const DEFAULT_UNAVAILABLE_COOLDOWN_MS = 10_000;

export type PerformanceSyncListener = (status: BackendSyncStatus) => void;

export interface PerformanceEventSyncOptions {
  client?: DevLensApiClient;
  debounceMs?: number;
  unavailableCooldownMs?: number;
  now?: () => number;
}

function sanitizeObservation(
  obs: PerformanceMetricObservation,
  rateFn: (value: number | null) => PerformanceMetricRating
): PerformanceMetricObservation {
  const numericValue =
    typeof obs.value === "number" && Number.isFinite(obs.value) && obs.value >= 0
      ? obs.value
      : null;

  return {
    value: numericValue,
    // Backend contract enforces (value === null) === (rating === "unavailable")
    rating: numericValue === null ? "unavailable" : rateFn(numericValue),
    supported: Boolean(obs.supported),
    isFinalized: Boolean(obs.isFinalized),
    sampleCount:
      typeof obs.sampleCount === "number" &&
      Number.isFinite(obs.sampleCount) &&
      obs.sampleCount >= 0
        ? Math.trunc(obs.sampleCount)
        : 0,
    ...(typeof obs.timestamp === "number" &&
    Number.isFinite(obs.timestamp) &&
    obs.timestamp >= 0
      ? { timestamp: Math.round(obs.timestamp) }
      : {}),
  };
}

function sanitizeNavigation(
  nav: PerformanceNavigationTimingSample
): PerformanceNavigationTimingSample {
  return {
    id: nav.id.trim().slice(0, 120) || "nav-unknown",
    sessionId: nav.sessionId.trim().slice(0, 120) || "session-unknown",
    url: sanitizeNetworkUrl(nav.url).slice(0, 500) || "unknown",
    timestamp:
      typeof nav.timestamp === "number" &&
      Number.isFinite(nav.timestamp) &&
      nav.timestamp >= 0
        ? Math.round(nav.timestamp)
        : 0,
    ttfbMs:
      typeof nav.ttfbMs === "number" &&
      Number.isFinite(nav.ttfbMs) &&
      nav.ttfbMs >= 0
        ? Math.round(nav.ttfbMs)
        : null,
    domInteractiveMs:
      typeof nav.domInteractiveMs === "number" &&
      Number.isFinite(nav.domInteractiveMs) &&
      nav.domInteractiveMs >= 0
        ? Math.round(nav.domInteractiveMs)
        : null,
    domContentLoadedMs:
      typeof nav.domContentLoadedMs === "number" &&
      Number.isFinite(nav.domContentLoadedMs) &&
      nav.domContentLoadedMs >= 0
        ? Math.round(nav.domContentLoadedMs)
        : null,
    loadEventMs:
      typeof nav.loadEventMs === "number" &&
      Number.isFinite(nav.loadEventMs) &&
      nav.loadEventMs >= 0
        ? Math.round(nav.loadEventMs)
        : null,
    fcpMs:
      typeof nav.fcpMs === "number" &&
      Number.isFinite(nav.fcpMs) &&
      nav.fcpMs >= 0
        ? Math.round(nav.fcpMs)
        : null,
  };
}

function sanitizeResource(
  res: PerformanceResourceRecord
): PerformanceResourceRecord {
  return {
    id: res.id.trim().slice(0, 120) || "res-unknown",
    navigationId: res.navigationId.trim().slice(0, 120) || "nav-unknown",
    url: sanitizeNetworkUrl(res.url).slice(0, 500) || "unknown",
    category: res.category,
    rawInitiatorType:
      res.rawInitiatorType.trim().toLowerCase().slice(0, 64) || "other",
    startTimeMs: Math.max(0, Math.round(res.startTimeMs || 0)),
    durationMs: Math.max(0, Math.round(res.durationMs || 0)),
    transferSize: Math.max(0, Math.round(res.transferSize || 0)),
    hasDetailedTiming: Boolean(res.hasDetailedTiming),
    timestamp: Math.max(0, Math.round(res.timestamp || 0)),
  };
}

function sanitizeLongTasks(
  tasks: readonly PerformanceLongTaskRecord[]
): PerformanceLongTaskRecord[] {
  const valid: PerformanceLongTaskRecord[] = [];
  for (const task of tasks) {
    const durationMs = Math.round(task.durationMs);
    if (!Number.isFinite(durationMs) || durationMs <= 50) {
      continue;
    }
    const maxBlocking = durationMs - 50;
    const blockingTimeMs = Math.min(
      maxBlocking,
      Math.max(1, Math.round(task.blockingTimeMs || maxBlocking))
    );
    valid.push({
      id: task.id.trim().slice(0, 120) || "lt-unknown",
      navigationId: task.navigationId.trim().slice(0, 120) || "nav-unknown",
      startTimeMs: Math.max(0, Math.round(task.startTimeMs || 0)),
      durationMs,
      blockingTimeMs,
      ...(task.containerType
        ? { containerType: task.containerType.trim().slice(0, 40) }
        : {}),
      timestamp: Math.max(0, Math.round(task.timestamp || 0)),
    });
  }
  return valid.slice(-MAX_LONG_TASKS);
}

function sanitizeFinding(finding: PerformanceFinding): PerformanceFinding {
  return {
    id: finding.id.trim().slice(0, 250) || "finding-unknown",
    category: finding.category,
    severity: finding.severity,
    priorityGroup: finding.priorityGroup,
    metricOrResource: finding.metricOrResource.trim().slice(0, 500) || "metric",
    observedValue: finding.observedValue.trim().slice(0, 120) || "observed",
    title: finding.title.trim().slice(0, 300) || "Performance finding",
    simpleExplanation:
      finding.simpleExplanation.trim().slice(0, 1000) || "Observed metric.",
    whyItMatters: finding.whyItMatters.trim().slice(0, 1000) || "Affects UX.",
    possibleCauses: finding.possibleCauses.slice(0, 15),
    suggestedNextSteps: finding.suggestedNextSteps.slice(0, 15),
    verificationSteps: finding.verificationSteps.slice(0, 15),
    supportingEvidence: finding.supportingEvidence.slice(0, 20),
    confidence: finding.confidence,
  };
}

/**
 * Resolves a Stage 6.7-compliant sanitized page URL (`no ?`, `#`, or credentials).
 */
export function resolveSanitizedPerformancePageUrl(
  snapshot: PerformanceCollectorSnapshot,
  pageUrlOverride?: string
): string {
  const candidates = [
    pageUrlOverride,
    snapshot.pageUrl,
    snapshot.navigations[snapshot.navigations.length - 1]?.url,
  ];
  for (const raw of candidates) {
    if (raw) {
      const cleaned = sanitizeNetworkUrl(raw);
      if (cleaned && cleaned !== "unknown") {
        return cleaned.slice(0, 500);
      }
    }
  }
  return "unknown";
}

/**
 * Builds a `PerformanceAnalysisRequest` strictly matching FastAPI's Pydantic
 * schema (`backend/app/schemas/performance.py`). Returns `null` when the
 * collector has not yet observed any meaningful telemetry.
 */
export function buildPerformanceEventsPayload(
  snapshot: PerformanceCollectorSnapshot,
  pageUrlOverride?: string,
  capturedAt: number = Date.now(),
  explanationMode: "beginner" | "developer" = "developer"
): PerformanceAnalysisRequest | null {
  const report = analyzePerformanceSnapshot(snapshot, "session");
  if (!report.hasAnyData) {
    return null;
  }

  const navigations = snapshot.navigations
    .slice(-MAX_NAVIGATIONS)
    .map(sanitizeNavigation);
  const latestNavId =
    navigations[navigations.length - 1]?.id ??
    report.navigationTrend.latest?.id ??
    null;

  const longTasks = sanitizeLongTasks(report.longTasks);
  const totalBlockingTimeMs = longTasks.reduce(
    (sum, t) => sum + t.blockingTimeMs,
    0
  );
  const maxDurationMs =
    longTasks.length > 0
      ? longTasks.reduce(
          (max, t) => (t.durationMs > max ? t.durationMs : max),
          0
        )
      : null;

  const totalResourcesObserved = Math.max(
    0,
    Math.trunc(report.kpis.totalResourcesObserved)
  );
  const detailedTimingResourceCount = Math.min(
    totalResourcesObserved,
    Math.max(0, Math.trunc(report.kpis.detailedTimingResourceCount))
  );

  const byCategory = report.resourceDistribution
    .slice(0, MAX_CATEGORIES)
    .map((entry) => ({
      ...entry,
      count: Math.max(0, Math.trunc(entry.count)),
      percentage: Math.min(100, Math.max(0, Math.trunc(entry.percentage))),
      avgDurationMs: entry.avgDurationMs,
      maxDurationMs:
        entry.avgDurationMs !== null &&
        entry.maxDurationMs !== null &&
        entry.maxDurationMs < entry.avgDurationMs
          ? entry.avgDurationMs
          : entry.maxDurationMs,
      totalTransferBytes: Math.max(0, Math.trunc(entry.totalTransferBytes)),
    }));

  return {
    contractVersion: "1.0.0",
    capturedAt:
      Number.isFinite(capturedAt) && capturedAt >= 0
        ? Math.round(capturedAt)
        : Date.now(),
    pageContext: {
      pageUrl: resolveSanitizedPerformancePageUrl(snapshot, pageUrlOverride),
      navigationId: latestNavId,
      timeRange: "session",
      measurementScope: "single-browser-lab-session",
      explanationMode,
      supportedApis: { ...snapshot.supported },
    },
    measurements: {
      overallAssessment: report.overallAssessment,
      coreWebVitals: {
        lcp: sanitizeObservation(report.kpis.lcp, rateLcpMs),
        inp: sanitizeObservation(report.kpis.inp, rateInpMs),
        cls: sanitizeObservation(report.kpis.cls, rateClsScore),
      },
      longTaskSummary: {
        count: longTasks.length,
        totalBlockingTimeMs,
        maxDurationMs,
        isRepeated: longTasks.length >= 3,
        rating: rateLongTasks(
          longTasks.length,
          totalBlockingTimeMs,
          maxDurationMs,
          Boolean(snapshot.supported.longtask)
        ),
      },
      navigations,
      slowestResources: report.slowestResources
        .slice(0, MAX_SLOWEST_RESOURCES)
        .map(sanitizeResource),
      longTasks,
      resourceSummary: {
        totalResourcesObserved,
        avgResourceDurationMs: report.kpis.avgResourceDurationMs,
        detailedTimingResourceCount,
        byCategory,
      },
    },
    deterministicFindings: report.findings
      .slice(0, MAX_FINDINGS)
      .map(sanitizeFinding),
  };
}

function buildPayloadDigest(payload: PerformanceAnalysisRequest): string {
  return JSON.stringify({
    pageContext: payload.pageContext,
    measurements: payload.measurements,
    deterministicFindings: payload.deterministicFindings,
  });
}

/**
 * Coordinates debounced, digest-deduplicated submission of sanitized Performance
 * Monitor telemetry to `POST /api/v1/events/performance` without altering local
 * metrics, charts, or UI responsiveness.
 */
export class PerformanceEventSyncService {
  private readonly client: DevLensApiClient;
  private readonly debounceMs: number;
  private readonly unavailableCooldownMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<PerformanceSyncListener>();

  private status: BackendSyncStatus = {
    state: "idle",
    submittedCount: 0,
    pendingCount: 0,
  };
  private pageUrlOverride: string | undefined;
  private latestSnapshot: PerformanceCollectorSnapshot | null = null;
  private latestDigest: string | null = null;
  private confirmedDigest: string | null = null;
  private debounceTimerId: ReturnType<typeof setTimeout> | null = null;
  private isFlushing = false;
  private cooldownUntilMs = 0;
  private resetGeneration = 0;

  constructor(options: PerformanceEventSyncOptions = {}) {
    this.client = options.client ?? apiClient;
    this.debounceMs = options.debounceMs ?? DEFAULT_PERF_DEBOUNCE_MS;
    this.unavailableCooldownMs =
      options.unavailableCooldownMs ?? DEFAULT_UNAVAILABLE_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getStatus(): BackendSyncStatus {
    return { ...this.status };
  }

  subscribe(listener: PerformanceSyncListener): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.listeners.delete(listener);
    };
  }

  setPageUrl(pageUrl?: string): void {
    this.pageUrlOverride = normalizeSyncPageUrl(pageUrl);
  }

  /**
   * Checks whether `snapshot` introduces new performance telemetry relative to
   * the last confirmed backend sync, and schedules a coalesced submission.
   */
  enqueueSnapshot(
    snapshot: PerformanceCollectorSnapshot,
    pageUrlOverride?: string
  ): void {
    if (pageUrlOverride) {
      this.setPageUrl(pageUrlOverride);
    }

    const preview = buildPerformanceEventsPayload(
      snapshot,
      this.pageUrlOverride,
      this.now()
    );
    if (!preview) {
      return;
    }

    const nextDigest = buildPayloadDigest(preview);
    if (nextDigest === this.confirmedDigest) {
      return;
    }

    this.latestSnapshot = snapshot;
    this.latestDigest = nextDigest;

    this.status = {
      ...this.status,
      pendingCount: 1,
    };
    this.emitStatus();

    if (this.now() < this.cooldownUntilMs) {
      return;
    }

    this.scheduleFlush();
  }

  /**
   * Immediately flushes any pending performance telemetry to FastAPI.
   * Safe against concurrent calls and never rejects externally.
   */
  async flushNow(): Promise<void> {
    this.clearDebounceTimer();
    this.cooldownUntilMs = 0;
    await this.flushInternal();
  }

  reset(): void {
    this.resetGeneration += 1;
    this.clearDebounceTimer();
    this.latestSnapshot = null;
    this.latestDigest = null;
    this.confirmedDigest = null;
    this.cooldownUntilMs = 0;
    this.status = {
      state: "idle",
      submittedCount: 0,
      pendingCount: 0,
    };
    this.emitStatus();
  }

  dispose(): void {
    this.resetGeneration += 1;
    this.clearDebounceTimer();
    this.listeners.clear();
  }

  private scheduleFlush(): void {
    if (this.debounceTimerId !== null || this.isFlushing) {
      return;
    }
    this.debounceTimerId = setTimeout(() => {
      this.debounceTimerId = null;
      void this.flushInternal().catch(() => undefined);
    }, this.debounceMs);
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimerId !== null) {
      clearTimeout(this.debounceTimerId);
      this.debounceTimerId = null;
    }
  }

  private async flushInternal(): Promise<void> {
    if (
      this.isFlushing ||
      !this.latestSnapshot ||
      !this.latestDigest ||
      this.latestDigest === this.confirmedDigest
    ) {
      return;
    }

    const snapshotToSend = this.latestSnapshot;
    const digestToSend = this.latestDigest;
    const payload = buildPerformanceEventsPayload(
      snapshotToSend,
      this.pageUrlOverride,
      this.now()
    );
    if (!payload) {
      this.latestDigest = null;
      this.latestSnapshot = null;
      return;
    }

    this.isFlushing = true;
    const generationAtStart = this.resetGeneration;

    this.status = {
      ...this.status,
      state: "syncing",
      pendingCount: 1,
      errorMessage: undefined,
    };
    this.emitStatus();

    try {
      const response = await this.client.sendPerformanceEvents(payload);

      if (generationAtStart !== this.resetGeneration) {
        return;
      }

      this.confirmedDigest = digestToSend;
      const hasNewerPending =
        this.latestDigest !== null && this.latestDigest !== digestToSend;
      if (!hasNewerPending) {
        this.latestSnapshot = null;
      }

      this.cooldownUntilMs = 0;
      this.status = {
        state: "synced",
        submittedCount: this.status.submittedCount + 1,
        pendingCount: hasNewerPending ? 1 : 0,
        lastRequestId: response.requestId,
        lastSyncedAt: response.receivedAt,
      };
      this.emitStatus();
    } catch (error) {
      if (generationAtStart !== this.resetGeneration) {
        return;
      }

      const classified = classifySyncError(
        error,
        "Failed to sync performance telemetry with DevLens backend."
      );

      this.cooldownUntilMs = this.now() + this.unavailableCooldownMs;
      this.status = {
        ...this.status,
        state: classified.state,
        pendingCount: 1,
        errorMessage: classified.errorMessage,
      };
      this.emitStatus();
    } finally {
      this.isFlushing = false;
      if (
        generationAtStart === this.resetGeneration &&
        this.latestDigest !== null &&
        this.latestDigest !== this.confirmedDigest &&
        this.now() >= this.cooldownUntilMs
      ) {
        this.scheduleFlush();
      }
    }
  }

  private emitStatus(): void {
    const snapshot = this.getStatus();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

export function createPerformanceEventSyncService(
  options?: PerformanceEventSyncOptions
): PerformanceEventSyncService {
  return new PerformanceEventSyncService(options);
}
