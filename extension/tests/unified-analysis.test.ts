import { afterEach, describe, expect, it, vi } from "vitest";
import { createPerformanceCollector } from "../src/collectors/performance-collector.ts";
import {
  ApiClientError,
  createApiClient,
  parseUnifiedAnalysisResponse,
  sendUnifiedAnalysis,
  type FetchLike,
} from "../src/services/api-client.ts";
import {
  buildUnifiedAnalysisPayload,
  createUnifiedAnalysisService,
  sanitizeIssueForBackend,
} from "../src/services/unified-analysis.ts";
import type {
  ErrorCollectorSnapshot,
  Issue,
  JavaScriptErrorRecord,
  NetworkCollectorSnapshot,
  NetworkRequest,
  RawPagePerformancePayload,
  UnifiedAnalysisRequest,
  UnifiedAnalysisResponse,
} from "../src/shared/types.ts";

function makeErrorRecord(
  overrides: Partial<JavaScriptErrorRecord> = {}
): JavaScriptErrorRecord {
  return {
    id: "err-1",
    fingerprint: "fp-typeerror-app",
    message: "Cannot read properties of undefined (reading 'total')",
    errorType: "TypeError",
    source: "uncaught-error",
    filename: "https://user:pass@app.example.com/static/app.js?token=abc#L4",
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

function makeNetworkRequest(
  overrides: Partial<NetworkRequest> = {}
): NetworkRequest {
  return {
    id: "net-1",
    url: "https://user:pass@api.example.com/v1/orders?auth=secret#frag",
    method: "POST",
    statusCode: 500,
    statusText: "Internal Server Error",
    resourceType: "fetch",
    duration: 240,
    timestamp: 1_700_000_002_000,
    success: false,
    hasStatusCode: true,
    confirmedFailure: true,
    ...overrides,
  };
}

function makeErrorSnapshot(
  errors: readonly JavaScriptErrorRecord[]
): ErrorCollectorSnapshot {
  return {
    state: "active",
    errors,
  };
}

function makeNetworkSnapshot(
  requests: readonly NetworkRequest[]
): NetworkCollectorSnapshot {
  return {
    state: "active",
    requests,
  };
}

function makePerfSnapshot(overrides: Partial<RawPagePerformancePayload> = {}) {
  const collector = createPerformanceCollector();
  collector.ingestPayload({
    sessionId: "sess-unified",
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
    lcp: { valueMs: 2850, isFinalized: true, candidateCount: 1 },
    inp: { valueMs: null, interactionCount: 0 },
    cls: { value: 0.04, shiftCount: 1, windowCount: 1 },
    longTasks: [],
    resources: [
      {
        url: "https://cdn.example.com/main.js?v=42",
        initiatorType: "script",
        startTimeMs: 30,
        durationMs: 145,
        transferSize: 28000,
        hasDetailedTiming: true,
        timestamp: 1_700_000_000_050,
      },
    ],
    timelineEvents: [],
    ...overrides,
  });
  return { ...collector.getSnapshot(), state: "active" as const };
}

function makeAcceptedUnifiedResponse(
  req: UnifiedAnalysisRequest,
  requestId = "unified-req-1"
): UnifiedAnalysisResponse {
  return {
    contractVersion: "1.0.0",
    requestId,
    generatedAt: req.capturedAt + 25,
    analysisMode: "local-first-validation",
    aiEnrichmentStatus: "not-configured",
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
  };
}

describe("Stage 7.4.5 — Unified Analysis Integration", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Scenario 1: builds and sends JavaScript-errors-only unified analysis with valid discriminator metadata", async () => {
    const received: UnifiedAnalysisRequest[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as UnifiedAnalysisRequest;
      received.push(parsed);
      return new Response(JSON.stringify(makeAcceptedUnifiedResponse(parsed)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({ client, debounceMs: 50 });

    service.queueTelemetry({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
    });

    const response = await service.flushNow();
    expect(response?.requestId).toBe("unified-req-1");
    expect(received).toHaveLength(1);
    const req = received[0];
    expect(req.pageUrl).toBe("https://app.example.com/static/app.js");
    expect(req.javascriptErrors).toHaveLength(1);
    expect(req.networkRequests).toHaveLength(0);
    expect(req.performance).toBeNull();
    expect(req.issues).toHaveLength(1);
    expect(req.issues[0]?.metadata?.kind).toBe("javascript");
    service.dispose();
  });

  it("Scenario 2: builds and sends Network-only unified analysis with sanitized URL and network discriminator", async () => {
    const received: UnifiedAnalysisRequest[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as UnifiedAnalysisRequest;
      received.push(parsed);
      return new Response(
        JSON.stringify(makeAcceptedUnifiedResponse(parsed, "unified-net")),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({ client, debounceMs: 50 });
    service.queueTelemetry({
      networkSnapshot: makeNetworkSnapshot([makeNetworkRequest()]),
    });

    const res = await service.flushNow();
    expect(res?.summary.failedNetworkCount).toBe(1);
    expect(received[0]?.pageUrl).toBe("https://api.example.com/v1/orders");
    expect(received[0]?.issues[0]?.metadata?.kind).toBe("network");
    service.dispose();
  });

  it("Scenario 3 & 6: sends Performance-only unified request preserving null unavailable INP and null longTask maxDurationMs", () => {
    const perfSnapshot = makePerfSnapshot();
    const payload = buildUnifiedAnalysisPayload({
      performanceSnapshot: perfSnapshot,
      capturedAt: 1_700_000_005_000,
    });

    expect(payload).not.toBeNull();
    expect(payload?.pageUrl).toBe("https://app.example.com/checkout");
    expect(payload?.issues).toEqual([]);
    expect(payload?.javascriptErrors).toEqual([]);
    expect(payload?.networkRequests).toEqual([]);
    expect(payload?.performance).not.toBeNull();
    expect(payload?.performance?.measurements.coreWebVitals.inp.value).toBeNull();
    expect(payload?.performance?.measurements.coreWebVitals.inp.rating).toBe(
      "unavailable"
    );
    expect(payload?.performance?.measurements.longTaskSummary.count).toBe(0);
    expect(
      payload?.performance?.measurements.longTaskSummary.maxDurationMs
    ).toBeNull();
    expect(payload?.performance?.measurements.longTaskSummary.rating).toBe(
      "good"
    );

    // When longtask API is unsupported, rating is marked unavailable (never coerced).
    const unsupportedLongTaskPayload = buildUnifiedAnalysisPayload({
      performanceSnapshot: makePerfSnapshot({
        supported: {
          lcp: true,
          inp: false,
          cls: true,
          longtask: false,
          resource: true,
          navigation: true,
          paint: true,
        },
      }),
      capturedAt: 1_700_000_006_000,
    });
    expect(
      unsupportedLongTaskPayload?.performance?.measurements.longTaskSummary
        .rating
    ).toBe("unavailable");
  });

  it("Scenario 4: combines JS, Network, and Performance snapshots cleanly and debounces duplicate bursts", async () => {
    vi.useFakeTimers();
    const received: UnifiedAnalysisRequest[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as UnifiedAnalysisRequest;
      received.push(parsed);
      return new Response(
        JSON.stringify(makeAcceptedUnifiedResponse(parsed, "unified-combo")),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({ client, debounceMs: 200 });

    const errorSnapshot = makeErrorSnapshot([makeErrorRecord()]);
    const networkSnapshot = makeNetworkSnapshot([makeNetworkRequest()]);
    const performanceSnapshot = makePerfSnapshot();

    service.queueTelemetry({ errorSnapshot });
    service.queueTelemetry({ errorSnapshot, networkSnapshot });
    service.queueTelemetry({
      errorSnapshot,
      networkSnapshot,
      performanceSnapshot,
    });

    await vi.advanceTimersByTimeAsync(250);

    expect(received).toHaveLength(1);
    expect(received[0]?.issues).toHaveLength(2);
    expect(received[0]?.javascriptErrors).toHaveLength(1);
    expect(received[0]?.networkRequests).toHaveLength(1);
    expect(received[0]?.performance).not.toBeNull();
    expect(service.getStatus().state).toBe("synced");

    // Re-queueing an identical snapshot does not produce another request.
    service.queueTelemetry({
      errorSnapshot,
      networkSnapshot,
      performanceSnapshot,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(received).toHaveLength(1);

    service.dispose();
  });

  it("Scenario 5: skips API transmission cleanly for empty snapshots", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({ client });

    const emptyPayload = buildUnifiedAnalysisPayload({
      errorSnapshot: makeErrorSnapshot([]),
      networkSnapshot: makeNetworkSnapshot([]),
    });
    expect(emptyPayload).toBeNull();

    service.queueTelemetry({
      errorSnapshot: makeErrorSnapshot([]),
      networkSnapshot: makeNetworkSnapshot([]),
    });
    const res = await service.flushNow();
    expect(res).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(service.getStatus().state).toBe("idle");
    service.dispose();
  });

  it("Scenario 7: strips mismatched metadata.kind during sanitization and handles HTTP 422 discriminator rejection safely without retrying loops", async () => {
    const mismatchedIssue: Issue = {
      id: "bad-meta",
      source: "javascript",
      category: "runtime-error",
      title: "Corrupted metadata issue",
      message: "Mismatch test",
      severity: "high",
      timestamp: 1_700_000_001_000,
      status: "open",
      occurrenceCount: 1,
      metadata: {
        kind: "network",
        requestId: "r-1",
        url: "https://example.com?token=abc",
        method: "GET",
        resourceType: "fetch",
      },
    };
    const sanitized = sanitizeIssueForBackend(mismatchedIssue);
    expect(sanitized.metadata).toBeUndefined();

    // Even if backend returns HTTP 422 union_tag_not_found, service handles it gracefully.
    let callCount = 0;
    const fetchMock: FetchLike = async () => {
      callCount += 1;
      return new Response(
        JSON.stringify({
          detail: [
            {
              type: "union_tag_not_found",
              loc: ["body", "issues", 0, "metadata"],
              msg: "Unable to extract tag using discriminator 'kind'",
            },
          ],
        }),
        { status: 422, statusText: "Unprocessable Entity" }
      );
    };

    vi.useFakeTimers();
    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({ client, debounceMs: 50 });

    service.queueTelemetry({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
    });
    await vi.advanceTimersByTimeAsync(100);

    expect(callCount).toBe(1);
    expect(service.getStatus().state).toBe("error");
    expect(service.getStatus().errorMessage).toContain("422");

    // Re-queueing the same rejected digest does not trigger retry loops.
    service.queueTelemetry({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(callCount).toBe(1);

    service.dispose();
  });

  it("Scenario 8: handles offline / backend unavailable cleanly with cooldown backoff and recovery", async () => {
    vi.useFakeTimers();
    let online = false;
    let calls = 0;
    const fetchMock: FetchLike = async (_input, init) => {
      calls += 1;
      if (!online) {
        throw new TypeError("Failed to fetch");
      }
      const parsed = JSON.parse(String(init?.body)) as UnifiedAnalysisRequest;
      return new Response(JSON.stringify(makeAcceptedUnifiedResponse(parsed)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({
      client,
      debounceMs: 50,
      unavailableCooldownMs: 10_000,
    });

    service.queueTelemetry({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1);
    expect(service.getStatus().state).toBe("unavailable");

    // During cooldown, new queued events wait instead of spamming.
    service.queueTelemetry({
      errorSnapshot: makeErrorSnapshot([
        makeErrorRecord(),
        makeErrorRecord({ id: "err-2", fingerprint: "fp-2", message: "Ref error" }),
      ]),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(1);

    // Backend comes back online -> manual flushNow bypasses cooldown and recovers.
    online = true;
    const recovered = await service.flushNow();
    expect(recovered?.requestId).toBe("unified-req-1");
    expect(service.getStatus().state).toBe("synced");
    service.dispose();
  });

  it("Scenario 9: distinguishes AbortError timeout and handles malformed JSON responses safely", async () => {
    const abortFetch: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          },
          { once: true }
        );
      });

    const client = createApiClient({ fetchFn: abortFetch, timeoutMs: 25 });
    const service = createUnifiedAnalysisService({ client });
    service.queueTelemetry({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
    });

    const timeoutResult = await service.flushNow();
    expect(timeoutResult).toBeNull();
    expect(service.getStatus().state).toBe("unavailable");
    expect(service.getStatus().errorMessage).toContain("timed out");
    service.dispose();

    // Direct API client check catches HTTP timeout kind cleanly.
    const req = buildUnifiedAnalysisPayload({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
      capturedAt: 1_700_000_005_000,
    })!;
    await expect(sendUnifiedAnalysis(req, client)).rejects.toMatchObject({
      kind: "timeout",
    } satisfies Partial<ApiClientError>);
  });

  it("normalizes missing optional arrays on UnifiedAnalysisResponse and rejects malformed shapes", () => {
    const partial = parseUnifiedAnalysisResponse({
      contractVersion: "1.0.0",
      requestId: "req-partial",
      generatedAt: 1_700_000_010_000,
      analysisMode: "local-first-validation",
      aiEnrichmentStatus: "not-configured",
      pageUrl: "https://app.example.com/",
      explanationMode: "developer",
      summary: {
        issueCount: 0,
        javascriptErrorCount: 0,
        networkRequestCount: 1,
        failedNetworkCount: 0,
        performanceFindingCount: 0,
        issueSeverityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
        overallPerformanceAssessment: null,
      },
    });
    expect(partial).not.toBeNull();
    expect(partial?.validatedIssues).toEqual([]);
    expect(partial?.deterministicFindings).toEqual([]);
    expect(partial?.warnings).toEqual([]);

    expect(parseUnifiedAnalysisResponse({ unexpected: true })).toBeNull();
  });

  it("ignores stale in-flight unified analysis responses after reset() and strips malformed URL credentials", async () => {
    const malformedPayload = buildUnifiedAnalysisPayload({
      errorSnapshot: makeErrorSnapshot([
        makeErrorRecord({
          filename: "https://admin:supersecret@invalid host/app.js?token=abc#L1",
        }),
      ]),
      capturedAt: 1_700_000_005_000,
    });
    expect(malformedPayload?.pageUrl).not.toContain("admin");
    expect(malformedPayload?.pageUrl).not.toContain("supersecret");
    expect(malformedPayload?.pageUrl).not.toContain("?");
    expect(malformedPayload?.pageUrl).not.toContain("#");

    let resolveInflight!: (res: Response) => void;
    const inflightFetch: FetchLike = () =>
      new Promise((resolve) => {
        resolveInflight = resolve;
      });
    const client = createApiClient({ fetchFn: inflightFetch });
    const service = createUnifiedAnalysisService({ client });
    service.queueTelemetry({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
    });

    const flushPromise = service.flushNow();
    service.reset();

    const dummyReq = malformedPayload!;
    resolveInflight(
      new Response(JSON.stringify(makeAcceptedUnifiedResponse(dummyReq, "stale")), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const flushRes = await flushPromise;
    expect(flushRes).toBeNull();
    expect(service.getState().syncStatus.state).toBe("idle");
    expect(service.getState().response).toBeNull();
    service.dispose();
  });

  it("Stage 8.4.3: defaults includeAi to false, permits explicit opt-in, and parses lifecycle AI responses", async () => {
    const defaultPayload = buildUnifiedAnalysisPayload({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
      capturedAt: 1_700_000_005_000,
    });
    expect(defaultPayload?.includeAi).toBe(false);

    const sentPayloads: UnifiedAnalysisRequest[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as UnifiedAnalysisRequest;
      sentPayloads.push(parsed);
      return new Response(
        JSON.stringify({
          ...makeAcceptedUnifiedResponse(parsed),
          aiEnrichmentStatus: parsed.includeAi ? "unavailable" : "not-configured",
          aiEnrichment: {
            status: parsed.includeAi ? "unavailable" : "disabled",
            optedIn: Boolean(parsed.includeAi),
            providerConfigured: false,
            sanitizedContextApplied: Boolean(parsed.includeAi),
            message: parsed.includeAi
              ? "Sanitized context prepared; AI provider not configured yet."
              : "AI enrichment disabled.",
            contextMetadata: parsed.includeAi
              ? {
                  redactedFieldsCount: 2,
                  redactionCategories: ["url-query-or-credentials"],
                  wasTruncated: false,
                  serializedSizeBytes: 512,
                  maxTotalContextBytes: 32768,
                }
              : null,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({ client, debounceMs: 50 });

    await service.flushNow({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
      capturedAt: 1_700_000_005_000,
    });
    expect(sentPayloads[0]?.includeAi).toBe(false);
    expect(service.getState().response?.aiEnrichment?.status).toBe("disabled");

    // Switching includeAi from false -> true triggers fresh analysis even on same telemetry
    await service.flushNow({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
      includeAi: true,
      capturedAt: 1_700_000_005_000,
    });
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[1]?.includeAi).toBe(true);
    expect(service.getState().response?.aiEnrichmentStatus).toBe("unavailable");
    expect(service.getState().response?.aiEnrichment?.sanitizedContextApplied).toBe(
      true
    );

    // parseUnifiedAnalysisResponse accepts disabled/pending/successful/unavailable/failed states
    for (const st of ["disabled", "pending", "successful", "unavailable", "failed"]) {
      const parsed = parseUnifiedAnalysisResponse({
        ...makeAcceptedUnifiedResponse(sentPayloads[0]!),
        aiEnrichmentStatus: st,
        aiEnrichment: {
          status: st,
          reasonCode:
            st === "failed"
              ? "graph-timeout"
              : st === "unavailable"
                ? "provider-not-configured"
                : null,
          optedIn: st !== "disabled",
          providerConfigured: st === "successful",
          sanitizedContextApplied: st !== "disabled",
          retryable: st === "failed",
          message: `Status ${st}`,
        },
      });
      expect(parsed?.aiEnrichment?.status).toBe(st);
      expect(parsed?.aiEnrichment?.deterministicStatus).toBe("completed");
    }

    service.dispose();
  });

  it("Stage 8.4.5: deduplicates concurrent flushNow retries and allows manual retry after failure", async () => {
    let calls = 0;
    let shouldFail = true;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const fetchMock: FetchLike = async (_input, init) => {
      calls += 1;
      const parsed = JSON.parse(String(init?.body)) as UnifiedAnalysisRequest;
      if (calls === 1) {
        await firstGate;
      }
      const status = shouldFail ? "failed" : "unavailable";
      return new Response(
        JSON.stringify({
          ...makeAcceptedUnifiedResponse(parsed),
          aiEnrichmentStatus: status,
          aiEnrichment: {
            deterministicStatus: "completed",
            status,
            reasonCode: shouldFail ? "graph-timeout" : "provider-not-configured",
            optedIn: true,
            providerConfigured: false,
            sanitizedContextApplied: true,
            retryable: shouldFail,
            message: shouldFail
              ? "AI workflow timed out; local deterministic results remain intact."
              : "Provider not configured yet.",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const client = createApiClient({ fetchFn: fetchMock });
    const service = createUnifiedAnalysisService({ client, debounceMs: 50 });

    // Concurrent calls reuse the single active request instead of triggering duplicate graph calls
    const p1 = service.flushNow({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
      includeAi: true,
      capturedAt: 1_700_000_005_000,
    });
    const p2 = service.flushNow({
      errorSnapshot: makeErrorSnapshot([makeErrorRecord()]),
      includeAi: true,
      capturedAt: 1_700_000_005_000,
    });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1?.aiEnrichment?.status).toBe("failed");
    expect(r2?.aiEnrichment?.reasonCode).toBe("graph-timeout");
    expect(r1?.validatedIssues).toHaveLength(1);

    // Explicit user retry runs once and recovers cleanly without sending unsanitized URLs
    shouldFail = false;
    const retried = await service.flushNow();
    expect(calls).toBe(2);
    expect(retried?.aiEnrichment?.status).toBe("unavailable");
    expect(retried?.aiEnrichment?.reasonCode).toBe("provider-not-configured");
    expect(retried?.pageUrl).not.toContain("token=abc");
    service.dispose();
  });
});
