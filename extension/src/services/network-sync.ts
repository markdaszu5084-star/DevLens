import {
  sanitizeErrorText,
  sanitizeNetworkErrorReason,
  sanitizeNetworkUrl,
} from "../shared/messaging";
import type {
  BackendSyncStatus,
  NetworkCollectorSnapshot,
  NetworkEventsRequest,
  NetworkRequest,
} from "../shared/types";
import { apiClient, type DevLensApiClient } from "./api-client";
import { classifySyncError, normalizeSyncPageUrl } from "./sync-utils";

const MAX_NETWORK_EVENTS_BATCH = 200;
const DEFAULT_SYNC_DEBOUNCE_MS = 250;
const DEFAULT_UNAVAILABLE_COOLDOWN_MS = 10_000;

export type NetworkSyncListener = (status: BackendSyncStatus) => void;

export interface NetworkEventSyncOptions {
  client?: DevLensApiClient;
  debounceMs?: number;
  unavailableCooldownMs?: number;
  now?: () => number;
}

export function sanitizeNetworkRecord(record: NetworkRequest): NetworkRequest {
  const safeUrl = sanitizeNetworkUrl(record.url).slice(0, 500) || "unknown";
  const safeMethod =
    record.method.trim().toUpperCase().slice(0, 16) || "GET";
  const hasStatusCode = Boolean(record.hasStatusCode);
  const safeStatusCode =
    hasStatusCode &&
    typeof record.statusCode === "number" &&
    Number.isFinite(record.statusCode)
      ? Math.min(999, Math.max(0, Math.trunc(record.statusCode)))
      : 0;
  const safeDuration =
    typeof record.duration === "number" &&
    Number.isFinite(record.duration) &&
    record.duration >= 0
      ? Math.round(record.duration)
      : 0;
  const safeTimestamp =
    typeof record.timestamp === "number" &&
    Number.isFinite(record.timestamp) &&
    record.timestamp >= 0
      ? Math.round(record.timestamp)
      : Date.now();
  const safeStatusText = record.statusText
    ? sanitizeErrorText(record.statusText, 120)
    : "";
  const safeErrorReason = record.errorReason
    ? sanitizeNetworkErrorReason(record.errorReason) || undefined
    : undefined;

  return {
    id: record.id.trim().slice(0, 120) || "net-unknown",
    url: safeUrl,
    method: safeMethod,
    statusCode: safeStatusCode,
    statusText: safeStatusText,
    resourceType: record.resourceType,
    duration: safeDuration,
    timestamp: safeTimestamp,
    success: Boolean(record.success),
    hasStatusCode,
    confirmedFailure: Boolean(record.confirmedFailure),
    ...(safeErrorReason ? { errorReason: safeErrorReason } : {}),
  };
}

/**
 * Resolves a Stage 6.7-compliant sanitized page URL (`no ?`, `#`, or credentials)
 * without requiring extra extension permissions.
 */
export function resolveSanitizedNetworkPageUrl(
  requests: readonly NetworkRequest[],
  pageUrlOverride?: string
): string {
  if (pageUrlOverride) {
    const cleaned = sanitizeNetworkUrl(pageUrlOverride);
    if (cleaned) {
      return cleaned.slice(0, 500);
    }
  }
  for (const req of requests) {
    if (req.url && req.url !== "unknown") {
      const cleaned = sanitizeNetworkUrl(req.url);
      if (cleaned) {
        try {
          const parsed = new URL(cleaned);
          return parsed.origin.slice(0, 500);
        } catch {
          return cleaned.slice(0, 500);
        }
      }
    }
  }
  return "unknown";
}

/**
 * Constructs a `NetworkEventsRequest` strictly matching FastAPI's Pydantic schema.
 */
export function buildNetworkEventsPayload(
  requests: readonly NetworkRequest[],
  pageUrlOverride?: string,
  capturedAt: number = Date.now()
): NetworkEventsRequest {
  const sanitizedRequests = requests
    .slice(0, MAX_NETWORK_EVENTS_BATCH)
    .map(sanitizeNetworkRecord);

  return {
    contractVersion: "1.0.0",
    capturedAt:
      Number.isFinite(capturedAt) && capturedAt >= 0
        ? Math.round(capturedAt)
        : Date.now(),
    pageUrl: resolveSanitizedNetworkPageUrl(
      sanitizedRequests,
      pageUrlOverride
    ),
    requests: sanitizedRequests,
  };
}

/**
 * Coordinates debounced, deduplicated submission of collected HTTP requests and
 * genuine network failures to `POST /api/v1/events/network` without blocking
 * local capture or dashboard interactions.
 */
export class NetworkEventSyncService {
  private readonly client: DevLensApiClient;
  private readonly debounceMs: number;
  private readonly unavailableCooldownMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<NetworkSyncListener>();

  private readonly confirmedIds = new Set<string>();
  private readonly pendingById = new Map<string, NetworkRequest>();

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

  constructor(options: NetworkEventSyncOptions = {}) {
    this.client = options.client ?? apiClient;
    this.debounceMs = options.debounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS;
    this.unavailableCooldownMs =
      options.unavailableCooldownMs ?? DEFAULT_UNAVAILABLE_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getStatus(): BackendSyncStatus {
    return { ...this.status };
  }

  subscribe(listener: NetworkSyncListener): () => void {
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
   * Queues unseen captured network requests (keyed by unique request `id`, so
   * genuine repeated page requests with distinct IDs are sent once each while
   * snapshot re-polls never re-send already confirmed items).
   */
  enqueueSnapshot(
    snapshot: NetworkCollectorSnapshot,
    pageUrlOverride?: string
  ): void {
    if (pageUrlOverride) {
      this.setPageUrl(pageUrlOverride);
    }

    if (snapshot.requests.length === 0) {
      return;
    }

    let queuedNew = false;
    for (const req of snapshot.requests) {
      if (this.confirmedIds.has(req.id) || this.pendingById.has(req.id)) {
        continue;
      }
      this.pendingById.set(req.id, req);
      queuedNew = true;
    }

    if (!queuedNew && this.pendingById.size === 0) {
      return;
    }

    this.status = {
      ...this.status,
      pendingCount: this.pendingById.size,
    };
    this.emitStatus();

    if (this.now() < this.cooldownUntilMs) {
      return;
    }

    this.scheduleFlush();
  }

  /**
   * Immediately flushes any pending unsent network requests to FastAPI.
   * Safe against concurrent calls and never rejects externally.
   */
  async flushNow(): Promise<void> {
    this.clearDebounceTimer();
    this.cooldownUntilMs = 0;
    await this.flushInternal();
  }

  /**
   * Clears pending and confirmed sync state (e.g. when the user clears requests).
   */
  reset(): void {
    this.resetGeneration += 1;
    this.clearDebounceTimer();
    this.pendingById.clear();
    this.confirmedIds.clear();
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
    if (this.isFlushing || this.pendingById.size === 0) {
      return;
    }

    this.isFlushing = true;
    const generationAtStart = this.resetGeneration;
    const batch = Array.from(this.pendingById.values()).slice(
      0,
      MAX_NETWORK_EVENTS_BATCH
    );
    const payload = buildNetworkEventsPayload(
      batch,
      this.pageUrlOverride,
      this.now()
    );

    this.status = {
      ...this.status,
      state: "syncing",
      pendingCount: this.pendingById.size,
      errorMessage: undefined,
    };
    this.emitStatus();

    try {
      const response = await this.client.sendNetworkEvents(payload);

      if (generationAtStart !== this.resetGeneration) {
        return;
      }

      for (const sent of batch) {
        this.confirmedIds.add(sent.id);
        this.pendingById.delete(sent.id);
      }

      this.cooldownUntilMs = 0;
      this.status = {
        state: "synced",
        submittedCount: this.status.submittedCount + response.acceptedCount,
        pendingCount: this.pendingById.size,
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
        "Failed to sync network requests with DevLens backend."
      );

      this.cooldownUntilMs = this.now() + this.unavailableCooldownMs;
      this.status = {
        ...this.status,
        state: classified.state,
        pendingCount: this.pendingById.size,
        errorMessage: classified.errorMessage,
      };
      this.emitStatus();
    } finally {
      this.isFlushing = false;
      if (
        generationAtStart === this.resetGeneration &&
        this.pendingById.size > 0 &&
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

export function createNetworkEventSyncService(
  options?: NetworkEventSyncOptions
): NetworkEventSyncService {
  return new NetworkEventSyncService(options);
}
