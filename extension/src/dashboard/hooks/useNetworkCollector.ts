import { useCallback, useEffect, useRef, useState } from "react";
import { classifyNetworkStatusCategory } from "../../analysis/issue-detector";
import { networkCollector } from "../../collectors/network-collector";
import {
  createNetworkEventSyncService,
  type NetworkEventSyncService,
} from "../../services/network-sync";
import type {
  BackendSyncStatus,
  NetworkCollectorSnapshot,
  NetworkRequest,
  NetworkStatusCategory,
} from "../../shared/types";

const INITIAL_NETWORK_SYNC_STATUS: BackendSyncStatus = {
  state: "idle",
  submittedCount: 0,
  pendingCount: 0,
};

export type HttpStatusTone =
  | "success"
  | "redirect"
  | "client-error"
  | "server-error"
  | "failed"
  | "unknown";

export interface HttpStatusClassification {
  label:
    | "Success"
    | "Redirect"
    | "Client Error"
    | "Server Error"
    | "Failed"
    | "Unknown";
  tone: HttpStatusTone;
}

export type NetworkMethodFilter =
  | "All"
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE";

export type NetworkStatusFilter =
  | "All"
  | "Successful"
  | "Redirect"
  | "Client error"
  | "Server error"
  | "Network failure";

export const NETWORK_METHOD_OPTIONS: readonly NetworkMethodFilter[] = [
  "All",
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
];

export const NETWORK_STATUS_OPTIONS: ReadonlyArray<{
  value: NetworkStatusFilter;
  label: string;
}> = [
  { value: "All", label: "All Statuses" },
  { value: "Successful", label: "Successful (2xx)" },
  { value: "Redirect", label: "Redirect (3xx)" },
  { value: "Client error", label: "Client Error (4xx)" },
  { value: "Server error", label: "Server Error (5xx)" },
  { value: "Network failure", label: "Network Failure" },
];

export interface NetworkFilterCriteria {
  searchQuery: string;
  method: NetworkMethodFilter;
  status: NetworkStatusFilter;
}

export function classifyHttpStatus(
  statusCode: number,
  hasStatusCode = true,
  confirmedFailure = false
): HttpStatusClassification {
  if (confirmedFailure) {
    return { label: "Failed", tone: "failed" };
  }
  if (!hasStatusCode) {
    return { label: "Unknown", tone: "unknown" };
  }
  if (statusCode === 0) {
    return { label: "Failed", tone: "failed" };
  }
  if (statusCode >= 200 && statusCode < 300) {
    return { label: "Success", tone: "success" };
  }
  if (statusCode >= 300 && statusCode < 400) {
    return { label: "Redirect", tone: "redirect" };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return { label: "Client Error", tone: "client-error" };
  }
  if (statusCode >= 500 && statusCode < 600) {
    return { label: "Server Error", tone: "server-error" };
  }
  return { label: "Unknown", tone: "unknown" };
}

function matchesSearchQuery(
  request: NetworkRequest,
  normalizedQuery: string
): boolean {
  if (!normalizedQuery) {
    return true;
  }

  const urlMatch = request.url.toLowerCase().includes(normalizedQuery);
  const methodMatch = request.method.toLowerCase().includes(normalizedQuery);
  const isFailure =
    request.confirmedFailure ||
    (request.hasStatusCode && request.statusCode === 0);
  const statusTokens = [
    request.hasStatusCode && request.statusCode > 0
      ? String(request.statusCode)
      : "",
    isFailure ? "0 err failed" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const statusMatch = statusTokens.includes(normalizedQuery);

  return urlMatch || methodMatch || statusMatch;
}

function matchesStatusFilter(
  category: NetworkStatusCategory,
  filter: NetworkStatusFilter
): boolean {
  if (filter === "All") {
    return true;
  }
  return category === filter;
}

export function filterNetworkRequests(
  requests: readonly NetworkRequest[],
  criteria: NetworkFilterCriteria
): NetworkRequest[] {
  const normalizedQuery = criteria.searchQuery.trim().toLowerCase();

  return requests.filter((request) => {
    if (
      criteria.method !== "All" &&
      request.method.toUpperCase() !== criteria.method
    ) {
      return false;
    }

    const category = classifyNetworkStatusCategory(request);
    if (!matchesStatusFilter(category, criteria.status)) {
      return false;
    }

    return matchesSearchQuery(request, normalizedQuery);
  });
}

export function useNetworkCollector() {
  const [snapshot, setSnapshot] = useState<NetworkCollectorSnapshot>(() =>
    networkCollector.getSnapshot()
  );
  const [backendSyncStatus, setBackendSyncStatus] = useState<BackendSyncStatus>(
    INITIAL_NETWORK_SYNC_STATUS
  );
  const syncServiceRef = useRef<NetworkEventSyncService | null>(null);

  useEffect(() => {
    let cancelled = false;
    const syncService = createNetworkEventSyncService();
    syncServiceRef.current = syncService;

    const unsubscribeSync = syncService.subscribe((nextStatus) => {
      if (!cancelled) {
        setBackendSyncStatus(nextStatus);
      }
    });

    const handleNavigated = (url: string) => {
      syncService.setPageUrl(url);
    };

    const hasNavListener =
      typeof chrome !== "undefined" &&
      Boolean(chrome.devtools?.network?.onNavigated);
    if (hasNavListener) {
      chrome.devtools.network.onNavigated.addListener(handleNavigated);
    }

    const unsubscribe = networkCollector.subscribe((nextSnapshot) => {
      if (!cancelled) {
        setSnapshot(nextSnapshot);
      }
      syncService.enqueueSnapshot(nextSnapshot);
    });
    networkCollector.start();

    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeSync();
      if (
        hasNavListener &&
        typeof chrome !== "undefined" &&
        chrome.devtools?.network?.onNavigated
      ) {
        chrome.devtools.network.onNavigated.removeListener(handleNavigated);
      }
      syncService.dispose();
      syncServiceRef.current = null;
      networkCollector.stop();
    };
  }, []);

  const clearRequests = useCallback(() => {
    networkCollector.clear();
    syncServiceRef.current?.reset();
  }, []);

  const refreshRequests = useCallback(() => {
    if (networkCollector.getSnapshot().state !== "active") {
      networkCollector.start();
    }
    setSnapshot(networkCollector.getSnapshot());
    if (
      syncServiceRef.current &&
      syncServiceRef.current.getStatus().pendingCount > 0
    ) {
      void syncServiceRef.current.flushNow().catch(() => undefined);
    }
  }, []);

  return {
    snapshot,
    backendSyncStatus,
    clearRequests,
    refreshRequests,
  };
}
