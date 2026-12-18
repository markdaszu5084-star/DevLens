import { useCallback, useEffect, useRef, useState } from "react";
import { performanceCollector } from "../../collectors/performance-collector";
import {
  createPerformanceEventSyncService,
  type PerformanceEventSyncService,
} from "../../services/performance-sync";
import type {
  BackendSyncStatus,
  PerformanceCollectorSnapshot,
} from "../../shared/types";

const INITIAL_PERF_SYNC_STATUS: BackendSyncStatus = {
  state: "idle",
  submittedCount: 0,
  pendingCount: 0,
};

export function usePerformanceCollector() {
  const [snapshot, setSnapshot] = useState<PerformanceCollectorSnapshot>(() =>
    performanceCollector.getSnapshot()
  );
  const [backendSyncStatus, setBackendSyncStatus] = useState<BackendSyncStatus>(
    INITIAL_PERF_SYNC_STATUS
  );
  const syncServiceRef = useRef<PerformanceEventSyncService | null>(null);

  useEffect(() => {
    let cancelled = false;
    const syncService = createPerformanceEventSyncService();
    syncServiceRef.current = syncService;

    const unsubscribeSync = syncService.subscribe((nextSyncStatus) => {
      if (!cancelled) {
        setBackendSyncStatus(nextSyncStatus);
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

    const unsubscribe = performanceCollector.subscribe((nextSnapshot) => {
      if (!cancelled) {
        setSnapshot(nextSnapshot);
      }
      syncService.enqueueSnapshot(nextSnapshot);
    });

    void performanceCollector.start().then(() => {
      if (
        !cancelled &&
        performanceCollector.getSnapshot().state === "active"
      ) {
        return performanceCollector.drain();
      }
      return undefined;
    });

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
      void performanceCollector.stop();
    };
  }, []);

  const clearPerformance = useCallback(() => {
    performanceCollector.clear();
    syncServiceRef.current?.reset();
  }, []);

  const refreshPerformance = useCallback(async () => {
    if (performanceCollector.getSnapshot().state !== "active") {
      await performanceCollector.start();
    }
    if (performanceCollector.getSnapshot().state === "active") {
      await performanceCollector.drain();
    }
    setSnapshot(performanceCollector.getSnapshot());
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
    clearPerformance,
    refreshPerformance,
  };
}
