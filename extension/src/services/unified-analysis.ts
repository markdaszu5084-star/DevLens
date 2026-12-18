import { deriveUnifiedIssues } from "../dashboard/utils/issue-presentation";
import {
  sanitizeErrorText,
  sanitizeNetworkErrorReason,
  sanitizeNetworkUrl,
} from "../shared/messaging";
import type {
  BackendSyncStatus,
  DebuggingRecommendation,
  ErrorCollectorSnapshot,
  Issue,
  IssueMetadata,
  JavaScriptErrorRecord,
  NetworkCollectorSnapshot,
  NetworkRequest,
  PerformanceCollectorSnapshot,
  UnifiedAnalysisRequest,
  UnifiedAnalysisResponse,
  UnifiedAnalysisState,
} from "../shared/types";
import { apiClient, type DevLensApiClient } from "./api-client";
import { sanitizeEventRecord } from "./js-error-sync";
import { sanitizeNetworkRecord } from "./network-sync";
import { buildPerformanceEventsPayload } from "./performance-sync";
import {
  clampNonNegativeInt,
  clampPositiveInt,
  classifySyncError,
  normalizeSyncPageUrl,
} from "./sync-utils";

const MAX_UNIFIED_ISSUES = 100;
const MAX_UNIFIED_JS_ERRORS = 100;
const MAX_UNIFIED_NETWORK_REQUESTS = 200;
const DEFAULT_UNIFIED_DEBOUNCE_MS = 750;
const DEFAULT_UNAVAILABLE_COOLDOWN_MS = 10_000;

export interface UnifiedAnalysisInput {
  errorSnapshot?: ErrorCollectorSnapshot;
  networkSnapshot?: NetworkCollectorSnapshot;
  performanceSnapshot?: PerformanceCollectorSnapshot;
  explanationMode?: "beginner" | "developer";
  includeAi?: boolean;
  pageUrlOverride?: string;
  capturedAt?: number;
}

export type UnifiedAnalysisListener = (state: UnifiedAnalysisState) => void;

export interface UnifiedAnalysisServiceOptions {
  client?: DevLensApiClient;
  debounceMs?: number;
  unavailableCooldownMs?: number;
  now?: () => number;
}

export function createInitialUnifiedAnalysisState(): UnifiedAnalysisState {
  return {
    syncStatus: {
      state: "idle",
      submittedCount: 0,
      pendingCount: 0,
    },
    response: null,
  };
}

function sanitizeSafeUrlOrFilename(raw: string | undefined, maxLength: number): string {
  if (!raw) {
    return "";
  }
  const cleaned = sanitizeNetworkUrl(raw).split(/[?#]/, 1)[0]?.trim();

  if (!cleaned) {
    return "";
  }

  return cleaned.length <= maxLength ? cleaned : cleaned.slice(0, maxLength);
}

function sanitizeStringList(items: readonly string[] | undefined, maxItems = 15): string[] {
  if (!Array.isArray(items)) {
    return [];
  }
  return items
    .map((item) => sanitizeErrorText(String(item), 300).trim())
    .filter((item) => item.length > 0)
    .slice(0, maxItems);
}

function sanitizeRecommendation(
  rec: DebuggingRecommendation | undefined
): DebuggingRecommendation | undefined {
  if (!rec) {
    return undefined;
  }

  const fingerprint = rec.fingerprint.trim().slice(0, 200) || "unknown-fingerprint";
  const issueId = rec.issueId.trim().slice(0, 120) || "issue-unknown";
  const problemDescription =
    sanitizeErrorText(rec.problemDescription, 1000).trim() || "Diagnostic issue detected.";
  const potentialImpact =
    sanitizeErrorText(rec.potentialImpact, 1000).trim() ||
    "May impact application reliability or user experience.";
  const summary =
    sanitizeErrorText(rec.summary, 500).trim() || problemDescription.slice(0, 500);

  return {
    fingerprint,
    issueId,
    source: rec.source,
    category: rec.category,
    severity: rec.severity,
    problemDescription,
    possibleCauses: sanitizeStringList(rec.possibleCauses, 15),
    potentialImpact,
    debuggingActions: sanitizeStringList(rec.debuggingActions, 15),
    verificationSteps: sanitizeStringList(rec.verificationSteps, 15),
    summary,
    generatedBy: "deterministic-rules",
  };
}

function sanitizeIssueMetadata(
  source: Issue["source"],
  metadata: IssueMetadata | undefined
): IssueMetadata | undefined {
  if (!metadata || metadata.kind !== source) {
    return undefined;
  }

  if (metadata.kind === "javascript") {
    const firstSeenAt = clampNonNegativeInt(metadata.firstSeenAt, 0);
    const lastSeenAt = Math.max(
      firstSeenAt,
      clampNonNegativeInt(metadata.lastSeenAt, firstSeenAt)
    );
    const safeFilename = sanitizeSafeUrlOrFilename(metadata.filename, 300);
    const safeErrorType = metadata.errorType
      ? sanitizeErrorText(metadata.errorType, 120).trim()
      : "";
    const safeStack = metadata.stack
      ? sanitizeErrorText(metadata.stack, 2000).trim()
      : "";

    return {
      kind: "javascript",
      errorSource: metadata.errorSource,
      firstSeenAt,
      lastSeenAt,
      ...(safeErrorType ? { errorType: safeErrorType } : {}),
      ...(safeFilename ? { filename: safeFilename } : {}),
      ...(typeof metadata.lineNumber === "number" &&
      Number.isFinite(metadata.lineNumber) &&
      metadata.lineNumber >= 0
        ? { lineNumber: Math.trunc(metadata.lineNumber) }
        : {}),
      ...(typeof metadata.columnNumber === "number" &&
      Number.isFinite(metadata.columnNumber) &&
      metadata.columnNumber >= 0
        ? { columnNumber: Math.trunc(metadata.columnNumber) }
        : {}),
      ...(safeStack ? { stack: safeStack } : {}),
    };
  }

  const safeUrl = sanitizeSafeUrlOrFilename(metadata.url, 500) || "unknown";
  const safeMethod = metadata.method.trim().toUpperCase().slice(0, 16) || "GET";
  const safeStatusText = metadata.statusText
    ? sanitizeErrorText(metadata.statusText, 120).trim()
    : undefined;
  const safeReason = metadata.errorReason
    ? sanitizeNetworkErrorReason(metadata.errorReason).slice(0, 120).trim()
    : undefined;

  return {
    kind: "network",
    requestId: metadata.requestId.trim().slice(0, 120) || "req-unknown",
    url: safeUrl,
    method: safeMethod,
    resourceType: metadata.resourceType,
    ...(typeof metadata.statusCode === "number" &&
    Number.isFinite(metadata.statusCode)
      ? { statusCode: Math.min(999, Math.max(0, Math.trunc(metadata.statusCode))) }
      : {}),
    ...(safeStatusText ? { statusText: safeStatusText } : {}),
    ...(typeof metadata.duration === "number" &&
    Number.isFinite(metadata.duration) &&
    metadata.duration >= 0
      ? { duration: Math.round(metadata.duration) }
      : {}),
    ...(metadata.failureSubtype ? { failureSubtype: metadata.failureSubtype } : {}),
    ...(safeReason ? { errorReason: safeReason } : {}),
  };
}

/**
 * Normalizes a unified `Issue` so every field satisfies FastAPI's strict
 * Pydantic schema (`backend/app/schemas/issues.py`), including URL sanitization
 * and the `metadata.kind === source` discriminator invariant.
 */
export function sanitizeIssueForBackend(issue: Issue): Issue {
  const timestamp = clampNonNegativeInt(issue.timestamp, 0);
  const firstSeen =
    issue.firstSeen !== undefined
      ? clampNonNegativeInt(issue.firstSeen, timestamp)
      : undefined;
  const lastSeen =
    issue.lastSeen !== undefined
      ? Math.max(firstSeen ?? timestamp, clampNonNegativeInt(issue.lastSeen, timestamp))
      : undefined;
  const fingerprint = issue.fingerprint?.trim().slice(0, 200);
  const recommendation = issue.recommendation
    ? sanitizeErrorText(issue.recommendation, 1000).trim()
    : "";
  const sanitizedMetadata = sanitizeIssueMetadata(issue.source, issue.metadata);
  const sanitizedRecommendation = sanitizeRecommendation(
    issue.debuggingRecommendation
  );

  return {
    id: issue.id.trim().slice(0, 120) || "issue-unknown",
    ...(fingerprint ? { fingerprint } : {}),
    source: issue.source,
    category: issue.category,
    title: sanitizeErrorText(issue.title, 300).trim() || "Diagnostic issue",
    message:
      sanitizeErrorText(issue.message, 1000).trim() ||
      "No diagnostic message provided.",
    severity: issue.severity,
    timestamp,
    ...(firstSeen !== undefined ? { firstSeen } : {}),
    ...(lastSeen !== undefined ? { lastSeen } : {}),
    status: issue.status,
    occurrenceCount: clampPositiveInt(issue.occurrenceCount, 1),
    ...(recommendation ? { recommendation } : {}),
    ...(sanitizedRecommendation
      ? { debuggingRecommendation: sanitizedRecommendation }
      : {}),
    ...(sanitizedMetadata ? { metadata: sanitizedMetadata } : {}),
  };
}

/**
 * Resolves a Stage 6.7-compliant sanitized page URL (`no ?`, `#`, or credentials)
 * across all three telemetry collectors before calling `POST /api/v1/analyze`.
 */
export function resolveUnifiedPageUrl(input: UnifiedAnalysisInput): string {
  const navs = input.performanceSnapshot?.navigations ?? [];
  const latestNavUrl = navs.length > 0 ? navs[navs.length - 1]?.url : undefined;
  const candidates: Array<string | undefined> = [
    input.pageUrlOverride,
    input.performanceSnapshot?.pageUrl,
    latestNavUrl,
    ...(input.errorSnapshot?.errors ?? []).map((item) => item.filename),
    ...(input.networkSnapshot?.requests ?? []).map((item) => item.url),
  ];

  for (const candidate of candidates) {
    const cleaned = sanitizeSafeUrlOrFilename(candidate, 500);
    if (cleaned && cleaned !== "unknown") {
      return cleaned;
    }
  }

  return "unknown";
}

function deduplicateJsErrors(
  errors: readonly JavaScriptErrorRecord[]
): JavaScriptErrorRecord[] {
  const byKey = new Map<string, JavaScriptErrorRecord>();
  for (const raw of errors) {
    const sanitized = sanitizeEventRecord(raw);
    const key = sanitized.fingerprint || sanitized.id;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, sanitized);
    } else {
      byKey.set(key, {
        ...existing,
        occurrenceCount: Math.max(existing.occurrenceCount, sanitized.occurrenceCount),
        lastSeenAt: Math.max(existing.lastSeenAt, sanitized.lastSeenAt),
        timestamp: Math.min(existing.timestamp, sanitized.timestamp),
      });
    }
  }
  return Array.from(byKey.values()).slice(0, MAX_UNIFIED_JS_ERRORS);
}

function deduplicateNetworkRequests(
  requests: readonly NetworkRequest[]
): NetworkRequest[] {
  const byId = new Map<string, NetworkRequest>();
  for (const raw of requests) {
    const sanitized = sanitizeNetworkRecord(raw);
    if (!byId.has(sanitized.id)) {
      byId.set(sanitized.id, sanitized);
    }
  }
  return Array.from(byId.values()).slice(0, MAX_UNIFIED_NETWORK_REQUESTS);
}

/**
 * Constructs a valid `UnifiedAnalysisRequest` matching FastAPI's Pydantic
 * schema (`backend/app/schemas/analysis.py`). Returns `null` when none of the
 * three collectors have produced any signal yet.
 */
export function buildUnifiedAnalysisPayload(
  input: UnifiedAnalysisInput
): UnifiedAnalysisRequest | null {
  const capturedAt = clampNonNegativeInt(input.capturedAt, Date.now());
  const explanationMode = input.explanationMode ?? "developer";
  const pageUrl = resolveUnifiedPageUrl(input);

  const javascriptErrors = deduplicateJsErrors(input.errorSnapshot?.errors ?? []);
  const networkRequests = deduplicateNetworkRequests(
    input.networkSnapshot?.requests ?? []
  );
  const sanitizedErrorSnapshot: ErrorCollectorSnapshot = {
    state: input.errorSnapshot?.state ?? "idle",
    errors: javascriptErrors,
  };
  const sanitizedNetworkSnapshot: NetworkCollectorSnapshot = {
    state: input.networkSnapshot?.state ?? "idle",
    requests: networkRequests,
  };
  const issues = deriveUnifiedIssues(
    sanitizedErrorSnapshot,
    sanitizedNetworkSnapshot
  )
    .slice(0, MAX_UNIFIED_ISSUES)
    .map(sanitizeIssueForBackend);

  const performance = input.performanceSnapshot
    ? buildPerformanceEventsPayload(
        input.performanceSnapshot,
        pageUrl,
        capturedAt,
        explanationMode
      )
    : null;

  const hasAnySignal =
    issues.length > 0 ||
    javascriptErrors.length > 0 ||
    networkRequests.length > 0 ||
    performance !== null;

  if (!hasAnySignal) {
    return null;
  }

  return {
    contractVersion: "1.0.0",
    capturedAt,
    pageUrl,
    explanationMode,
    includeAi: input.includeAi === true,
    issues,
    javascriptErrors,
    networkRequests,
    performance,
  };
}

function computeUnifiedPayloadDigest(payload: UnifiedAnalysisRequest): string {
  return JSON.stringify({
    contractVersion: payload.contractVersion,
    pageUrl: payload.pageUrl,
    explanationMode: payload.explanationMode,
    includeAi: payload.includeAi === true,
    issues: payload.issues,
    javascriptErrors: payload.javascriptErrors,
    networkRequests: payload.networkRequests,
    performance: payload.performance
      ? {
          pageContext: payload.performance.pageContext,
          measurements: payload.performance.measurements,
          deterministicFindings: payload.performance.deterministicFindings,
        }
      : null,
  });
}

/**
 * Coordinates debounced, deduplicated synchronization of combined JS, Network,
 * and Performance diagnostics to FastAPI `POST /api/v1/analyze` without ever
 * blocking local DevLens inspection.
 */
export class UnifiedAnalysisService {
  private readonly client: DevLensApiClient;
  private readonly debounceMs: number;
  private readonly unavailableCooldownMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<UnifiedAnalysisListener>();

  private state: UnifiedAnalysisState = createInitialUnifiedAnalysisState();
  private latestInput: UnifiedAnalysisInput | null = null;
  private pageUrlOverride: string | undefined;
  private lastSyncedDigest: string | null = null;
  private lastFailedDigest: string | null = null;
  private lastQueuedDigest: string | null = null;
  private inFlightDigest: string | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private isFlushing = false;
  private activeFlushPromise: Promise<UnifiedAnalysisResponse | null> | null =
    null;
  private isDisposed = false;
  private resetGeneration = 0;
  private telemetryGeneration = 0;
  private nextAllowedSyncAt = 0;

  constructor(options: UnifiedAnalysisServiceOptions = {}) {
    this.client = options.client ?? apiClient;
    this.debounceMs = options.debounceMs ?? DEFAULT_UNIFIED_DEBOUNCE_MS;
    this.unavailableCooldownMs =
      options.unavailableCooldownMs ?? DEFAULT_UNAVAILABLE_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  getState(): UnifiedAnalysisState {
    return this.state;
  }

  getStatus(): BackendSyncStatus {
    return this.state.syncStatus;
  }

  setPageUrl(url: string): void {
    const cleaned = normalizeSyncPageUrl(url);
    if (cleaned) {
      this.pageUrlOverride = cleaned;
    }
  }

  subscribe(listener: UnifiedAnalysisListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private updateState(partial: {
    syncStatus?: Partial<BackendSyncStatus>;
    response?: UnifiedAnalysisResponse | null;
  }): void {
    this.state = {
      syncStatus: partial.syncStatus
        ? { ...this.state.syncStatus, ...partial.syncStatus }
        : this.state.syncStatus,
      response:
        partial.response !== undefined ? partial.response : this.state.response,
    };

    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private clearTimer(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /**
   * Queues unified telemetry for coalesced backend analysis when telemetry or
   * explanation mode changes.
   */
  queueTelemetry(input: UnifiedAnalysisInput): void {
    if (this.isDisposed) {
      return;
    }
    const mergedInput: UnifiedAnalysisInput = {
      ...input,
      pageUrlOverride: input.pageUrlOverride ?? this.pageUrlOverride,
    };
    this.latestInput = mergedInput;
    const preview = buildUnifiedAnalysisPayload({
      ...mergedInput,
      capturedAt: this.now(),
    });

    if (!preview) {
      this.clearTimer();
      if (this.lastQueuedDigest !== null || this.inFlightDigest !== null) {
        this.telemetryGeneration += 1;
      }
      this.lastQueuedDigest = null;
      this.lastSyncedDigest = null;
      this.lastFailedDigest = null;
      this.updateState({
        syncStatus: {
          state: "idle",
          pendingCount: 0,
          errorMessage: undefined,
        },
        response: null,
      });
      return;
    }

    const digest = computeUnifiedPayloadDigest(preview);
    if (digest !== this.lastQueuedDigest) {
      this.telemetryGeneration += 1;
      this.lastQueuedDigest = digest;
    }
    if (digest === this.lastSyncedDigest || digest === this.inFlightDigest) {
      return;
    }

    if (digest !== this.lastFailedDigest) {
      this.lastFailedDigest = null;
    }

    const pendingCount =
      preview.issues.length +
      preview.javascriptErrors.length +
      preview.networkRequests.length +
      (preview.performance ? 1 : 0);

    this.updateState({
      syncStatus: {
        pendingCount,
        errorMessage:
          this.state.syncStatus.state === "unavailable"
            ? this.state.syncStatus.errorMessage
            : undefined,
      },
    });

    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.isDisposed || this.debounceTimer !== null) {
      return;
    }

    const waitMs = Math.max(
      this.debounceMs,
      Math.max(0, this.nextAllowedSyncAt - this.now())
    );

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flush({ bypassCooldown: false, forceRetryFailed: false });
    }, waitMs);
  }

  /**
   * Immediately sends the latest valid unified snapshot to `POST /api/v1/analyze`
   * (e.g. when the user clicks "Analyze Now" or refreshes the dashboard).
   */
  async flushNow(
    overrideInput?: UnifiedAnalysisInput
  ): Promise<UnifiedAnalysisResponse | null> {
    let overrideDigest: string | null = null;
    if (overrideInput) {
      this.latestInput = {
        ...overrideInput,
        pageUrlOverride: overrideInput.pageUrlOverride ?? this.pageUrlOverride,
      };
      const preview = buildUnifiedAnalysisPayload({
        ...this.latestInput,
        capturedAt: this.latestInput.capturedAt ?? this.now(),
      });
      overrideDigest = preview ? computeUnifiedPayloadDigest(preview) : null;
      if (overrideDigest !== this.lastQueuedDigest) {
        this.telemetryGeneration += 1;
        this.lastQueuedDigest = overrideDigest;
      }
    }
    this.clearTimer();
    if (this.activeFlushPromise) {
      if (
        !overrideInput ||
        (overrideDigest !== null && overrideDigest === this.inFlightDigest)
      ) {
        return this.activeFlushPromise;
      }
      await this.activeFlushPromise.catch(() => null);
    }
    return this.flush({ bypassCooldown: true, forceRetryFailed: true });
  }

  private flush(options: {
    bypassCooldown: boolean;
    forceRetryFailed: boolean;
  }): Promise<UnifiedAnalysisResponse | null> {
    if (this.isFlushing || !this.latestInput) {
      return this.activeFlushPromise ?? Promise.resolve(null);
    }

    const promise = this.executeFlush(options).finally(() => {
      if (this.activeFlushPromise === promise) {
        this.activeFlushPromise = null;
      }
    });
    this.activeFlushPromise = promise;
    return promise;
  }

  private async executeFlush(options: {
    bypassCooldown: boolean;
    forceRetryFailed: boolean;
  }): Promise<UnifiedAnalysisResponse | null> {
    if (this.isFlushing || !this.latestInput) {
      return null;
    }

    const payload = buildUnifiedAnalysisPayload({
      ...this.latestInput,
      capturedAt: this.latestInput.capturedAt ?? this.now(),
    });

    if (!payload) {
      this.updateState({
        syncStatus: {
          state: "idle",
          pendingCount: 0,
        },
      });
      return null;
    }

    const digest = computeUnifiedPayloadDigest(payload);
    if (digest === this.lastSyncedDigest && !options.forceRetryFailed) {
      this.updateState({
        syncStatus: {
          pendingCount: 0,
        },
      });
      return this.state.response;
    }

    if (digest === this.lastFailedDigest && !options.forceRetryFailed) {
      return null;
    }

    const nowMs = this.now();
    if (!options.bypassCooldown && nowMs < this.nextAllowedSyncAt) {
      this.scheduleFlush();
      return null;
    }

    this.isFlushing = true;
    this.inFlightDigest = digest;
    const generationAtStart = this.resetGeneration;
    const telemetryGenAtStart = this.telemetryGeneration;
    const itemCount =
      payload.issues.length +
      payload.javascriptErrors.length +
      payload.networkRequests.length +
      (payload.performance ? 1 : 0);

    this.updateState({
      syncStatus: {
        state: "syncing",
        pendingCount: itemCount,
        errorMessage: undefined,
      },
    });

    try {
      const response = await this.client.sendUnifiedAnalysis(payload);
      if (
        generationAtStart !== this.resetGeneration ||
        telemetryGenAtStart !== this.telemetryGeneration ||
        this.isDisposed
      ) {
        return null;
      }

      this.lastSyncedDigest = digest;
      this.lastFailedDigest = null;
      this.nextAllowedSyncAt = 0;

      // Recompute latest pending state if new telemetry arrived during inflight POST.
      let stillPending = 0;
      if (this.latestInput) {
        const nextPreview = buildUnifiedAnalysisPayload({
          ...this.latestInput,
          capturedAt: this.now(),
        });
        if (
          nextPreview &&
          computeUnifiedPayloadDigest(nextPreview) !== this.lastSyncedDigest
        ) {
          stillPending =
            nextPreview.issues.length +
            nextPreview.javascriptErrors.length +
            nextPreview.networkRequests.length +
            (nextPreview.performance ? 1 : 0);
        }
      }

      this.updateState({
        syncStatus: {
          state: "synced",
          submittedCount: this.state.syncStatus.submittedCount + 1,
          pendingCount: stillPending,
          lastRequestId: response.requestId,
          lastSyncedAt: response.generatedAt,
          errorMessage: undefined,
        },
        response,
      });

      return response;
    } catch (error) {
      if (
        generationAtStart !== this.resetGeneration ||
        telemetryGenAtStart !== this.telemetryGeneration ||
        this.isDisposed
      ) {
        return null;
      }

      const classified = classifySyncError(
        error,
        "Failed to run unified backend analysis.",
        "Unified backend analysis timed out; showing local diagnostics.",
        "Backend unavailable; showing local diagnostics."
      );

      if (classified.isUnavailable) {
        this.nextAllowedSyncAt = this.now() + this.unavailableCooldownMs;
        this.updateState({
          syncStatus: {
            state: "unavailable",
            pendingCount: itemCount,
            errorMessage: classified.errorMessage,
          },
        });
      } else {
        this.lastFailedDigest = digest;
        this.updateState({
          syncStatus: {
            state: "error",
            pendingCount: itemCount,
            errorMessage: classified.errorMessage,
          },
        });
      }
      return null;
    } finally {
      this.isFlushing = false;
      this.inFlightDigest = null;
      if (
        !this.isDisposed &&
        generationAtStart === this.resetGeneration &&
        this.latestInput &&
        this.debounceTimer === null &&
        this.state.syncStatus.state !== "error"
      ) {
        const trailing = buildUnifiedAnalysisPayload({
          ...this.latestInput,
          capturedAt: this.now(),
        });
        if (
          trailing &&
          computeUnifiedPayloadDigest(trailing) !== this.lastSyncedDigest &&
          computeUnifiedPayloadDigest(trailing) !== this.lastFailedDigest
        ) {
          this.scheduleFlush();
        }
      }
    }
  }

  reset(): void {
    this.resetGeneration += 1;
    this.telemetryGeneration += 1;
    this.clearTimer();
    this.activeFlushPromise = null;
    this.latestInput = null;
    this.lastSyncedDigest = null;
    this.lastFailedDigest = null;
    this.lastQueuedDigest = null;
    this.inFlightDigest = null;
    this.nextAllowedSyncAt = 0;
    this.state = createInitialUnifiedAnalysisState();
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  dispose(): void {
    this.isDisposed = true;
    this.resetGeneration += 1;
    this.telemetryGeneration += 1;
    this.inFlightDigest = null;
    this.clearTimer();
    this.listeners.clear();
  }
}

export function createUnifiedAnalysisService(
  options?: UnifiedAnalysisServiceOptions
): UnifiedAnalysisService {
  return new UnifiedAnalysisService(options);
}
