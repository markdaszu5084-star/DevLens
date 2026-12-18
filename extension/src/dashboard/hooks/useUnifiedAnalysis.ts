import { useCallback, useEffect, useRef, useState } from "react";
import {
  createInitialUnifiedAnalysisState,
  createUnifiedAnalysisService,
  type UnifiedAnalysisService,
} from "../../services/unified-analysis";
import type {
  ErrorCollectorSnapshot,
  NetworkCollectorSnapshot,
  PerformanceCollectorSnapshot,
  UnifiedAnalysisResponse,
  UnifiedAnalysisState,
} from "../../shared/types";

export interface UseUnifiedAnalysisParams {
  errorSnapshot: ErrorCollectorSnapshot;
  networkSnapshot: NetworkCollectorSnapshot;
  performanceSnapshot: PerformanceCollectorSnapshot;
  explanationMode?: "beginner" | "developer";
  includeAi?: boolean;
}

export function useUnifiedAnalysis({
  errorSnapshot,
  networkSnapshot,
  performanceSnapshot,
  explanationMode = "developer",
  includeAi = true,
}: UseUnifiedAnalysisParams) {
  const [unifiedAnalysis, setUnifiedAnalysis] = useState<UnifiedAnalysisState>(
    createInitialUnifiedAnalysisState
  );
  const serviceRef = useRef<UnifiedAnalysisService | null>(null);
  const initialParamsRef = useRef<UseUnifiedAnalysisParams>({
    errorSnapshot,
    networkSnapshot,
    performanceSnapshot,
    explanationMode,
    includeAi,
  });

  useEffect(() => {
    let cancelled = false;
    const service = createUnifiedAnalysisService();
    serviceRef.current = service;

    const unsubscribe = service.subscribe((nextState) => {
      if (!cancelled) {
        setUnifiedAnalysis(nextState);
      }
    });

    const handleNavigated = (url: string) => {
      service.setPageUrl(url);
    };

    const hasNavListener =
      typeof chrome !== "undefined" &&
      Boolean(chrome.devtools?.network?.onNavigated);
    if (hasNavListener) {
      chrome.devtools.network.onNavigated.addListener(handleNavigated);
    }

    const current = initialParamsRef.current;
    service.queueTelemetry({
      errorSnapshot: current.errorSnapshot,
      networkSnapshot: current.networkSnapshot,
      performanceSnapshot: current.performanceSnapshot,
      explanationMode: current.explanationMode,
      includeAi: current.includeAi === true,
    });

    return () => {
      cancelled = true;
      unsubscribe();
      if (
        hasNavListener &&
        typeof chrome !== "undefined" &&
        chrome.devtools?.network?.onNavigated
      ) {
        chrome.devtools.network.onNavigated.removeListener(handleNavigated);
      }
      service.dispose();
      serviceRef.current = null;
    };
  }, []);

  useEffect(() => {
    serviceRef.current?.queueTelemetry({
      errorSnapshot,
      networkSnapshot,
      performanceSnapshot,
      explanationMode,
      includeAi: includeAi === true,
    });
  }, [errorSnapshot, networkSnapshot, performanceSnapshot, explanationMode, includeAi]);

  const refreshUnifiedAnalysis =
    useCallback(async (): Promise<UnifiedAnalysisResponse | null> => {
      if (!serviceRef.current) {
        return null;
      }
      return serviceRef.current.flushNow({
        errorSnapshot,
        networkSnapshot,
        performanceSnapshot,
        explanationMode,
        includeAi: includeAi === true,
      });
    }, [errorSnapshot, networkSnapshot, performanceSnapshot, explanationMode, includeAi]);

  const resetUnifiedAnalysis = useCallback(() => {
    serviceRef.current?.reset();
  }, []);

  return {
    unifiedAnalysis,
    refreshUnifiedAnalysis,
    resetUnifiedAnalysis,
  };
}
