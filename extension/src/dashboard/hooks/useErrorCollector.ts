import { useCallback, useEffect, useRef, useState } from "react";
import { jsErrorCollector } from "../../collectors/console-collector";
import {
  createJavaScriptErrorSyncService,
  type JavaScriptErrorSyncService,
} from "../../services/js-error-sync";
import type {
  BackendSyncStatus,
  ErrorCollectorSnapshot,
} from "../../shared/types";

const INITIAL_SYNC_STATUS: BackendSyncStatus = {
  state: "idle",
  submittedCount: 0,
  pendingCount: 0,
};

export function useErrorCollector() {
  const [snapshot, setSnapshot] = useState<ErrorCollectorSnapshot>(() =>
    jsErrorCollector.getSnapshot()
  );
  const [backendSyncStatus, setBackendSyncStatus] = useState<BackendSyncStatus>(
    INITIAL_SYNC_STATUS
  );
  const syncServiceRef = useRef<JavaScriptErrorSyncService | null>(null);

  useEffect(() => {
    let cancelled = false;
    const syncService = createJavaScriptErrorSyncService();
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

    const unsubscribe = jsErrorCollector.subscribe((nextSnapshot) => {
      if (!cancelled) {
        setSnapshot(nextSnapshot);
      }
      syncService.enqueueSnapshot(nextSnapshot);
    });

    void jsErrorCollector.start().then(() => {
      if (!cancelled && jsErrorCollector.getSnapshot().state === "active") {
        return jsErrorCollector.dispatchCommand({
          type: "ERROR_COLLECTOR_DRAIN",
        });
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
      void jsErrorCollector.stop();
    };
  }, []);

  const clearErrors = useCallback(() => {
    jsErrorCollector.clear();
    syncServiceRef.current?.reset();
  }, []);

  const refreshErrors = useCallback(async () => {
    if (jsErrorCollector.getSnapshot().state !== "active") {
      await jsErrorCollector.start();
    }
    if (jsErrorCollector.getSnapshot().state === "active") {
      await jsErrorCollector.dispatchCommand({ type: "ERROR_COLLECTOR_DRAIN" });
    }
    setSnapshot(jsErrorCollector.getSnapshot());
    if (syncServiceRef.current && syncServiceRef.current.getStatus().pendingCount > 0) {
      void syncServiceRef.current.flushNow().catch(() => undefined);
    }
  }, []);

  return {
    snapshot,
    backendSyncStatus,
    clearErrors,
    refreshErrors,
  };
}
