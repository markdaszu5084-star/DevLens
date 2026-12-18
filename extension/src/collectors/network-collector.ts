import {
  isExtensionNetworkUrl,
  normalizeNetworkRequest,
  sanitizeNetworkErrorReason,
  type NetworkCollectorCommand,
  type NetworkCollectorEvent,
  type NetworkCollectorEventListener,
  type NetworkCollectorInterface,
  type NetworkCollectorListener,
} from "../shared/messaging";
import type {
  CollectorState,
  NetworkCollectorSnapshot,
  NetworkRequest,
  RawNetworkRequest,
} from "../shared/types";

const DEFAULT_MAX_STORED_REQUESTS = 200;

function createUniqueRequestId(sequence: number): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `net-${crypto.randomUUID()}`;
  }
  return `net-${Date.now()}-${sequence}`;
}

function getExtensionId(): string | undefined {
  if (typeof chrome !== "undefined" && chrome.runtime?.id) {
    return chrome.runtime.id;
  }
  return undefined;
}

function parseEntryTimestamp(startedDateTime?: string): number {
  if (startedDateTime) {
    const parsed = Date.parse(startedDateTime);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Date.now();
}

function extractChromeResponseError(
  entry: chrome.devtools.network.Request
): string | undefined {
  const response: unknown = entry.response;
  if (
    typeof response === "object" &&
    response !== null &&
    "_error" in response
  ) {
    const rawError = (response as { _error?: unknown })._error;
    if (typeof rawError === "string" && rawError.trim().length > 0) {
      const sanitized = sanitizeNetworkErrorReason(rawError);
      return sanitized || undefined;
    }
  }
  return undefined;
}

function extractMinimalRawRequest(
  entry: chrome.devtools.network.Request
): RawNetworkRequest {
  const rawStatus = entry.response?.status;
  const hasStatusCode =
    typeof rawStatus === "number" &&
    Number.isFinite(rawStatus) &&
    rawStatus >= 0;
  const errorReason = extractChromeResponseError(entry);
  const confirmedFailure = Boolean(errorReason);

  return {
    url: entry.request?.url ?? "",
    method: entry.request?.method ?? "GET",
    statusCode: hasStatusCode ? rawStatus : undefined,
    statusText: entry.response?.statusText ?? "",
    resourceType: entry._resourceType ?? undefined,
    duration: typeof entry.time === "number" && entry.time >= 0 ? entry.time : 0,
    timestamp: parseEntryTimestamp(entry.startedDateTime),
    hasStatusCode,
    confirmedFailure,
    errorReason,
  };
}

export interface NetworkCollectorOptions {
  maxStoredRequests?: number;
}

/**
 * Collects minimal, sanitized HTTP request metadata from the inspected page
 * via chrome.devtools.network.onRequestFinished.
 */
export class NetworkCollector implements NetworkCollectorInterface {
  private readonly maxStoredRequests: number;
  private readonly snapshotListeners = new Set<NetworkCollectorListener>();
  private readonly eventListeners = new Set<NetworkCollectorEventListener>();

  private state: CollectorState = "idle";
  private requests: NetworkRequest[] = [];
  private lastErrorMessage: string | undefined;
  private lastUpdatedAt: number | undefined;
  private isListening = false;
  private idSequence = 0;

  constructor(options: NetworkCollectorOptions = {}) {
    this.maxStoredRequests =
      options.maxStoredRequests ?? DEFAULT_MAX_STORED_REQUESTS;
  }

  private readonly handleRequestFinished = (
    entry: chrome.devtools.network.Request
  ): void => {
    try {
      const rawUrl = entry.request?.url;
      if (!rawUrl || isExtensionNetworkUrl(rawUrl, getExtensionId())) {
        return;
      }

      this.idSequence += 1;
      const raw = extractMinimalRawRequest(entry);
      const normalized = normalizeNetworkRequest(
        raw,
        createUniqueRequestId(this.idSequence)
      );

      this.requests.push(normalized);
      if (this.requests.length > this.maxStoredRequests) {
        this.requests = this.requests.slice(
          this.requests.length - this.maxStoredRequests
        );
      }

      this.lastUpdatedAt = Date.now();
      this.emitEvent({ type: "NETWORK_COLLECTOR_CAPTURED", request: normalized });
      this.emitSnapshot();
    } catch (error: unknown) {
      this.lastErrorMessage =
        error instanceof Error
          ? error.message
          : "Failed to process completed network request.";
      this.lastUpdatedAt = Date.now();
      this.emitSnapshot();
    }
  };

  start(): void {
    if (this.state === "active" && this.isListening) {
      return;
    }

    if (
      typeof chrome === "undefined" ||
      !chrome.devtools?.network?.onRequestFinished
    ) {
      this.state = "error";
      this.lastErrorMessage =
        "chrome.devtools.network.onRequestFinished is unavailable.";
      this.lastUpdatedAt = Date.now();
      this.emitSnapshot();
      return;
    }

    if (!this.isListening) {
      chrome.devtools.network.onRequestFinished.addListener(
        this.handleRequestFinished
      );
      this.isListening = true;
    }

    this.lastErrorMessage = undefined;
    this.state = "active";
    this.lastUpdatedAt = Date.now();
    this.emitSnapshot();
  }

  stop(): void {
    if (
      this.isListening &&
      typeof chrome !== "undefined" &&
      chrome.devtools?.network?.onRequestFinished
    ) {
      chrome.devtools.network.onRequestFinished.removeListener(
        this.handleRequestFinished
      );
    }

    this.isListening = false;
    this.state = "stopped";
    this.lastUpdatedAt = Date.now();
    this.emitSnapshot();
  }

  clear(): void {
    this.requests = [];
    this.lastUpdatedAt = Date.now();
    this.emitSnapshot();
  }

  getSnapshot(): NetworkCollectorSnapshot {
    return {
      state: this.state,
      requests: [...this.requests],
      lastErrorMessage: this.lastErrorMessage,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  dispatchCommand(command: NetworkCollectorCommand): void {
    switch (command.type) {
      case "NETWORK_COLLECTOR_START":
        this.start();
        break;
      case "NETWORK_COLLECTOR_STOP":
        this.stop();
        break;
      case "NETWORK_COLLECTOR_CLEAR":
        this.clear();
        break;
    }
  }

  subscribe(listener: NetworkCollectorListener): () => void {
    this.snapshotListeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  subscribeEvents(listener: NetworkCollectorEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitSnapshot(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.snapshotListeners) {
      listener(snapshot);
    }
    this.emitEvent({ type: "NETWORK_COLLECTOR_SNAPSHOT", snapshot });
  }

  private emitEvent(event: NetworkCollectorEvent): void {
    for (const listener of this.eventListeners) {
      listener(event);
    }
  }
}

export function createNetworkCollector(
  options?: NetworkCollectorOptions
): NetworkCollector {
  return new NetworkCollector(options);
}

export const networkCollector = new NetworkCollector();
