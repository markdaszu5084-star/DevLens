import { sanitizeNetworkUrl } from "../shared/messaging";
import type { BackendSyncState } from "../shared/types";
import { ApiClientError } from "./api-client";

export interface SyncFailureClassification {
  state: Extract<BackendSyncState, "unavailable" | "error">;
  isUnavailable: boolean;
  errorMessage: string;
}

/**
 * Sanitizes an optional page URL override used across backend sync services.
 */
export function normalizeSyncPageUrl(pageUrl?: string): string | undefined {
  if (!pageUrl) {
    return undefined;
  }
  const cleaned = sanitizeNetworkUrl(pageUrl).split(/[?#]/, 1)[0]?.trim();
  if (!cleaned || cleaned === "unknown") {
    return undefined;
  }
  return cleaned.slice(0, 500);
}

/**
 * Maps caught backend sync errors into consistent availability/error status
 * transitions while distinguishing timeouts and offline errors from HTTP/validation errors.
 */
export function classifySyncError(
  error: unknown,
  fallbackMessage: string,
  timeoutMessage?: string,
  offlineMessage?: string
): SyncFailureClassification {
  const isUnavailable =
    error instanceof ApiClientError &&
    (error.kind === "network" || error.kind === "timeout");

  let errorMessage =
    error instanceof Error ? error.message : fallbackMessage;
  if (error instanceof ApiClientError) {
    if (error.kind === "timeout" && timeoutMessage) {
      errorMessage = timeoutMessage;
    } else if (error.kind === "network" && offlineMessage) {
      errorMessage = offlineMessage;
    }
  }

  return {
    state: isUnavailable ? "unavailable" : "error",
    isUnavailable,
    errorMessage,
  };
}

export function clampNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return fallback;
}

export function clampPositiveInt(value: unknown, fallback = 1): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.trunc(value);
  }
  return fallback;
}
