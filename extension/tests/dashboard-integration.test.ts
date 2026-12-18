import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IssueDetailsPanel } from "../src/dashboard/components/IssueDetailsPanel.tsx";
import { IssueTable } from "../src/dashboard/components/IssueTable.tsx";
import { Errors } from "../src/dashboard/pages/Errors.tsx";
import { Network } from "../src/dashboard/pages/Network.tsx";
import { Overview } from "../src/dashboard/pages/Overview.tsx";
import {
  deriveUnifiedIssues,
  filterAndSortUnifiedIssues,
  getIssueSelectionKey,
  mapUnifiedIssueToIssueItem,
  resolveSelectedIssue,
} from "../src/dashboard/utils/issue-presentation.ts";
import type {
  ErrorCollectorSnapshot,
  JavaScriptErrorRecord,
  NetworkCollectorSnapshot,
  NetworkRequest,
  UnifiedAnalysisState,
} from "../src/shared/types.ts";

afterEach(() => {
  cleanup();
});

function makeErrorRecord(
  overrides: Partial<JavaScriptErrorRecord> = {}
): JavaScriptErrorRecord {
  return {
    id: "err-1",
    fingerprint: "fp-err-1",
    message: "Cannot read properties of undefined (reading 'profile')",
    errorType: "TypeError",
    source: "uncaught-error",
    filename: "https://app.example.com/main.js",
    lineNumber: 42,
    columnNumber: 8,
    stack: "TypeError: Cannot read properties of undefined\n    at main.js:42:8",
    timestamp: 1700000001000,
    lastSeenAt: 1700000005000,
    occurrenceCount: 4,
    severity: "High",
    status: "Pending",
    ...overrides,
  };
}

function makeNetworkRequest(
  overrides: Partial<NetworkRequest> = {}
): NetworkRequest {
  return {
    id: "net-1",
    url: "https://api.example.com/orders",
    method: "POST",
    statusCode: 500,
    statusText: "Internal Server Error",
    resourceType: "fetch",
    duration: 45,
    timestamp: 1700000002000,
    success: false,
    hasStatusCode: true,
    confirmedFailure: false,
    ...overrides,
  };
}

describe("Stage 5.7 + interactive JS/Network DOM integration (jsdom)", () => {
  it("renders Overview with JS and Network issues, filters categories, and opens interactive IssueDetailsPanel", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeErrorRecord()],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        makeNetworkRequest({ id: "net-500-1", timestamp: 1700000002000 }),
        makeNetworkRequest({ id: "net-500-2", timestamp: 1700000003000 }),
        makeNetworkRequest({
          id: "net-404",
          url: "https://api.example.com/missing",
          method: "GET",
          statusCode: 404,
          statusText: "Not Found",
          timestamp: 1700000004000,
        }),
      ],
    };

    render(createElement(Overview, { errorSnapshot, networkSnapshot }));

    expect(screen.getByText("Total Issues")).toBeTruthy();
    expect(screen.getByText("JavaScript Errors")).toBeTruthy();
    expect(screen.getByText("Network Issues")).toBeTruthy();
    expect(screen.getByText("4x")).toBeTruthy();
    expect(screen.getByText("2x")).toBeTruthy();

    // Select an issue row in Overview -> IssueDetailsPanel renders with full details
    const http500Buttons = screen.getAllByText(/HTTP 500 Server Error/i);
    fireEvent.click(http500Buttons[0]!);
    expect(
      screen.getByRole("button", { name: "Close issue details" })
    ).toBeTruthy();
    expect(screen.getByText("Verification Steps")).toBeTruthy();

    // Filter unified issue list by JavaScript source pill
    const sourceGroup = screen.getByRole("group", {
      name: "Filter by issue source",
    });
    const jsPill = Array.from(sourceGroup.querySelectorAll("button")).find(
      (btn) => btn.textContent === "JavaScript"
    )!;
    fireEvent.click(jsPill);
    expect(jsPill.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByText(/TypeError/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("1 of 3 issues")).toBeTruthy();
  });

  it("renders Errors and Network monitoring interfaces interactively with expandable cards and details", () => {
    const onClearErrors = vi.fn();
    const { rerender } = render(
      createElement(Errors, {
        errorSnapshot: { state: "active", errors: [makeErrorRecord()] },
        onClearErrors,
      })
    );

    expect(screen.getByText(/Occurrences:/i)).toBeTruthy();
    expect(screen.getByText(/First seen:/i)).toBeTruthy();

    // Toggle stack trace expand/collapse in Errors page (starts collapsed -> expands -> collapses)
    const expandBtn = document.querySelector<HTMLButtonElement>(
      ".dl-error-expand-btn"
    )!;
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".dl-error-stack-panel")).toBeNull();
    fireEvent.click(expandBtn);
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".dl-error-stack")?.textContent).toContain(
      "at main.js:42:8"
    );
    fireEvent.click(expandBtn);
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".dl-error-stack-panel")).toBeNull();

    // Render Network page cleanly and confirm failed request issue details work
    const onClearRequests = vi.fn();
    rerender(
      createElement(Network, {
        networkSnapshot: {
          state: "active",
          requests: [
            makeNetworkRequest({ id: "n-1" }),
            makeNetworkRequest({ id: "n-2" }),
          ],
        },
        onClearRequests,
      })
    );

    expect(screen.getByText(/1 issue/i)).toBeTruthy();
    expect(screen.getAllByText(/https:\/\/api\.example\.com\/orders/i).length).toBeGreaterThanOrEqual(1);
  });

  it("renders full IssueDetailsPanel fields for both JS and Network issues", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeErrorRecord()],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        makeNetworkRequest({
          id: "net-404",
          url: "https://api.example.com/missing",
          method: "GET",
          statusCode: 404,
          statusText: "Not Found",
        }),
      ],
    };

    const unified = deriveUnifiedIssues(errorSnapshot, networkSnapshot);
    const jsIssue = unified.find((item) => item.source === "javascript")!;
    const netIssue = unified.find((item) => item.source === "network")!;

    const { rerender } = render(
      createElement(IssueDetailsPanel, { issue: jsIssue, onClose: () => {} })
    );
    expect(
      screen.getByText("https://app.example.com/main.js:42:8")
    ).toBeTruthy();
    expect(screen.getByText("Stack Trace")).toBeTruthy();
    expect(screen.getByText("Possible Causes")).toBeTruthy();

    rerender(
      createElement(IssueDetailsPanel, { issue: netIssue, onClose: () => {} })
    );
    expect(screen.getByText("GET • HTTP 404 Not Found")).toBeTruthy();
    expect(screen.getByText("https://api.example.com/missing")).toBeTruthy();
  });

  it("keeps selected issue stable across new issues, duplicate updates, ring-buffer ID shifts, and re-sorting", () => {
    const initialErrors: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeErrorRecord({ id: "err-type", occurrenceCount: 1 })],
    };
    const initialNetwork: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        makeNetworkRequest({
          id: "net-1",
          url: "https://api.example.com/orders?retry=1",
          statusCode: 500,
          timestamp: 1000,
        }),
      ],
    };

    const initialUnified = deriveUnifiedIssues(initialErrors, initialNetwork);
    const targetNetIssue = initialUnified.find(
      (issue) => issue.source === "network"
    )!;
    const selectedKey = getIssueSelectionKey(targetNetIssue);
    expect(selectedKey).toBe(targetNetIssue.fingerprint);

    const updatedNetwork: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        makeNetworkRequest({
          id: "net-2",
          url: "https://api.example.com/orders?retry=2",
          statusCode: 500,
          timestamp: 2000,
        }),
        makeNetworkRequest({
          id: "net-3",
          url: "https://api.example.com/orders?retry=3",
          statusCode: 500,
          timestamp: 3000,
        }),
        makeNetworkRequest({
          id: "net-404",
          url: "https://api.example.com/other",
          method: "GET",
          statusCode: 404,
          statusText: "Not Found",
          timestamp: 4000,
        }),
      ],
    };

    const updatedUnified = deriveUnifiedIssues(initialErrors, updatedNetwork);
    const resolved = resolveSelectedIssue(updatedUnified, selectedKey);
    expect(resolved?.id).toBe("net-issue-net-2");
    expect(resolved?.occurrenceCount).toBe(2);

    const resorted = filterAndSortUnifiedIssues(updatedUnified, {
      searchQuery: "",
      source: "all",
      severity: "all",
      sortBy: "recent",
    });

    const { rerender } = render(
      createElement(IssueTable, {
        issues: resorted.map(mapUnifiedIssueToIssueItem),
        selectedIssueId: selectedKey,
        onSelectIssue: () => {},
      })
    );
    expect(document.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);

    const jsOnly = filterAndSortUnifiedIssues(updatedUnified, {
      searchQuery: "",
      source: "javascript",
      severity: "all",
      sortBy: "priority",
    });
    rerender(
      createElement(IssueTable, {
        issues: jsOnly.map(mapUnifiedIssueToIssueItem),
        selectedIssueId: selectedKey,
        onSelectIssue: () => {},
      })
    );
    expect(document.querySelectorAll('[aria-selected="true"]')).toHaveLength(0);
  });

  it("renders subtle backend sync status on Errors page without interrupting local capture or claiming unconfirmed sync", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeErrorRecord()],
    };

    const { rerender } = render(
      createElement(Errors, {
        errorSnapshot,
        onClearErrors: vi.fn(),
        backendSyncStatus: {
          state: "unavailable",
          submittedCount: 0,
          pendingCount: 1,
          errorMessage: "Unable to reach DevLens backend",
        },
      })
    );

    // Local error record still renders properly while backend is offline
    expect(
      screen.getByText("Cannot read properties of undefined (reading 'profile')")
    ).toBeTruthy();
    expect(screen.getByText("Backend: Offline")).toBeTruthy();
    expect(screen.queryByText(/Backend: Confirmed/)).toBeNull();

    // Confirmed status appears only after backend acceptance
    rerender(
      createElement(Errors, {
        errorSnapshot,
        onClearErrors: vi.fn(),
        backendSyncStatus: {
          state: "synced",
          submittedCount: 1,
          pendingCount: 0,
          lastRequestId: "js-123",
          lastSyncedAt: 1700000009000,
        },
      })
    );
    expect(screen.getByText("Backend: Confirmed (1)")).toBeTruthy();
  });

  it("renders Network page with subtle backend sync status while preserving local analysis and filtering", () => {
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        makeNetworkRequest({
          id: "net-200",
          url: "https://api.example.com/ok",
          method: "GET",
          statusCode: 200,
          statusText: "OK",
          success: true,
          timestamp: 1700000001000,
        }),
        makeNetworkRequest({
          id: "net-404",
          url: "https://api.example.com/missing",
          method: "GET",
          statusCode: 404,
          statusText: "Not Found",
          success: false,
          timestamp: 1700000002000,
        }),
        makeNetworkRequest({
          id: "net-fail",
          url: "https://down.example.com/ping",
          method: "GET",
          statusCode: 0,
          statusText: "Failed",
          success: false,
          hasStatusCode: false,
          confirmedFailure: true,
          errorReason: "net::ERR_NAME_NOT_RESOLVED",
          timestamp: 1700000003000,
        }),
      ],
    };

    const { rerender } = render(
      createElement(Network, {
        networkSnapshot,
        onClearRequests: vi.fn(),
        backendSyncStatus: {
          state: "unavailable",
          submittedCount: 0,
          pendingCount: 3,
          errorMessage: "Unable to reach DevLens backend",
        },
      })
    );

    expect(screen.getByText("Backend: Offline")).toBeTruthy();
    expect(screen.queryByText(/Backend: Confirmed/)).toBeNull();
    expect(
      screen.getAllByText("https://api.example.com/missing").length
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.getAllByText("https://down.example.com/ping").length
    ).toBeGreaterThanOrEqual(2);

    rerender(
      createElement(Network, {
        networkSnapshot,
        onClearRequests: vi.fn(),
        backendSyncStatus: {
          state: "synced",
          submittedCount: 3,
          pendingCount: 0,
          lastRequestId: "net-999",
        },
      })
    );
    expect(screen.getByText("Backend: Confirmed (3)")).toBeTruthy();
  });

  it("Scenario 10: Overview displays returned UnifiedAnalysisResponse alongside local summary and AI-status disclaimer", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeErrorRecord()],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [
        makeNetworkRequest({
          id: "net-500",
          url: "https://api.example.com/checkout",
          method: "POST",
          statusCode: 500,
          statusText: "Internal Server Error",
          success: false,
        }),
      ],
    };

    const unifiedIssues = deriveUnifiedIssues(errorSnapshot, networkSnapshot);
    const unifiedAnalysis: UnifiedAnalysisState = {
      syncStatus: {
        state: "synced",
        submittedCount: 1,
        pendingCount: 0,
        lastRequestId: "unified-dom-1",
      },
      response: {
        contractVersion: "1.0.0",
        requestId: "unified-dom-1",
        generatedAt: 1_700_000_010_000,
        analysisMode: "local-first-validation",
        aiEnrichmentStatus: "not-configured",
        pageUrl: "https://app.example.com/checkout",
        explanationMode: "developer",
        summary: {
          issueCount: unifiedIssues.length,
          javascriptErrorCount: 1,
          networkRequestCount: 1,
          failedNetworkCount: 1,
          performanceFindingCount: 1,
          issueSeverityCounts: {
            critical: 0,
            high: unifiedIssues.length,
            medium: 0,
            low: 0,
          },
          overallPerformanceAssessment: "needs-attention",
        },
        validatedIssues: unifiedIssues,
        deterministicFindings: [
          {
            id: "cwv:lcp",
            category: "core-web-vitals",
            severity: "medium",
            priorityGroup: "improvement",
            metricOrResource: "LCP",
            observedValue: "2.85 s",
            title: "Largest Contentful Paint is 2.85 s",
            simpleExplanation: "Hero content took slightly longer than 2.5 s.",
            whyItMatters: "Slow hero rendering delays perceived responsiveness.",
            possibleCauses: ["Render-blocking script"],
            suggestedNextSteps: ["Defer non-critical scripts"],
            verificationSteps: ["Re-test LCP after script defer"],
            supportingEvidence: ["Observed LCP: 2.85 s (2850 ms)"],
            confidence: "high",
          },
        ],
        warnings: ["INP observation is awaiting user interaction."],
      },
    };

    const onRefreshUnifiedAnalysis = vi.fn();
    render(
      createElement(Overview, {
        errorSnapshot,
        networkSnapshot,
        unifiedAnalysis,
        onRefreshUnifiedAnalysis,
      })
    );

    expect(screen.getByText("Backend Unified Analysis")).toBeTruthy();
    expect(screen.getByText("Backend: Confirmed (1)")).toBeTruthy();
    expect(
      screen.getByText("AI enrichment: Not configured (deterministic rules)")
    ).toBeTruthy();
    expect(screen.getByText("Backend-Validated Issues (2)")).toBeTruthy();
    expect(screen.getByText("Backend Performance Findings (1)")).toBeTruthy();
    expect(
      screen.getByText("INP observation is awaiting user interaction.")
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Analyze Now" }));
    expect(onRefreshUnifiedAnalysis).toHaveBeenCalledTimes(1);
  });

  it("Scenario 11: keeps local Overview diagnostics and issue details operational when backend unified analysis is offline", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeErrorRecord()],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [],
    };
    const unifiedAnalysis: UnifiedAnalysisState = {
      syncStatus: {
        state: "unavailable",
        submittedCount: 0,
        pendingCount: 2,
        errorMessage: "Backend unavailable; showing local diagnostics.",
      },
      response: null,
    };

    render(
      createElement(Overview, {
        errorSnapshot,
        networkSnapshot,
        unifiedAnalysis,
      })
    );

    expect(screen.getByText("Backend: Offline")).toBeTruthy();
    expect(
      screen.getByText(
        "Backend unavailable; showing local diagnostics. Local rule-based diagnostics below remain active."
      )
    ).toBeTruthy();

    const localIssueRow = screen.getByRole("row", {
      name: /Cannot read properties of undefined/i,
    });
    fireEvent.click(localIssueRow);
    expect(
      screen.getByRole("button", { name: "Close issue details" })
    ).toBeTruthy();
  });

  it("renders user-controlled AI opt-in unchecked by default with privacy notice", () => {
    const onToggleIncludeAi = vi.fn();
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeErrorRecord()],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [],
    };
    const unifiedAnalysis: UnifiedAnalysisState = {
      syncStatus: { state: "idle", submittedCount: 0, pendingCount: 0 },
      response: null,
    };

    render(
      createElement(Overview, {
        errorSnapshot,
        networkSnapshot,
        unifiedAnalysis,
        includeAi: false,
        onToggleIncludeAi,
      })
    );

    const checkbox = screen.getByRole("checkbox", {
      name: /Include AI enrichment \(opt-in\)/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(
      screen.getByText(/permits sanitized, bounded debugging context/i)
    ).toBeTruthy();

    fireEvent.click(checkbox);
    expect(onToggleIncludeAi).toHaveBeenCalledWith(true);
  });

  it("Stage 8.4.5: keeps deterministic findings visible during AI loading/failure, deduplicates issues, and offers Retry AI", () => {
    const onRefreshUnifiedAnalysis = vi.fn();
    const errRec = makeErrorRecord();
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [errRec],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [],
    };
    const duplicatedIssue = {
      id: "err-1",
      fingerprint: "fp-err-1",
      source: "javascript" as const,
      category: "runtime-error" as const,
      title: "TypeError in main.js",
      message: "Cannot read properties of undefined (reading 'profile')",
      severity: "high" as const,
      timestamp: 1700000001000,
      firstSeen: 1700000001000,
      lastSeen: 1700000005000,
      status: "open" as const,
      occurrenceCount: 4,
    };

    const failedAiState: UnifiedAnalysisState = {
      syncStatus: {
        state: "synced",
        submittedCount: 1,
        pendingCount: 0,
      },
      response: {
        contractVersion: "1.0.0",
        requestId: "req-fail-fallback",
        generatedAt: 1700000010000,
        analysisMode: "local-first-validation",
        aiEnrichmentStatus: "failed",
        aiEnrichment: {
          deterministicStatus: "completed",
          status: "failed",
          reasonCode: "graph-timeout",
          optedIn: true,
          providerConfigured: false,
          sanitizedContextApplied: true,
          retryable: true,
          message:
            "AI workflow timed out before completion; local deterministic results remain intact.",
        },
        pageUrl: "https://app.example.com/checkout",
        explanationMode: "developer",
        summary: {
          issueCount: 1,
          javascriptErrorCount: 1,
          networkRequestCount: 0,
          failedNetworkCount: 0,
          performanceFindingCount: 0,
          issueSeverityCounts: { critical: 0, high: 1, medium: 0, low: 0 },
          overallPerformanceAssessment: null,
        },
        validatedIssues: [duplicatedIssue, duplicatedIssue],
        deterministicFindings: [],
        warnings: [],
      },
    };

    render(
      createElement(Overview, {
        errorSnapshot,
        networkSnapshot,
        unifiedAnalysis: failedAiState,
        includeAi: true,
        onToggleIncludeAi: vi.fn(),
        onRefreshUnifiedAnalysis,
      })
    );

    expect(
      screen.getByText(/AI workflow timed out before completion/i)
    ).toBeTruthy();
    expect(screen.getByText(/\[graph-timeout\]/i)).toBeTruthy();
    // Deterministic findings stay rendered cleanly and deduplicated
    expect(screen.getAllByText(/TypeError in main\.js \(4x\)/i)).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry AI" }));
    expect(onRefreshUnifiedAnalysis).toHaveBeenCalledTimes(1);
  });

  it("Stage 8.4.5: renders clear loading status when syncing with AI opt-in enabled", () => {
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeErrorRecord()],
    };
    const loadingState: UnifiedAnalysisState = {
      syncStatus: {
        state: "syncing",
        submittedCount: 0,
        pendingCount: 1,
      },
      response: null,
    };

    render(
      createElement(Overview, {
        errorSnapshot,
        networkSnapshot: { state: "active", requests: [] },
        unifiedAnalysis: loadingState,
        includeAi: true,
        onToggleIncludeAi: vi.fn(),
        onRefreshUnifiedAnalysis: vi.fn(),
      })
    );

    expect(screen.getByText("Preparing sanitized AI context...")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Running AI..." }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
  });
});
