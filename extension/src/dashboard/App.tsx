import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { Header } from "./components/Header";
import { Sidebar } from "./components/Sidebar";
import { useErrorCollector } from "./hooks/useErrorCollector";
import { useNavigation, type PageId } from "./hooks/useNavigation";
import { useNetworkCollector } from "./hooks/useNetworkCollector";
import { usePerformanceCollector } from "./hooks/usePerformanceCollector";
import { useUnifiedAnalysis } from "./hooks/useUnifiedAnalysis";
import {
  isDevToolsPanelMessage,
  isTrustedExtensionMessageOrigin,
} from "../shared/messaging";
import type {
  BackendSyncStatus,
  ErrorCollectorSnapshot,
  NetworkCollectorSnapshot,
  PerformanceCollectorSnapshot,
  UnifiedAnalysisState,
} from "../shared/types";
import "./dashboard.css";

const Overview = lazy(() =>
  import("./pages/Overview").then((mod) => ({ default: mod.Overview }))
);
const Errors = lazy(() =>
  import("./pages/Errors").then((mod) => ({ default: mod.Errors }))
);
const Network = lazy(() =>
  import("./pages/Network").then((mod) => ({ default: mod.Network }))
);
const Performance = lazy(() =>
  import("./pages/Performance").then((mod) => ({ default: mod.Performance }))
);
const Assistant = lazy(() =>
  import("./pages/Assistant").then((mod) => ({ default: mod.Assistant }))
);

function PanelLoadingFallback({ pageTitle }: { pageTitle: string }) {
  return (
    <div
      className="dl-panel dl-panel-loading"
      role="status"
      aria-live="polite"
      aria-label={`Loading ${pageTitle} panel`}
    >
      <p className="dl-panel-subtitle">Loading {pageTitle} view...</p>
    </div>
  );
}

function renderActivePage(
  pageId: PageId,
  errorSnapshot: ErrorCollectorSnapshot,
  onClearErrors: () => void,
  errorBackendSyncStatus: BackendSyncStatus,
  networkSnapshot: NetworkCollectorSnapshot,
  onClearRequests: () => void,
  networkBackendSyncStatus: BackendSyncStatus,
  performanceSnapshot: PerformanceCollectorSnapshot,
  onClearPerformance: () => void,
  onRefreshPerformance: () => void,
  performanceBackendSyncStatus: BackendSyncStatus,
  unifiedAnalysis: UnifiedAnalysisState,
  onRefreshUnifiedAnalysis: () => void,
  includeAi: boolean,
  onToggleIncludeAi: (enabled: boolean) => void
) {
  switch (pageId) {
    case "overview":
      return (
        <Overview
          errorSnapshot={errorSnapshot}
          networkSnapshot={networkSnapshot}
          performanceSnapshot={performanceSnapshot}
          unifiedAnalysis={unifiedAnalysis}
          onRefreshUnifiedAnalysis={onRefreshUnifiedAnalysis}
          includeAi={includeAi}
          onToggleIncludeAi={onToggleIncludeAi}
        />
      );
    case "errors":
      return (
        <Errors
          errorSnapshot={errorSnapshot}
          onClearErrors={onClearErrors}
          backendSyncStatus={errorBackendSyncStatus}
        />
      );
    case "network":
      return (
        <Network
          networkSnapshot={networkSnapshot}
          onClearRequests={onClearRequests}
          backendSyncStatus={networkBackendSyncStatus}
        />
      );
    case "performance":
      return (
        <Performance
          performanceSnapshot={performanceSnapshot}
          onClearPerformance={onClearPerformance}
          onRefreshPerformance={onRefreshPerformance}
          backendSyncStatus={performanceBackendSyncStatus}
        />
      );
    case "assistant":
      return (
        <Assistant
          unifiedAnalysis={unifiedAnalysis}
          onRefreshUnifiedAnalysis={onRefreshUnifiedAnalysis}
          includeAi={includeAi}
          onToggleIncludeAi={onToggleIncludeAi}
          errorSnapshot={errorSnapshot}
          networkSnapshot={networkSnapshot}
          performanceSnapshot={performanceSnapshot}
        />
      );
  }
}

function App() {
  const { activePage, setActivePage, currentPage, pages } = useNavigation();
  const {
    snapshot: errorSnapshot,
    backendSyncStatus: errorBackendSyncStatus,
    clearErrors,
    refreshErrors,
  } = useErrorCollector();
  const {
    snapshot: networkSnapshot,
    backendSyncStatus: networkBackendSyncStatus,
    clearRequests,
    refreshRequests,
  } = useNetworkCollector();
  const {
    snapshot: performanceSnapshot,
    backendSyncStatus: performanceBackendSyncStatus,
    clearPerformance,
    refreshPerformance,
  } = usePerformanceCollector();
  const [includeAi, setIncludeAi] = useState(true);
  const { unifiedAnalysis, refreshUnifiedAnalysis } = useUnifiedAnalysis({
    errorSnapshot,
    networkSnapshot,
    performanceSnapshot,
    includeAi,
  });

  const refreshDashboard = useCallback(() => {
    void refreshErrors();
    refreshRequests();
    void refreshPerformance();
    void refreshUnifiedAnalysis();
  }, [
    refreshErrors,
    refreshRequests,
    refreshPerformance,
    refreshUnifiedAnalysis,
  ]);

  useEffect(() => {
    const handleWindowMessage = (event: MessageEvent<unknown>) => {
      if (!isTrustedExtensionMessageOrigin(event.origin)) {
        return;
      }
      if (!isDevToolsPanelMessage(event.data)) {
        return;
      }
      if (event.data.type === "DEVLENS_PANEL_SHOWN") {
        refreshDashboard();
      }
    };

    window.addEventListener("message", handleWindowMessage);
    return () => {
      window.removeEventListener("message", handleWindowMessage);
    };
  }, [refreshDashboard]);

  return (
    <div className="dl-shell">
      <Sidebar
        activePage={activePage}
        pages={pages}
        onSelectPage={setActivePage}
      />

      <div className="dl-main">
        <Header
          title={currentPage.title}
          description={currentPage.description}
          isConnected={
            errorSnapshot.state !== "error" && networkSnapshot.state !== "error"
          }
          onRefresh={refreshDashboard}
        />

        <main className="dl-content">
          <Suspense fallback={<PanelLoadingFallback pageTitle={currentPage.title} />}>
            {renderActivePage(
              activePage,
              errorSnapshot,
              clearErrors,
              errorBackendSyncStatus,
              networkSnapshot,
              clearRequests,
              networkBackendSyncStatus,
              performanceSnapshot,
              clearPerformance,
              () => {
                void refreshPerformance();
              },
              performanceBackendSyncStatus,
              unifiedAnalysis,
              () => {
                void refreshUnifiedAnalysis();
              },
              includeAi,
              setIncludeAi
            )}
          </Suspense>
        </main>
      </div>
    </div>
  );
}

export default App;
