import { createElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createApiClient,
  parseUnifiedAnalysisResponse,
  type FetchLike,
} from "../src/services/api-client.ts";
import { createUnifiedAnalysisService } from "../src/services/unified-analysis.ts";
import { Assistant } from "../src/dashboard/pages/Assistant.tsx";
import { resolveAssistantStatus } from "../src/dashboard/utils/assistant-status.ts";
import type {
  ErrorCollectorSnapshot,
  JavaScriptErrorRecord,
  NetworkCollectorSnapshot,
  NetworkRequest,
  UnifiedAnalysisResponse,
  UnifiedAnalysisState,
} from "../src/shared/types.ts";

afterEach(() => {
  cleanup();
});

function makeJsError(overrides: Partial<JavaScriptErrorRecord> = {}): JavaScriptErrorRecord {
  return {
    id: "js-1",
    fingerprint: "fp-js-1",
    message: "Cannot read properties of null (reading 'total')",
    errorType: "TypeError",
    source: "uncaught-error",
    filename: "https://app.example.com/checkout.js",
    lineNumber: 42,
    columnNumber: 11,
    timestamp: 1_700_000_001_000,
    lastSeenAt: 1_700_000_005_000,
    occurrenceCount: 2,
    severity: "High",
    status: "Pending",
    ...overrides,
  };
}

function makeNetReq(overrides: Partial<NetworkRequest> = {}): NetworkRequest {
  return {
    id: "net-1",
    url: "https://api.example.com/orders",
    method: "POST",
    statusCode: 500,
    statusText: "Internal Server Error",
    resourceType: "fetch",
    duration: 210,
    timestamp: 1_700_000_002_000,
    success: false,
    hasStatusCode: true,
    confirmedFailure: true,
    ...overrides,
  };
}

function makeBackendResponse(
  overrides: Partial<UnifiedAnalysisResponse> = {}
): UnifiedAnalysisResponse {
  return {
    contractVersion: "1.0.0",
    requestId: "anl-101",
    generatedAt: 1_700_000_015_000,
    analysisMode: "local-first-validation",
    aiEnrichmentStatus: "successful",
    aiEnrichment: {
      deterministicStatus: "completed",
      status: "successful",
      reasonCode: null,
      optedIn: true,
      providerConfigured: true,
      sanitizedContextApplied: true,
      retryable: false,
      message: "Supervisor Agent generated structured multi-domain guidance.",
      contextMetadata: {
        redactedFieldsCount: 2,
        redactionCategories: ["bearer-token"],
        wasTruncated: false,
        serializedSizeBytes: 1420,
        maxTotalContextBytes: 32768,
      },
      executiveSummary:
        "Checkout hit a server 500 on POST /orders alongside a null-dereference TypeError in checkout.js.",
      beginnerExplanation:
        "When the checkout page tried to send your order, the server ran into an unexpected problem and the page script was caught off guard.",
      technicalExplanation:
        "POST /orders returned HTTP 500 (210ms) and checkout.js:42 threw TypeError reading 'total' from a null payload.",
      isPartial: false,
      hypotheses: [
        {
          relatedFindingIds: ["issue-js-1"],
          severity: "high",
          confidence: "medium",
          title: "Backend 500 precedes null read",
          confirmedFacts: ["POST /orders returned 500"],
          possibleCauses: ["Missing payload guard"],
          recommendedActions: ["Check backend /orders logs"],
          verificationSteps: ["Confirm 200 OK on /orders"],
        },
      ],
      warnings: ["Server stack traces were not captured by browser telemetry."],
    },
    pageUrl: "https://app.example.com/checkout",
    explanationMode: "developer",
    summary: {
      issueCount: 2,
      javascriptErrorCount: 1,
      networkRequestCount: 1,
      failedNetworkCount: 1,
      performanceFindingCount: 0,
      issueSeverityCounts: {
        critical: 0,
        high: 2,
        medium: 0,
        low: 0,
      },
      overallPerformanceAssessment: null,
    },
    validatedIssues: [
      {
        id: "issue-js-1",
        fingerprint: "fp-js-1",
        source: "javascript",
        category: "runtime-error",
        title: "TypeError in checkout.js",
        message: "Cannot read properties of null (reading 'total')",
        severity: "high",
        timestamp: 1_700_000_001_000,
        firstSeen: 1_700_000_001_000,
        lastSeen: 1_700_000_005_000,
        status: "open",
        occurrenceCount: 2,
      },
    ],
    deterministicFindings: [],
    warnings: [],
    ...overrides,
  };
}

describe("Stage 8.7.1 — AI Assistant dashboard explanations", () => {
  it("1. displays overall debugging summary, beginner explanation, technical explanation, and completed status without premature cards", () => {
    const state: UnifiedAnalysisState = {
      syncStatus: {
        state: "synced",
        submittedCount: 1,
        pendingCount: 0,
      },
      response: makeBackendResponse(),
    };

    render(
      createElement(Assistant, {
        unifiedAnalysis: state,
        includeAi: true,
        onToggleIncludeAi: vi.fn(),
        onRefreshUnifiedAnalysis: vi.fn(),
      })
    );

    expect(screen.getByText("AI analysis completed")).toBeTruthy();
    expect(screen.getByText("Overall debugging summary")).toBeTruthy();
    expect(
      screen.getByText(/Checkout hit a server 500 on POST \/orders/i)
    ).toBeTruthy();
    expect(screen.getByText("Beginner-friendly explanation")).toBeTruthy();
    expect(
      screen.getByText(/tried to send your order, the server ran into an unexpected problem/i)
    ).toBeTruthy();
    expect(screen.getByText("Technical explanation")).toBeTruthy();
    expect(
      screen.getByText(/POST \/orders returned HTTP 500 \(210ms\)/i)
    ).toBeTruthy();
    expect(screen.getByText(/2 redacted fields/i)).toBeTruthy();

    // Stage 8.7.1 + 8.7.2 + 8.7.3: hypotheses, evidence, recommendations, and verification checklist all render
    expect(
      screen.getByRole("heading", { name: "Backend 500 precedes null read" })
    ).toBeTruthy();
    expect(screen.getAllByText("Check backend /orders logs").length).toBeGreaterThan(0);
    expect(screen.getByText("Confirm 200 OK on /orders")).toBeTruthy();
  });

  it("2. clearly displays AI disabled state and deterministic-only status while wiring opt-in toggle", () => {
    const onToggleIncludeAi = vi.fn();
    const state: UnifiedAnalysisState = {
      syncStatus: {
        state: "synced",
        submittedCount: 1,
        pendingCount: 0,
      },
      response: makeBackendResponse({
        aiEnrichmentStatus: "not-configured",
        aiEnrichment: {
          deterministicStatus: "completed",
          status: "disabled",
          reasonCode: "disabled",
          optedIn: false,
          providerConfigured: false,
          sanitizedContextApplied: false,
          message:
            "AI enrichment is disabled (includeAi=false); returning local deterministic analysis only.",
          executiveSummary: null,
          beginnerExplanation: null,
          technicalExplanation: null,
          hypotheses: [],
          warnings: [],
        },
      }),
    };

    render(
      createElement(Assistant, {
        unifiedAnalysis: state,
        includeAi: false,
        onToggleIncludeAi,
      })
    );

    expect(screen.getByText("AI analysis disabled")).toBeTruthy();
    expect(screen.getByText("Deterministic-only analysis")).toBeTruthy();
    expect(screen.queryByText("Overall debugging summary")).toBeNull();
    expect(screen.getByText("TypeError in checkout.js (2x)")).toBeTruthy();

    const toggle = screen.getByLabelText(/Include AI enrichment/i) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(onToggleIncludeAi).toHaveBeenCalledWith(true);
  });

  it("3. displays AI unavailable state while preserving deterministic issues", () => {
    const state: UnifiedAnalysisState = {
      syncStatus: {
        state: "unavailable",
        submittedCount: 1,
        pendingCount: 0,
        errorMessage: "Gemini provider is not configured.",
      },
      response: makeBackendResponse({
        aiEnrichmentStatus: "unavailable",
        aiEnrichment: {
          deterministicStatus: "completed",
          status: "unavailable",
          reasonCode: "provider-not-configured",
          optedIn: true,
          providerConfigured: false,
          sanitizedContextApplied: true,
          message: "External Gemini provider is not configured.",
          executiveSummary: null,
          hypotheses: [],
          warnings: [],
        },
      }),
    };

    render(
      createElement(Assistant, {
        unifiedAnalysis: state,
        includeAi: true,
        onRefreshUnifiedAnalysis: vi.fn(),
      })
    );

    expect(screen.getByText("AI analysis unavailable")).toBeTruthy();
    expect(screen.getByText("Deterministic-only analysis")).toBeTruthy();
    expect(screen.getByText("provider-not-configured")).toBeTruthy();
    expect(screen.getByText("TypeError in checkout.js (2x)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry AI" })).toBeTruthy();
  });

  it("4. distinguishes partial AI analysis when specialist gaps or partial fields occur", () => {
    const state: UnifiedAnalysisState = {
      syncStatus: {
        state: "synced",
        submittedCount: 1,
        pendingCount: 0,
      },
      response: makeBackendResponse({
        aiEnrichment: {
          ...makeBackendResponse().aiEnrichment!,
          isPartial: true,
          technicalExplanation: null,
        },
      }),
    };

    render(
      createElement(Assistant, {
        unifiedAnalysis: state,
        includeAi: true,
      })
    );

    expect(screen.getByText("Partial AI analysis")).toBeTruthy();
    expect(screen.getByText("Overall debugging summary")).toBeTruthy();
    expect(
      screen.getByText(/Technical explanation was not returned for this response/i)
    ).toBeTruthy();
  });

  it("5. handles missing optional fields in parseUnifiedAnalysisResponse and UI safely", () => {
    const rawMinimal = {
      contractVersion: "1.0.0",
      requestId: "anl-min",
      generatedAt: 1_700_000_020_000,
      analysisMode: "local-first-validation",
      aiEnrichmentStatus: "successful",
      aiEnrichment: {
        status: "successful",
        optedIn: true,
        providerConfigured: true,
        sanitizedContextApplied: true,
        message: "Completed",
        executiveSummary: "Minimal summary from backend.",
      },
      pageUrl: "https://app.example.com",
      explanationMode: "developer",
      summary: {
        issueCount: 0,
        javascriptErrorCount: 0,
        networkRequestCount: 0,
        failedNetworkCount: 0,
        performanceFindingCount: 0,
        issueSeverityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
        overallPerformanceAssessment: null,
      },
    };

    const parsed = parseUnifiedAnalysisResponse(rawMinimal);
    expect(parsed).not.toBeNull();
    expect(parsed?.aiEnrichment?.beginnerExplanation).toBeNull();
    expect(parsed?.aiEnrichment?.technicalExplanation).toBeNull();
    expect(parsed?.aiEnrichment?.isPartial).toBe(false);

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: parsed,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("Partial AI analysis")).toBeTruthy();
    expect(screen.getByText("Minimal summary from backend.")).toBeTruthy();
    expect(
      screen.getByText(/Beginner-friendly explanation was not returned/i)
    ).toBeTruthy();

    // Deterministic-only classification helper check when aiEnrichment is null
    const detOnly = resolveAssistantStatus({
      includeAi: true,
      syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
      response: makeBackendResponse({ aiEnrichment: null }),
      hasLocalTelemetry: true,
    });
    expect(detOnly.category).toBe("deterministic-only");
    expect(detOnly.label).toBe("Deterministic-only analysis");
  });

  it("6 & 8. handles backend error and offline deterministic fallback preserving local issues", () => {
    const onRefresh = vi.fn();
    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeJsError()],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [makeNetReq()],
    };

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: {
            state: "error",
            submittedCount: 0,
            pendingCount: 2,
            errorMessage: "Unified backend analysis timed out.",
          },
          response: null,
        },
        includeAi: true,
        onRefreshUnifiedAnalysis: onRefresh,
        errorSnapshot,
        networkSnapshot,
      })
    );

    expect(screen.getByText("AI analysis unavailable")).toBeTruthy();
    expect(screen.getByText("Deterministic-only analysis")).toBeTruthy();
    expect(screen.getByText(/Unified backend analysis timed out/i)).toBeTruthy();
    expect(screen.getByText(/Type\s*Error \(2x\)/i)).toBeTruthy();
    expect(screen.getByText("HTTP 500 Server Error")).toBeTruthy();
    expect(screen.getByText("Local only")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry AI" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("7. prevents stale slower backend responses from overwriting newer analysis state", async () => {
    let resolveFirst!: (val: Response) => void;
    let callCount = 0;

    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (callCount === 1) {
        expect(body.includeAi).toBe(false);
        return await new Promise<Response>((res) => {
          resolveFirst = res;
        });
      }
      expect(body.includeAi).toBe(true);
      return new Response(
        JSON.stringify(makeBackendResponse({ requestId: "anl-newer-ai" })),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const client = createApiClient({
      baseUrl: "http://127.0.0.1:8000",
      fetchFn: fetchMock,
    });
    const service = createUnifiedAnalysisService({
      client,
      debounceMs: 1000,
    });

    const errorSnapshot: ErrorCollectorSnapshot = {
      state: "active",
      errors: [makeJsError()],
    };
    const networkSnapshot: NetworkCollectorSnapshot = {
      state: "active",
      requests: [],
    };

    // Trigger first slow request (includeAi=false)
    const firstPromise = service.flushNow({
      errorSnapshot,
      networkSnapshot,
      includeAi: false,
    });

    // Supersede immediately with newer telemetry/opt-in (includeAi=true)
    const secondPromise = service.flushNow({
      errorSnapshot,
      networkSnapshot,
      includeAi: true,
    });

    // Resolve the older stale request while second request takes over
    resolveFirst(
      new Response(
        JSON.stringify(
          makeBackendResponse({
            requestId: "anl-stale-old",
            aiEnrichmentStatus: "not-configured",
            aiEnrichment: {
              deterministicStatus: "completed",
              status: "disabled",
              reasonCode: "disabled",
              optedIn: false,
              providerConfigured: false,
              sanitizedContextApplied: false,
              message: "Stale disabled response",
            },
          })
        ),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const firstResult = await firstPromise;
    const secondResult = await secondPromise;

    expect(firstResult).toBeNull();
    expect(secondResult?.requestId).toBe("anl-newer-ai");
    expect(service.getState().response?.requestId).toBe("anl-newer-ai");
    expect(service.getState().response?.aiEnrichment?.status).toBe("successful");
    service.dispose();
  });

  it("9 & 10. renders accessible responsive structure and preserves layout CSS rules", () => {
    const { container } = render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: makeBackendResponse(),
        },
        includeAi: true,
        onToggleIncludeAi: vi.fn(),
        onRefreshUnifiedAnalysis: vi.fn(),
      })
    );

    expect(container.querySelector('[data-testid="ai-assistant-view"]')).not.toBeNull();
    expect(container.querySelector(".dl-assistant-explanations-grid")).not.toBeNull();
    expect(screen.getByRole("region", { name: "AI debugging explanations" })).toBeTruthy();
    expect(screen.getByRole("status", { name: "AI analysis status" })).toBeTruthy();

    const css = readFileSync(
      resolve(process.cwd(), "src/dashboard/dashboard.css"),
      "utf-8"
    );
    expect(css).toContain(".dl-assistant-explanations-grid");
    expect(css).toContain("@media (max-width: 820px)");
  });
});


describe("Stage 8.7.2 — Root-Cause Hypotheses and Evidence Presentation", () => {
  it("1. renders a single hypothesis framed as a possible cause with domain, qualitative confidence, uncertainty, and limitations", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        hypotheses: [
          {
            relatedFindingIds: ["issue-js-1"],
            severity: "high",
            confidence: "medium",
            confidenceLabel: "medium",
            title: "Null checkout response payload dereferenced without guard",
            domains: ["javascript"],
            confirmedFacts: ["checkout.js:42 threw TypeError reading 'total'"],
            possibleCauses: [
              "checkout.js may read response.data.total even when the error handler receives an empty body.",
            ],
            uncertaintyNotes: [
              "Whether response.json() returned null or an error envelope was not captured in frontend logs.",
            ],
            limitations: [
              "Server implementation of error response serialization was outside browser telemetry.",
            ],
            supportingEvidenceItems: [
              {
                source: "javascript-analyst",
                sourceType: "javascript-error",
                domain: "javascript",
                observedFinding:
                  "TypeError: Cannot read properties of null (reading 'total') at checkout.js:42",
                associatedIssueId: "issue-js-1",
                relationship:
                  "Stack frame matches the null property dereference described in this hypothesis.",
              },
            ],
            recommendedActions: ["Add null check in checkout.js"],
            verificationSteps: ["Reload checkout with 500 response"],
          },
        ],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(
      screen.getByText("Root-Cause Hypotheses & Supporting Evidence")
    ).toBeTruthy();
    expect(screen.getByText("Possible Cause (Hypothesis)")).toBeTruthy();
    expect(
      screen.getByText(/Hypotheses represent possible causes inferred from sanitized evidence/i)
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        name: "Null checkout response payload dereferenced without guard",
      })
    ).toBeTruthy();
    expect(screen.getByText("Confidence: Medium")).toBeTruthy();
    expect(screen.getAllByText("JavaScript").length).toBeGreaterThan(0);
    expect(screen.getByText("Unresolved Questions")).toBeTruthy();
    expect(screen.getByText(/Whether response\.json\(\) returned null/i)).toBeTruthy();
    expect(screen.getByText("Relevant Limitations")).toBeTruthy();
    expect(screen.getByText(/Server implementation of error response/i)).toBeTruthy();
    expect(screen.getAllByText("Add null check in checkout.js").length).toBeGreaterThan(0);
    expect(screen.getByText("Reload checkout with 500 response")).toBeTruthy();
  });

  it("2. renders multiple cross-domain hypotheses without conflating them", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        hypotheses: [
          {
            relatedFindingIds: ["issue-net-1"],
            severity: "high",
            confidence: "high",
            confidenceLabel: "high",
            title: "Upstream orders endpoint failure interrupts checkout submit",
            domains: ["network", "javascript"],
            confirmedFacts: ["POST /orders returned HTTP 500"],
            possibleCauses: ["Upstream order creation returned HTTP 500 and broke client handler."],
            supportingEvidenceItems: [],
            recommendedActions: [],
            verificationSteps: [],
          },
          {
            relatedFindingIds: ["perf-long-1"],
            severity: "medium",
            confidence: "low",
            confidenceLabel: "low",
            title: "Heavy checkout script parsing delays interaction readiness",
            domains: ["performance"],
            confirmedFacts: ["Observed 240ms long task during checkout render"],
            possibleCauses: ["Synchronous bundle execution blocks main thread before submit."],
            supportingEvidenceItems: [],
            recommendedActions: [],
            verificationSteps: [],
          },
        ],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("2 Hypotheses")).toBeTruthy();
    expect(
      screen.getByText("Upstream orders endpoint failure interrupts checkout submit")
    ).toBeTruthy();
    expect(
      screen.getByText("Heavy checkout script parsing delays interaction readiness")
    ).toBeTruthy();
    expect(screen.getByText("Confidence: High")).toBeTruthy();
    expect(screen.getByText("Confidence: Low")).toBeTruthy();
  });

  it("3 & 4. presents supporting evidence from all 3 specialist analysts and the deterministic engine with expandable technical details", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        hypotheses: [
          {
            relatedFindingIds: ["issue-js-1", "perf-lcp-1"],
            severity: "high",
            confidence: "high",
            confidenceLabel: "high",
            title: "Slow blocking script and failed API call degrade checkout reliability",
            domains: ["javascript", "network", "performance"],
            confirmedFacts: [],
            possibleCauses: [
              "Blocking script execution plus failed order API call together caused checkout errors.",
            ],
            supportingEvidenceItems: [
              {
                source: "javascript-analyst",
                sourceType: "javascript-error",
                domain: "javascript",
                observedFinding: "TypeError thrown in checkout.js line 42",
                associatedIssueId: "issue-js-1",
                relationship: "Uncaught error occurred right after order submit.",
              },
              {
                source: "network-analyst",
                sourceType: "network-request",
                domain: "network",
                observedFinding: "POST /orders returned HTTP 500 in 210ms",
                associatedIssueId: "net-req-1",
                relationship: "Failed API response coincides with client exception.",
              },
              {
                source: "performance-analyst",
                sourceType: "performance-metric",
                domain: "performance",
                observedFinding: "LCP measured at 4200ms and 190ms main-thread blocking",
                associatedIssueId: "cwv:lcp",
                relationship: "Extended script work delayed interactive feedback.",
              },
              {
                source: "deterministic-engine",
                sourceType: "performance-finding",
                domain: "performance",
                observedFinding: "Rule engine classified LCP as poor (> 4000ms threshold)",
                associatedIssueId: "perf-finding-lcp",
                relationship: "Confirmed deterministic threshold violation supporting bottleneck.",
              },
            ],
            recommendedActions: [],
            verificationSteps: [],
          },
        ],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("4 items")).toBeTruthy();
    expect(screen.getByText("JavaScript Error Analyst")).toBeTruthy();
    expect(screen.getByText("Network Diagnosis Analyst")).toBeTruthy();
    expect(screen.getByText("Performance Analysis Analyst")).toBeTruthy();
    expect(screen.getByText("Deterministic Engine")).toBeTruthy();
    expect(screen.getByText("ID: issue-js-1")).toBeTruthy();
    expect(screen.getByText("ID: net-req-1")).toBeTruthy();
    expect(screen.getByText("ID: perf-finding-lcp")).toBeTruthy();
    expect(
      screen.getByText(/Uncaught error occurred right after order submit/i)
    ).toBeTruthy();

    // Expandable technical details drawer for clean inspection
    const toggleButtons = screen.getAllByRole("button", {
      name: /Technical details/i,
    });
    expect(toggleButtons.length).toBe(4);
    expect(toggleButtons[0].getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Origin Source")).toBeNull();

    fireEvent.click(toggleButtons[0]);
    expect(toggleButtons[0].getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Origin Source")).toBeTruthy();
    expect(screen.getByText("javascript-error")).toBeTruthy();
  });

  it("5 & 6. distinguishes missing evidence from counter-evidence and surfaces conflicting specialist hypotheses", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        hypotheses: [
          {
            relatedFindingIds: [],
            severity: "medium",
            confidence: "low",
            confidenceLabel: "insufficient-evidence",
            title: "CDN cache staleness may serve mismatched JS bundle",
            domains: ["network"],
            confirmedFacts: [],
            possibleCauses: [
              "Cached bundle assets could mismatch backend schema version, though headers were unavailable.",
            ],
            uncertaintyNotes: ["Cache-Control and ETag headers were not captured."],
            counterEvidenceNotes: [
              "Deterministic telemetry confirmed other static bundles returned 200 OK with current hash.",
            ],
            supportingEvidenceItems: [],
            recommendedActions: [],
            verificationSteps: [],
          },
        ],
        unresolvedIssues: [
          "Network Diagnosis Analyst attributed 500 strictly to backend error, while JS Analyst noted possible schema mismatch.",
        ],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("Confidence: Insufficient Evidence")).toBeTruthy();
    expect(screen.getByText(/Missing evidence:/i)).toBeTruthy();
    expect(
      screen.getByText(/Lack of supporting data does not confirm the cause or rule it out/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/Counter-Evidence \(Observations Disputing This Hypothesis\)/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/other static bundles returned 200 OK with current hash/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/Conflicting Hypotheses & Unresolved Questions/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/Network Diagnosis Analyst attributed 500 strictly to backend error/i)
    ).toBeTruthy();
  });

  it("7. handles missing confidence safely without inventing numeric percentages", () => {
    const rawMissingConfidence = {
      ...makeBackendResponse(),
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        hypotheses: [
          {
            relatedFindingIds: [],
            severity: "medium",
            title: "Intermittent promise rejection during hydration",
            confirmedFacts: ["Unhandled rejection logged once"],
            possibleCauses: ["Timing race between mount and auth state fetch."],
            recommendedActions: [],
            verificationSteps: [],
          },
        ],
      },
    };

    const parsed = parseUnifiedAnalysisResponse(rawMissingConfidence);
    expect(parsed?.aiEnrichment?.hypotheses?.[0]?.confidence).toBeNull();

    const { container } = render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: parsed,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("Confidence: Unavailable")).toBeTruthy();
    expect(screen.getByText("Domain unspecified")).toBeTruthy();
    expect(container.textContent).not.toMatch(/\d+%/);
  });

  it("8. renders partial AI responses cleanly alongside hypotheses", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        isPartial: true,
        technicalExplanation: null,
        hypotheses: [
          {
            relatedFindingIds: ["issue-js-1"],
            severity: "high",
            confidence: "medium",
            confidenceLabel: "medium",
            title: "Partial specialist result on checkout error",
            domains: ["javascript"],
            confirmedFacts: ["TypeError logged in checkout.js"],
            possibleCauses: ["Null response handling gap."],
            limitations: ["Network Diagnosis Analyst was skipped due to partial request."],
            supportingEvidenceItems: [],
            recommendedActions: [],
            verificationSteps: [],
          },
        ],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("Partial AI analysis")).toBeTruthy();
    expect(screen.getByText("Partial specialist result on checkout error")).toBeTruthy();
    expect(
      screen.getByText(/Network Diagnosis Analyst was skipped due to partial request/i)
    ).toBeTruthy();
  });

  it("9. handles empty hypothesis list honestly when AI enrichment succeeds with no hypotheses", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        hypotheses: [],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("0 Hypotheses")).toBeTruthy();
    expect(
      screen.getByText(/No root-cause hypotheses were returned for this AI response/i)
    ).toBeTruthy();
  });

  it("10 & 11. preserves responsive hypothesis/evidence CSS rules and Stage 8.7.1 explanations panel", () => {
    const { container } = render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: makeBackendResponse(),
        },
        includeAi: true,
      })
    );

    // Stage 8.7.1 regression check
    expect(screen.getByText("Overall debugging summary")).toBeTruthy();
    expect(screen.getByText("Beginner-friendly explanation")).toBeTruthy();
    expect(screen.getByText("Technical explanation")).toBeTruthy();
    expect(container.querySelector(".dl-hypothesis-card")).not.toBeNull();
    expect(container.querySelector(".dl-evidence-item")).not.toBeNull();

    const css = readFileSync(
      resolve(process.cwd(), "src/dashboard/dashboard.css"),
      "utf-8"
    );
    expect(css).toContain(".dl-hypothesis-card");
    expect(css).toContain(".dl-evidence-meta-grid");
    expect(css).toContain("@media (max-width: 640px)");
  });
});


describe("Stage 8.7.3 — Recommendations, Verification Cards & Evidence Attribution", () => {
  it("1 & 2. renders recommendation cards across multiple priorities without inventing missing priorities", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        recommendedActions: [
          {
            id: "rec-crit",
            title: "Fix server /orders exception",
            explanation: "Server HTTP 500 is interrupting order submission.",
            priority: "critical",
            relatedDomain: "network",
            relatedIssueIds: ["net-req-1"],
            supportingEvidenceRefs: [
              {
                source: "network-analyst",
                sourceType: "network-request",
                domain: "network",
                observedFinding: "POST /orders failed with HTTP 500",
                associatedIssueId: "net-req-1",
                relationship: "Direct evidence linking failure to /orders.",
              },
            ],
            debuggingAction: "Inspect backend server logs for /orders.",
            relatedHypothesisTitle: "Upstream HTTP 500 triggers null read",
            source: "supervisor-synthesis",
          },
          {
            id: "rec-high",
            title: "Guard null checkout payload",
            priority: "high",
            relatedDomain: "javascript",
            debuggingAction: "Check response body before reading .total.",
          },
          {
            id: "rec-med",
            title: "Defer secondary analytics script",
            priority: "medium",
            relatedDomain: "performance",
            debuggingAction: "Move non-critical script to async/defer.",
          },
          {
            id: "rec-none",
            title: "Document baseline payload schema",
            priority: null,
            relatedDomain: "cross-domain",
            debuggingAction: "Verify client schema expectations against API docs.",
          },
        ],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("Recommended Debugging Actions")).toBeTruthy();
    expect(screen.getByText("4 Recommendations")).toBeTruthy();
    expect(screen.getByText("Fix server /orders exception")).toBeTruthy();
    expect(screen.getByText("Priority: Critical")).toBeTruthy();
    expect(screen.getByText("Priority: High")).toBeTruthy();
    expect(screen.getByText("Priority: Medium")).toBeTruthy();
    expect(screen.getByText("Priority not specified")).toBeTruthy();
    expect(screen.getByText("Issue: net-req-1")).toBeTruthy();
    expect(screen.getByText("POST /orders failed with HTTP 500")).toBeTruthy();
    expect(screen.getByText("Inspect backend server logs for /orders.")).toBeTruthy();
  });

  it("3 & 4. renders verification steps with interactive presentation-only checkboxes", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        verificationSteps: [
          {
            id: "verif-1",
            whatToCheck: "Confirm POST /orders returns HTTP 2xx",
            howToCheck: "Submit checkout form while inspecting Chrome DevTools Network panel.",
            expectedObservation: "POST /orders completes with HTTP 200 or 201 JSON payload.",
            relatedHypothesisTitle: "Backend 500 precedes null read",
            relatedRecommendationTitle: "Fix server /orders exception",
            source: "supervisor-synthesis",
          },
        ],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("Verification Checklist")).toBeTruthy();
    expect(screen.getByText("1 Step")).toBeTruthy();
    expect(
      screen.getByText(/Checking an item does not mean DevLens independently verified the fix/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/Submit checkout form while inspecting Chrome DevTools Network panel/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/POST \/orders completes with HTTP 200 or 201 JSON payload/i)
    ).toBeTruthy();

    const checkbox = screen.getByRole("checkbox", {
      name: /Confirm POST \/orders returns HTTP 2xx/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(screen.queryByText(/Checked locally by you/i)).toBeNull();

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(
      screen.getByText(/Checked locally by you \(not independently verified by DevLens\)/i)
    ).toBeTruthy();

    // Deterministic baseline count stays intact
    expect(screen.getByText("TypeError in checkout.js (2x)")).toBeTruthy();
  });

  it("5 & 6. handles empty recommendations and empty verification steps honestly", () => {
    const response = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        hypotheses: [
          {
            relatedFindingIds: [],
            severity: "low",
            confidence: "low",
            title: "Minimal hypothesis without actions",
            confirmedFacts: [],
            possibleCauses: ["Inconclusive timing overlap."],
            recommendedActions: [],
            verificationSteps: [],
          },
        ],
        recommendedActions: [],
        verificationSteps: [],
      },
    });

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response,
        },
        includeAi: true,
      })
    );

    expect(screen.getByText("0 Recommendations")).toBeTruthy();
    expect(
      screen.getByText(/No AI debugging recommendations were returned for this response/i)
    ).toBeTruthy();
    expect(screen.getByText("0 Steps")).toBeTruthy();
    expect(
      screen.getByText(/No verification steps were returned for this response/i)
    ).toBeTruthy();
  });

  it("7, 8 & 9. avoids inferring Deterministic Engine for legacy confirmedFacts or missing source metadata", () => {
    const rawPayload = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        hypotheses: [
          {
            relatedFindingIds: ["issue-legacy-1"],
            severity: "medium",
            confidence: "medium",
            title: "Legacy hypothesis with confirmedFacts only",
            domains: ["javascript"],
            confirmedFacts: ["Legacy fact without structured supportingEvidenceItems"],
            possibleCauses: ["Null check omitted on response body."],
            recommendedActions: [],
            verificationSteps: [],
          },
          {
            relatedFindingIds: ["net-req-9"],
            severity: "medium",
            confidence: "medium",
            title: "Missing source metadata item",
            domains: ["network"],
            confirmedFacts: [],
            possibleCauses: ["Endpoint returned intermittent 502."],
            supportingEvidenceItems: [
              {
                // Intentionally cast raw payload missing `source`
                source: undefined as unknown as "source-not-specified",
                sourceType: "network-request",
                domain: "network",
                observedFinding: "POST /pay returned HTTP 502",
                associatedIssueId: "net-req-9",
                relationship: "Failed payment call.",
              },
            ],
            recommendedActions: [],
            verificationSteps: [],
          },
        ],
      },
    });

    const parsed = parseUnifiedAnalysisResponse(rawPayload);
    expect(parsed?.aiEnrichment?.hypotheses?.[1]?.supportingEvidenceItems?.[0]?.source).toBe(
      "source-not-specified"
    );

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: parsed,
        },
        includeAi: true,
      })
    );

    // Neither legacy confirmedFacts nor missing metadata may falsely say Deterministic Engine
    expect(screen.queryByText("Deterministic Engine")).toBeNull();
    expect(screen.getAllByText("Source not specified").length).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText("Legacy fact without structured supportingEvidenceItems")
    ).toBeTruthy();
  });

  it("10, 11, 12 & 13. renders specialist/supervisor counter-evidence distinctly from unresolved questions and shows honest empty state", () => {
    const withCounter = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        counterEvidenceNotes: [
          "Network Diagnosis Analyst: GET /health returned HTTP 200 OK, weakening global backend outage claims.",
        ],
        unresolvedIssues: [
          "JS Analyst and Network Analyst disagree on whether error originated in bundle or API.",
        ],
      },
    });

    const { rerender } = render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: withCounter,
        },
        includeAi: true,
      })
    );

    expect(
      screen.getByText(/Counter-Evidence \(Observations Weakening or Contradicting Hypotheses\)/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/GET \/health returned HTTP 200 OK/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/Conflicting Hypotheses & Unresolved Questions/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/disagree on whether error originated in bundle or API/i)
    ).toBeTruthy();

    // Now test explicit empty counter-evidence state
    const withoutCounter = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        counterEvidenceNotes: [],
        hypotheses: [
          {
            ...makeBackendResponse().aiEnrichment!.hypotheses![0],
            counterEvidenceNotes: [],
          },
        ],
      },
    });

    rerender(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: withoutCounter,
        },
        includeAi: true,
      })
    );

    expect(
      screen.getByText(/No counter-evidence identified from the available telemetry/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/Absence of counter-evidence does not prove any hypothesis is correct/i)
    ).toBeTruthy();
  });

  it("14, 15, 16 & 17. tolerates missing optional fields, skips invalid structured recommendation items, and stays backward-compatible", () => {
    const rawMixed = {
      ...makeBackendResponse(),
      aiEnrichment: {
        status: "successful",
        optedIn: true,
        providerConfigured: true,
        sanitizedContextApplied: true,
        message: "Completed",
        executiveSummary: "Backward-compatible summary.",
        hypotheses: [
          {
            relatedFindingIds: ["issue-js-1"],
            severity: "high",
            confidence: "medium",
            title: "Legacy hypothesis with embedded action string",
            confirmedFacts: ["TypeError in checkout.js"],
            possibleCauses: ["Missing null check."],
            recommendedActions: ["Add defensive null guard around payload.total"],
            verificationSteps: ["Re-test empty order response in DevTools"],
          },
        ],
        recommendedActions: [
          // Malformed object missing title & action should be dropped gracefully
          { priority: "urgent", explanation: 123 },
        ],
      },
    };

    const parsed = parseUnifiedAnalysisResponse(rawMixed);
    expect(parsed).not.toBeNull();
    expect(parsed?.aiEnrichment?.recommendedActions).toEqual([]);
    expect(parseUnifiedAnalysisResponse({ invalid: true })).toBeNull();

    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: parsed,
        },
        includeAi: true,
      })
    );

    // Falls back cleanly to legacy hypothesis recommendedActions without inventing priority
    expect(
      screen.getAllByText("Add defensive null guard around payload.total").length
    ).toBeGreaterThan(0);
    expect(screen.getByText("Priority not specified")).toBeTruthy();
    expect(
      screen.getByText("Re-test empty order response in DevTools")
    ).toBeTruthy();
  });
});


describe("Stage 8.7.4 — UI Reliability, Loading/Error States & Panel Code Splitting", () => {
  it("renders accessible AI loading indicator and preserves deterministic baseline during syncing", () => {
    render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: {
            state: "syncing",
            submittedCount: 1,
            pendingCount: 2,
          },
          response: null,
        },
        includeAi: true,
        onRefreshUnifiedAnalysis: vi.fn(),
        errorSnapshot: { state: "active", errors: [makeJsError()] },
        networkSnapshot: { state: "active", requests: [makeNetReq()] },
      })
    );

    expect(screen.getByText("Running AI analysis...")).toBeTruthy();
    expect(
      screen.getByText(/Sanitizing telemetry and awaiting AI specialist analysis/i)
    ).toBeTruthy();
    const analyzingButton = screen.getByRole("button", {
      name: /Analyzing AI\.\.\./i,
    }) as HTMLButtonElement;
    expect(analyzingButton.disabled).toBe(true);
    expect(analyzingButton.getAttribute("aria-busy")).toBe("true");
    // Deterministic findings stay visible while AI loads
    expect(screen.getByText(/Type\s*Error \(2x\)/i)).toBeTruthy();
    expect(screen.getByText("HTTP 500 Server Error")).toBeTruthy();
  });

  it("displays specialist processing statuses when returned and omits strip when absent", () => {
    const withSpecialists = makeBackendResponse({
      aiEnrichment: {
        ...makeBackendResponse().aiEnrichment!,
        isPartial: true,
        specialistStatuses: {
          javascript: "completed",
          network: "failed",
          performance: "skipped",
          supervisor: "completed",
        },
      },
    });

    const parsed = parseUnifiedAnalysisResponse(withSpecialists);
    expect(parsed?.aiEnrichment?.specialistStatuses).toEqual({
      javascript: "completed",
      network: "failed",
      performance: "skipped",
      supervisor: "completed",
    });

    const { rerender } = render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: parsed,
        },
        includeAi: true,
      })
    );

    const strip = screen.getByLabelText("Specialist processing status");
    expect(strip.textContent).toContain("JavaScript Analyst:");
    expect(strip.textContent).toContain("completed");
    expect(strip.textContent).toContain("Network Analyst:");
    expect(strip.textContent).toContain("failed");
    expect(strip.textContent).toContain("Performance Analyst:");
    expect(strip.textContent).toContain("skipped");
    expect(strip.textContent).toContain("Supervisor:");

    // Never invent specialist statuses when backend omits them
    rerender(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: makeBackendResponse(),
        },
        includeAi: true,
      })
    );
    expect(screen.queryByLabelText("Specialist processing status")).toBeNull();
  });

  it("surfaces backend connection failure chip and handles empty successful AI responses with Retry", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: {
            state: "error",
            submittedCount: 0,
            pendingCount: 1,
            errorMessage: "Failed to reach backend server.",
          },
          response: null,
        },
        includeAi: true,
        onRefreshUnifiedAnalysis: onRetry,
        errorSnapshot: { state: "active", errors: [makeJsError()] },
      })
    );

    expect(screen.getByText("Backend connection failure")).toBeTruthy();
    expect(screen.getByText(/Failed to reach backend server/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry AI" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Empty successful AI response notice
    const emptySuccessful = makeBackendResponse({
      aiEnrichment: {
        deterministicStatus: "completed",
        status: "successful",
        reasonCode: null,
        optedIn: true,
        providerConfigured: true,
        sanitizedContextApplied: true,
        retryable: false,
        message: "Completed with empty content",
        executiveSummary: null,
        beginnerExplanation: null,
        technicalExplanation: null,
        hypotheses: [],
        recommendedActions: [],
        verificationSteps: [],
        warnings: [],
      },
    });

    rerender(
      createElement(Assistant, {
        unifiedAnalysis: {
          syncStatus: { state: "synced", submittedCount: 1, pendingCount: 0 },
          response: emptySuccessful,
        },
        includeAi: true,
        onRefreshUnifiedAnalysis: onRetry,
      })
    );

    expect(screen.getByLabelText("Empty AI response")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry AI" })).toBeTruthy();
  });

  it("lazy-loads dashboard panels via React.lazy and Suspense without breaking navigation", async () => {
    const { default: App } = await import("../src/dashboard/App.tsx");
    render(createElement(App));

    // Initial Overview panel resolves via Suspense
    const overviewRegion = await screen.findByText(
      "Total Issues",
      {},
      { timeout: 5000 }
    );
    expect(overviewRegion).toBeTruthy();

    // Navigate to lazy-loaded AI Assistant panel via Sidebar
    fireEvent.click(screen.getByRole("button", { name: /AI Assistant/i }));
    const assistantView = await screen.findByTestId(
      "ai-assistant-view",
      {},
      { timeout: 5000 }
    );
    expect(assistantView).toBeTruthy();

    // Verify App.tsx source keeps panel-level lazy splitting intact
    const appSource = readFileSync(
      resolve(process.cwd(), "src/dashboard/App.tsx"),
      "utf-8"
    );
    expect(appSource).toContain("lazy(() =>");
    expect(appSource).toContain("<Suspense fallback=");
  });
});
