import { sanitizeErrorText, sanitizeFilename, sanitizeNetworkUrl } from "../shared/messaging";
import type {
  BackendSyncStatus,
  ErrorCollectorSnapshot,
  JavaScriptErrorRecord,
  JavaScriptEventsRequest,
} from "../shared/types";
import { apiClient, type DevLensApiClient } from "./api-client";
import { classifySyncError, normalizeSyncPageUrl } from "./sync-utils";

const MAX_JS_EVENTS_BATCH = 100;
const DEFAULT_SYNC_DEBOUNCE_MS = 250;
const DEFAULT_UNAVAILABLE_COOLDOWN_MS = 10_000;

export type BackendSyncListener = (status: BackendSyncStatus) => void;

export interface JavaScriptErrorSyncOptions {
  client?: DevLensApiClient;
  debounceMs?: number;
  unavailableCooldownMs?: number;
  now?: () => number;
}

interface ConfirmedRecordVersion {
  occurrenceCount: number;
  lastSeenAt: number;
}

export function sanitizeEventRecord(record: JavaScriptErrorRecord): JavaScriptErrorRecord {
  const safeTimestamp =
    typeof record.timestamp === "number" &&
    Number.isFinite(record.timestamp) &&
    record.timestamp >= 0
      ? Math.round(record.timestamp)
      : Date.now();
  const rawLastSeen =
    typeof record.lastSeenAt === "number" &&
    Number.isFinite(record.lastSeenAt) &&
    record.lastSeenAt >= 0
      ? Math.round(record.lastSeenAt)
      : safeTimestamp;
  const safeLastSeenAt = Math.max(safeTimestamp, rawLastSeen);
  const safeFilename = record.filename
    ? sanitizeFilename(sanitizeNetworkUrl(record.filename) || record.filename)
    : undefined;
  const safeStack = record.stack
    ? sanitizeErrorText(record.stack, 2000) || undefined
    : undefined;
  const safeMessage =
    sanitizeErrorText(record.message, 1000) || "Unknown error";

  return {
    id: record.id.trim().slice(0, 120) || "err-unknown",
    fingerprint: record.fingerprint.trim().slice(0, 200) || "unknown",
    message: safeMessage,
    ...(record.errorType
      ? { errorType: sanitizeErrorText(record.errorType, 120) || undefined }
      : {}),
    source: record.source,
    ...(safeFilename ? { filename: safeFilename.slice(0, 300) } : {}),
    ...(typeof record.lineNumber === "number" &&
    Number.isFinite(record.lineNumber) &&
    record.lineNumber >= 0
      ? { lineNumber: Math.trunc(record.lineNumber) }
      : {}),
    ...(typeof record.columnNumber === "number" &&
    Number.isFinite(record.columnNumber) &&
    record.columnNumber >= 0
      ? { columnNumber: Math.trunc(record.columnNumber) }
      : {}),
    ...(safeStack ? { stack: safeStack } : {}),
    timestamp: safeTimestamp,
    lastSeenAt: safeLastSeenAt,
    occurrenceCount:
      typeof record.occurrenceCount === "number" &&
      Number.isFinite(record.occurrenceCount) &&
      record.occurrenceCount >= 1
        ? Math.trunc(record.occurrenceCount)
        : 1,
    severity: record.severity,
    status: record.status,
  };
}

/**
 * Resolves a Stage 6.7-compliant sanitized page URL (`no ?`, `#`, or credentials)
 * without requiring extra extension permissions.
 */
export function resolveSanitizedPageUrl(
  events: readonly JavaScriptErrorRecord[],
  pageUrlOverride?: string
): string {
  if (pageUrlOverride) {
    const cleaned = sanitizeNetworkUrl(pageUrlOverride);
    if (cleaned) {
      return cleaned.slice(0, 500);
    }
  }
  for (const event of events) {
    if (event.filename) {
      const cleaned = sanitizeNetworkUrl(event.filename);
      if (cleaned) {
        return cleaned.slice(0, 500);
      }
    }
  }
  return "unknown";
}

/**
 * Constructs a `JavaScriptEventsRequest` strictly matching FastAPI's Pydantic schema.
 */
export function buildJavaScriptEventsPayload(
  events: readonly JavaScriptErrorRecord[],
  pageUrlOverride?: string,
  capturedAt: number = Date.now()
): JavaScriptEventsRequest {
  const sanitizedEvents = events
    .slice(0, MAX_JS_EVENTS_BATCH)
    .map(sanitizeEventRecord);

  return {
    contractVersion: "1.0.0",
    capturedAt:
      Number.isFinite(capturedAt) && capturedAt >= 0
        ? Math.round(capturedAt)
        : Date.now(),
    pageUrl: resolveSanitizedPageUrl(sanitizedEvents, pageUrlOverride),
    events: sanitizedEvents,
  };
}

/**
 * Coordinates debounced, deduplicated submission of collected JavaScript errors
 * and unhandled Promise rejections to `POST /api/v1/events/javascript` without
 * blocking local capture or dashboard rendering.
 */
export class JavaScriptErrorSyncService {
  private readonly client: DevLensApiClient;
  private readonly debounceMs: number;
  private readonly unavailableCooldownMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<BackendSyncListener>();

  private readonly confirmedByFingerprint = new Map<
    string,
    ConfirmedRecordVersion
  >();
  private readonly pendingByFingerprint = new Map<
    string,
    JavaScriptErrorRecord
  >();

  private status: BackendSyncStatus = {
    state: "idle",
    submittedCount: 0,
    pendingCount: 0,
  };
  private pageUrlOverride: string | undefined;
  private debounceTimerId: ReturnType<typeof setTimeout> | null = null;
  private isFlushing = false;
  private cooldownUntilMs = 0;
  private resetGeneration = 0;

  constructor(options: JavaScriptErrorSyncOptions = {}) {
    this.client = options.client ?? apiClient;
    this.debounceMs = options.debounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS;
    this.unavailableCooldownMs =
      options.unavailableCooldownMs ?? DEFAULT_UNAVAILABLE_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getStatus(): BackendSyncStatus {
    return { ...this.status };
  }

  subscribe(listener: BackendSyncListener): () => void {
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
   * Queues unseen or updated deduplicated JavaScript errors for background sync.
   * Never throws or blocks local collector state.
   */
  enqueueSnapshot(
    snapshot: ErrorCollectorSnapshot,
    pageUrlOverride?: string
  ): void {
    if (pageUrlOverride) {
      this.setPageUrl(pageUrlOverride);
    }

    if (snapshot.errors.length === 0) {
      return;
    }

    let queuedNew = false;
    for (const record of snapshot.errors) {
      const confirmed = this.confirmedByFingerprint.get(record.fingerprint);
      const hasNewData =
        !confirmed ||
        record.occurrenceCount > confirmed.occurrenceCount ||
        record.lastSeenAt > confirmed.lastSeenAt;

      if (!hasNewData) {
        continue;
      }

      const existingPending = this.pendingByFingerprint.get(record.fingerprint);
      if (
        !existingPending ||
        record.occurrenceCount > existingPending.occurrenceCount ||
        record.lastSeenAt > existingPending.lastSeenAt
      ) {
        this.pendingByFingerprint.set(record.fingerprint, record);
        queuedNew = true;
      }
    }

    if (!queuedNew && this.pendingByFingerprint.size === 0) {
      return;
    }

    this.status = {
      ...this.status,
      pendingCount: this.pendingByFingerprint.size,
    };
    this.emitStatus();

    if (this.now() < this.cooldownUntilMs) {
      return;
    }

    this.scheduleFlush();
  }

  /**
   * Immediately flushes any pending unsent JavaScript errors to FastAPI.
   * Safe against concurrent calls and never rejects externally.
   */
  async flushNow(): Promise<void> {
    this.clearDebounceTimer();
    this.cooldownUntilMs = 0;
    await this.flushInternal();
  }

  /**
   * Clears pending and confirmed sync state (e.g. when the user clears errors).
   */
  reset(): void {
    this.resetGeneration += 1;
    this.clearDebounceTimer();
    this.pendingByFingerprint.clear();
    this.confirmedByFingerprint.clear();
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
    if (this.isFlushing || this.pendingByFingerprint.size === 0) {
      return;
    }

    this.isFlushing = true;
    const generationAtStart = this.resetGeneration;
    const batch = Array.from(this.pendingByFingerprint.values()).slice(
      0,
      MAX_JS_EVENTS_BATCH
    );
    const payload = buildJavaScriptEventsPayload(
      batch,
      this.pageUrlOverride,
      this.now()
    );

    this.status = {
      ...this.status,
      state: "syncing",
      pendingCount: this.pendingByFingerprint.size,
      errorMessage: undefined,
    };
    this.emitStatus();

    try {
      const response = await this.client.sendJavaScriptEvents(payload);

      if (generationAtStart !== this.resetGeneration) {
        return;
      }

      for (const sent of batch) {
        this.confirmedByFingerprint.set(sent.fingerprint, {
          occurrenceCount: sent.occurrenceCount,
          lastSeenAt: sent.lastSeenAt,
        });

        const latestPending = this.pendingByFingerprint.get(sent.fingerprint);
        if (
          latestPending &&
          latestPending.occurrenceCount <= sent.occurrenceCount &&
          latestPending.lastSeenAt <= sent.lastSeenAt
        ) {
          this.pendingByFingerprint.delete(sent.fingerprint);
        }
      }

      this.cooldownUntilMs = 0;
      this.status = {
        state: "synced",
        submittedCount: this.status.submittedCount + response.acceptedCount,
        pendingCount: this.pendingByFingerprint.size,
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
        "Failed to sync JavaScript errors with DevLens backend."
      );

      this.cooldownUntilMs = this.now() + this.unavailableCooldownMs;
      this.status = {
        ...this.status,
        state: classified.state,
        pendingCount: this.pendingByFingerprint.size,
        errorMessage: classified.errorMessage,
      };
      this.emitStatus();
    } finally {
      this.isFlushing = false;
      if (
        generationAtStart === this.resetGeneration &&
        this.pendingByFingerprint.size > 0 &&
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

export function createJavaScriptErrorSyncService(
  options?: JavaScriptErrorSyncOptions
): JavaScriptErrorSyncService {
  return new JavaScriptErrorSyncService(options);
}
