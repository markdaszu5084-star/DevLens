// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPerformanceCollector } from "../src/collectors/performance-collector.ts";
import { Overview } from "../src/dashboard/pages/Overview.tsx";
import { createApiClient, type FetchLike } from "../src/services/api-client.ts";
import {
  buildUnifiedAnalysisPayload,
  createUnifiedAnalysisService,
} from "../src/services/unified-analysis.ts";
import type {
  ErrorCollectorSnapshot,
  JavaScriptErrorRecord,
  NetworkCollectorSnapshot,
  NetworkRequest,
  UnifiedAnalysisRequest,
  UnifiedAnalysisState,
} from "../src/shared/types.ts";

afterEach(() => {
  cleanup();
});

function makeJsSnapshot(
  errors: readonly JavaScriptErrorRecord[] = [
    {
      id: "err-e2e-1",
      fingerprint: "fp-e2e-typeerror",
      message: "Cannot read properties of null (reading 'total')",
      errorType: "TypeError",
      source: "uncaught-error",
      filename: "https://user:pass@app.example.com/static/app.js?token=secret#L1",
      lineNumber: 42,
      columnNumber: 11,
      stack: "TypeError: boom\n    at app.js:42:11",
      timestamp: 1_700_000_001_000,
      lastSeenAt: 1_700_000_005_000,
      occurrenceCount: 2,
      severity: "High",
      status: "Pending",
    },
  ]
): ErrorCollectorSnapshot {
  return { state: "active", errors };
}

function makeNetSnapshot(
  requests: readonly NetworkRequest[] = [
    {
      id: "net-e2e-1",
      url: "https://user:pass@api.example.com/v1/orders?auth=secret#frag",
      method: "POST",
      statusCode: 500,
      statusText: "Internal Server Error",
      resourceType: "fetch",
      duration: 210,
      timestamp: 1_700_000_002_000,
      success: false,
      hasStatusCode: true,
      confirmedFailure: true,
    },
  ]
): NetworkCollectorSnapshot {
  return { state: "active", requests };
}

function makePerfSnapshot() {
  const collector = createPerformanceCollector();
  collector.ingestPayload({
    sessionId: "sess-e2e",
    pageUrl: "https://user:pass@app.example.com/checkout?token=secret#step",
    supported: {
      lcp: true,
      inp: false,
      cls: true,
      longtask: true,
      resource: true,
      navigation: true,
      paint: true,
    },
    navigation: {
      timestamp: 1_700_000_000_000,
      ttfbMs: 120,
      domInteractiveMs: 360,
      domContentLoadedMs: 510,
      loadEventMs: 920,
      fcpMs: 280,
    },
    lcp: { valueMs: 3100, isFinalized: true, candidateCount: 1 },
    inp: { valueMs: null, interactionCount: 0 },
    cls: { value: 0.04, shiftCount: 1, windowCount: 1 },
    longTasks: [],
    resources: [],
    timelineEvents: [],
  });
  return { ...collector.getSnapshot(), state: "active" as const };
}

describe("Stage 8.4.6 — End-to-End Extension Pipeline & UI Verification", () => {
  it("handles empty input cleanly without issuing API calls and supports single + combined domains with opt-in", async () => {
    const emptyPayload = buildUnifiedAnalysisPayload({
      errorSnapshot: makeJsSnapshot([]),
      networkSnapshot: makeNetSnapshot([]),
    });
    expect(emptyPayload).toBeNull();

    const sent: UnifiedAnalysisRequest[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const req = JSON.parse(String(init?.body)) as UnifiedAnalysisRequest;
      sent.push(req);
      const isAi = req.includeAi === true;
      return new Response(
        JSON.stringify({
          contractVersion: "1.0.0",
          requestId: `e2e-${sent.length}`,
          generatedAt: req.capturedAt + 10,
          analysisMode: "local-first-validation",
          aiEnrichmentStatus: isAi ? "unavailable" : "not-configured",
          aiEnrichment: {
            deterministicStatus: "completed",
            status: isAi ? "unavailable" : "disabled",
            reasonCode: isAi ? "provider-not-configured" : "disabled",
            optedIn: isAi,
            providerConfigured: false,
            sanitizedContextApplied: isAi,
            retryable: false,
            message: isAi
              ? "Sanitized bounded AI context validated; provider not configured yet."
              : "AI enrichment disabled.",
          },
          pageUrl: req.pageUrl,
          explanationMode: req.explanationMode,
          summary: {
            issueCount: req.issues.length,
            javascriptErrorCount: req.javascriptErrors.length,
            networkRequestCount: req.networkRequests.length,
            failedNetworkCount: req.networkRequests.filter((r) => !r.success).length,
            performanceFindingCount: req.performance?.deterministicFindings.length ?? 0,
            issueSeverityCounts: {
              critical: req.issues.filter((i) => i.severity === "critical").length,
              high: req.issues.filter((i) => i.severity === "high").length,
              medium: req.issues.filter((i) => i.severity === "medium").length,
              low: req.issues.filter((i) => i.severity === "low").length,
            },
            overallPerformanceAssessment:
              req.performance?.measurements.overallAssessment ?? null,
          },
          validatedIssues: req.issues,
          deterministicFindings: req.performance?.deterministicFindings ?? [],
          warnings: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({ client });

    // 1-4: JS-only, Network-only, Performance-only, Combined
    const jsOnly = await service.flushNow({
      errorSnapshot: makeJsSnapshot(),
    });
    expect(jsOnly?.summary.javascriptErrorCount).toBe(1);
    expect(sent[0]?.includeAi).toBe(false);

    const netOnly = await service.flushNow({
      networkSnapshot: makeNetSnapshot(),
    });
    expect(netOnly?.summary.failedNetworkCount).toBe(1);
    expect(sent[1]?.networkRequests[0]?.url).not.toContain("auth=secret");

    const perfOnly = await service.flushNow({
      performanceSnapshot: makePerfSnapshot(),
    });
    expect(perfOnly?.summary.performanceFindingCount).toBeGreaterThanOrEqual(1);
    expect(
      sent[2]?.performance?.measurements.coreWebVitals.inp.value
    ).toBeNull();

    const combinedOptIn = await service.flushNow({
      errorSnapshot: makeJsSnapshot(),
      networkSnapshot: makeNetSnapshot(),
      performanceSnapshot: makePerfSnapshot(),
      includeAi: true,
    });
    expect(combinedOptIn?.summary.issueCount).toBe(2);
    expect(combinedOptIn?.aiEnrichment?.status).toBe("unavailable");
    expect(combinedOptIn?.aiEnrichment?.reasonCode).toBe(
      "provider-not-configured"
    );
    expect(combinedOptIn?.aiEnrichment?.deterministicStatus).toBe("completed");
    service.dispose();
  });

  it("keeps Overview local diagnostics operational when backend is unavailable and displays both deterministic and AI statuses cleanly", async () => {
    const offlineClient = createApiClient({
      fetchFn: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const service = createUnifiedAnalysisService({ client: offlineClient });

    const errorSnapshot = makeJsSnapshot();
    const networkSnapshot = makeNetSnapshot();
    const result = await service.flushNow({ errorSnapshot, networkSnapshot });
    expect(result).toBeNull();
    expect(service.getStatus().state).toBe("unavailable");

    const unifiedState: UnifiedAnalysisState = service.getState();
    const onRefresh = vi.fn();

    render(
      createElement(Overview, {
        errorSnapshot,
        networkSnapshot,
        unifiedAnalysis: unifiedState,
        onRefreshUnifiedAnalysis: onRefresh,
        includeAi: false,
        onToggleIncludeAi: vi.fn(),
      })
    );

    expect(screen.getByText("Backend: Offline")).toBeTruthy();
    expect(
      screen.getByText(/Local rule-based diagnostics below remain active/i)
    ).toBeTruthy();

    // Local issue row remains interactive
    const jsRow = screen.getByRole("row", { name: /Cannot read properties of null/i });
    fireEvent.click(jsRow);
    expect(screen.getByRole("button", { name: "Close issue details" })).toBeTruthy();

    service.dispose();
  });
});
