import type {
  AIEnrichmentContainerStatus,
  AIEnrichmentResult,
  AIFailureReason,
  AIRecommendationItem,
  AIRootCauseHypothesis,
  AIVerificationStepItem,
  ApiErrorKind,
  BackendErrorEnvelope,
  BackendHealthResponse,
  HypothesisConfidenceLabel,
  HypothesisEvidenceItem,
  HypothesisEvidenceSource,
  IssueSeverity,
  JavaScriptEventResponse,
  JavaScriptEventsRequest,
  NetworkEventResponse,
  NetworkEventsRequest,
  PerformanceAnalysisRequest,
  PerformanceEventResponse,
  SpecialistStatusesSummary,
  UnifiedAnalysisAIStatus,
  UnifiedAnalysisRequest,
  UnifiedAnalysisResponse,
} from "../shared/types";

export const DEFAULT_API_BASE_URL = "http://127.0.0.1:8000";
export const DEFAULT_API_TIMEOUT_MS = 5000;

/**
 * Extensible FastAPI route registry aligned with backend/app/api/*.
 * Stage 7.4.1 wires only `/health`; Stage 7.4.2+ will expose typed event/analyze helpers.
 */
export const API_ENDPOINTS = {
  HEALTH: "/health",
  EVENTS_JAVASCRIPT: "/api/v1/events/javascript",
  EVENTS_NETWORK: "/api/v1/events/network",
  EVENTS_PERFORMANCE: "/api/v1/events/performance",
  ANALYZE: "/api/v1/analyze",
} as const;

export interface ApiClientErrorInit {
  kind: ApiErrorKind;
  message: string;
  url: string;
  method: string;
  status?: number;
  statusText?: string;
  detail?: string;
  cause?: unknown;
}

/**
 * Structured API error distinguishing timeouts, backend-unavailable network
 * failures, HTTP error responses, and malformed response payloads.
 */
export class ApiClientError extends Error {
  readonly kind: ApiErrorKind;
  readonly url: string;
  readonly method: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly detail?: string;

  constructor(init: ApiClientErrorInit) {
    super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = "ApiClientError";
    this.kind = init.kind;
    this.url = init.url;
    this.method = init.method;
    this.status = init.status;
    this.statusText = init.statusText;
    this.detail = init.detail;
  }

  get isBackendUnavailable(): boolean {
    return this.kind === "network";
  }

  get isTimeout(): boolean {
    return this.kind === "timeout";
  }
}

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export interface ApiClientConfig {
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: FetchLike;
}

export interface ApiRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  headers?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConfiguredEnvBaseUrl(): string | undefined {
  try {
    const env = (import.meta as { env?: { VITE_DEVLENS_API_BASE_URL?: unknown } }).env;
    const raw = env?.VITE_DEVLENS_API_BASE_URL;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves and validates the backend base URL from explicit override,
 * `VITE_DEVLENS_API_BASE_URL`, or the safe localhost default.
 */
export function resolveApiBaseUrl(override?: string): string {
  const candidate =
    typeof override === "string" && override.trim()
      ? override.trim()
      : readConfiguredEnvBaseUrl() ?? DEFAULT_API_BASE_URL;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (error) {
    throw new ApiClientError({
      kind: "invalid-response",
      message: "Configured DevLens backend base URL is invalid.",
      url: candidate,
      method: "CONFIG",
      cause: error,
    });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ApiClientError({
      kind: "invalid-response",
      message: "DevLens backend base URL must use http:// or https://.",
      url: candidate,
      method: "CONFIG",
    });
  }

  // Strip trailing slashes and any accidental query/hash/credentials from config.
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

function normalizeEndpointPath(path: string): string {
  if (!path.trim()) {
    return "/";
  }
  return path.startsWith("/") ? path : `/${path}`;
}

function extractBackendDetail(rawBody: string): string | undefined {
  if (!rawBody.trim()) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!isObjectRecord(parsed)) {
      return undefined;
    }
    const envelope = parsed as BackendErrorEnvelope;
    if (typeof envelope.detail === "string" && envelope.detail.trim()) {
      return envelope.detail.trim().slice(0, 300);
    }
    if (Array.isArray(envelope.detail) && envelope.detail.length > 0) {
      const first = envelope.detail[0];
      if (isObjectRecord(first) && typeof first.msg === "string" && first.msg.trim()) {
        return first.msg.trim().slice(0, 300);
      }
    }
  } catch {
    // Non-JSON error body; keep plain fallback bounded.
  }
  return undefined;
}

/**
 * Runtime type guard validating `GET /health` payload against `HealthResponse`.
 */
function isBackendHealthResponse(
  value: unknown
): value is BackendHealthResponse {
  if (!isObjectRecord(value)) {
    return false;
  }
  return (
    value.status === "ok" &&
    typeof value.application === "string" &&
    value.application.trim().length > 0 &&
    typeof value.version === "string" &&
    value.version.trim().length > 0 &&
    typeof value.environment === "string" &&
    value.environment.trim().length > 0
  );
}

function isAcceptedEventEnvelope(
  value: unknown,
  eventType: "javascript" | "network" | "performance",
  requireAcceptedCount: boolean
): boolean {
  if (!isObjectRecord(value)) {
    return false;
  }
  if (
    value.status !== "accepted" ||
    value.eventType !== eventType ||
    typeof value.requestId !== "string" ||
    value.requestId.trim().length === 0 ||
    typeof value.receivedAt !== "number" ||
    !Number.isFinite(value.receivedAt) ||
    typeof value.pageUrl !== "string" ||
    !isObjectRecord(value.summary)
  ) {
    return false;
  }
  if (requireAcceptedCount) {
    return (
      typeof value.acceptedCount === "number" &&
      Number.isFinite(value.acceptedCount) &&
      value.acceptedCount >= 1
    );
  }
  return true;
}

function isJavaScriptEventResponse(
  value: unknown
): value is JavaScriptEventResponse {
  return isAcceptedEventEnvelope(value, "javascript", true);
}

function isNetworkEventResponse(
  value: unknown
): value is NetworkEventResponse {
  return isAcceptedEventEnvelope(value, "network", true);
}

function isPerformanceEventResponse(
  value: unknown
): value is PerformanceEventResponse {
  return isAcceptedEventEnvelope(value, "performance", false);
}

const VALID_UNIFIED_AI_STATUSES: ReadonlySet<UnifiedAnalysisAIStatus> = new Set([
  "not-configured",
  "disabled",
  "pending",
  "successful",
  "unavailable",
  "failed",
]);

const VALID_AI_CONTAINER_STATUSES: ReadonlySet<AIEnrichmentContainerStatus> =
  new Set(["disabled", "pending", "successful", "unavailable", "failed"]);

const VALID_AI_FAILURE_REASONS: ReadonlySet<AIFailureReason> = new Set([
  "disabled",
  "provider-not-configured",
  "provider-unavailable",
  "provider-timeout",
  "provider-rate-limited",
  "provider-error",
  "langgraph-unavailable",
  "graph-execution-failed",
  "graph-timeout",
  "invalid-graph-output",
  "validation-error",
]);

const VALID_EVIDENCE_SOURCES = new Set([
  "javascript-analyst",
  "network-analyst",
  "performance-analyst",
  "deterministic-engine",
  "source-not-specified",
]);

const VALID_CONFIDENCE_VALUES = new Set(["high", "medium", "low"]);
const VALID_CONFIDENCE_LABELS = new Set([
  "high",
  "medium",
  "low",
  "insufficient-evidence",
]);

function filterStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0
  );
}

function parseHypothesisEvidenceItems(value: unknown): HypothesisEvidenceItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: HypothesisEvidenceItem[] = [];

  for (const raw of value) {
    if (!isObjectRecord(raw)) {
      continue;
    }
    const observedFinding =
      typeof raw.observedFinding === "string" && raw.observedFinding.trim().length > 0
        ? raw.observedFinding
        : null;
    if (!observedFinding) {
      continue;
    }
    const source: HypothesisEvidenceSource =
      typeof raw.source === "string" && VALID_EVIDENCE_SOURCES.has(raw.source)
        ? (raw.source as HypothesisEvidenceSource)
        : "source-not-specified";

    items.push({
      source,
      sourceType:
        typeof raw.sourceType === "string" && raw.sourceType.trim().length > 0
          ? raw.sourceType
          : "observation",
      domain:
        typeof raw.domain === "string" && raw.domain.trim().length > 0
          ? raw.domain
          : "cross-domain",
      observedFinding,
      associatedIssueId:
        typeof raw.associatedIssueId === "string" && raw.associatedIssueId.trim().length > 0
          ? raw.associatedIssueId
          : null,
      relationship:
        typeof raw.relationship === "string" && raw.relationship.trim().length > 0
          ? raw.relationship
          : "Cited as supporting observation for this hypothesis.",
    });
  }
  return items;
}

function parseRootCauseHypotheses(value: unknown): AIRootCauseHypothesis[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const hypotheses: AIRootCauseHypothesis[] = [];

  for (const raw of value) {
    if (!isObjectRecord(raw) || typeof raw.title !== "string" || !raw.title.trim()) {
      continue;
    }
    const rawSeverity: IssueSeverity =
      typeof raw.severity === "string" &&
      (raw.severity === "critical" ||
        raw.severity === "high" ||
        raw.severity === "medium" ||
        raw.severity === "low")
        ? raw.severity
        : "medium";
    const confidence =
      typeof raw.confidence === "string" && VALID_CONFIDENCE_VALUES.has(raw.confidence)
        ? (raw.confidence as "high" | "medium" | "low")
        : null;
    const confidenceLabel: HypothesisConfidenceLabel | null =
      typeof raw.confidenceLabel === "string" &&
      VALID_CONFIDENCE_LABELS.has(raw.confidenceLabel)
        ? (raw.confidenceLabel as HypothesisConfidenceLabel)
        : confidence;

    hypotheses.push({
      relatedFindingIds: filterStringList(raw.relatedFindingIds),
      severity: rawSeverity,
      confidence,
      confidenceLabel,
      title: raw.title,
      domains: filterStringList(raw.domains),
      confirmedFacts: filterStringList(raw.confirmedFacts),
      possibleCauses: filterStringList(raw.possibleCauses),
      uncertaintyNotes: filterStringList(raw.uncertaintyNotes),
      limitations: filterStringList(raw.limitations),
      counterEvidenceNotes: filterStringList(raw.counterEvidenceNotes),
      supportingEvidenceItems: parseHypothesisEvidenceItems(raw.supportingEvidenceItems),
      recommendedActions: filterStringList(raw.recommendedActions),
      verificationSteps: filterStringList(raw.verificationSteps),
    });
  }
  return hypotheses;
}

const VALID_PRIORITIES = new Set(["critical", "high", "medium", "low"]);

function parseAIRecommendationItems(value: unknown): AIRecommendationItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: AIRecommendationItem[] = [];
  for (let idx = 0; idx < value.length; idx += 1) {
    const raw = value[idx];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) {
        items.push({
          id: `rec-str-${idx + 1}`,
          title: trimmed,
          explanation: null,
          priority: null,
          relatedDomain: null,
          relatedIssueIds: [],
          supportingEvidenceRefs: [],
          debuggingAction: trimmed,
          verificationStep: null,
          relatedHypothesisTitle: null,
          source: null,
        });
      }
      continue;
    }
    if (!isObjectRecord(raw)) {
      continue;
    }
    const action =
      typeof raw.debuggingAction === "string" && raw.debuggingAction.trim().length > 0
        ? raw.debuggingAction.trim()
        : typeof raw.action === "string" && raw.action.trim().length > 0
          ? raw.action.trim()
          : null;
    const title =
      typeof raw.title === "string" && raw.title.trim().length > 0
        ? raw.title.trim()
        : action;
    if (!title || !action) {
      continue;
    }
    const rawPrio =
      typeof raw.priority === "string" ? raw.priority.toLowerCase() : null;
    const priority =
      rawPrio && VALID_PRIORITIES.has(rawPrio)
        ? (rawPrio as IssueSeverity)
        : null;

    items.push({
      id:
        typeof raw.id === "string" && raw.id.trim().length > 0
          ? raw.id.trim()
          : `rec-${idx + 1}`,
      title,
      explanation:
        typeof raw.explanation === "string" && raw.explanation.trim().length > 0
          ? raw.explanation.trim()
          : null,
      priority,
      relatedDomain:
        typeof raw.relatedDomain === "string" && raw.relatedDomain.trim().length > 0
          ? raw.relatedDomain.trim()
          : null,
      relatedIssueIds: filterStringList(raw.relatedIssueIds),
      supportingEvidenceRefs: parseHypothesisEvidenceItems(raw.supportingEvidenceRefs),
      debuggingAction: action,
      verificationStep:
        typeof raw.verificationStep === "string" && raw.verificationStep.trim().length > 0
          ? raw.verificationStep.trim()
          : null,
      relatedHypothesisTitle:
        typeof raw.relatedHypothesisTitle === "string" &&
        raw.relatedHypothesisTitle.trim().length > 0
          ? raw.relatedHypothesisTitle.trim()
          : null,
      source:
        typeof raw.source === "string" && raw.source.trim().length > 0
          ? raw.source.trim()
          : null,
    });
  }
  return items;
}

function parseAIVerificationStepItems(value: unknown): AIVerificationStepItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: AIVerificationStepItem[] = [];
  for (let idx = 0; idx < value.length; idx += 1) {
    const raw = value[idx];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) {
        items.push({
          id: `verif-str-${idx + 1}`,
          whatToCheck: trimmed,
          howToCheck: null,
          expectedObservation: null,
          relatedHypothesisTitle: null,
          relatedRecommendationTitle: null,
          source: null,
        });
      }
      continue;
    }
    if (!isObjectRecord(raw)) {
      continue;
    }
    const whatToCheck =
      typeof raw.whatToCheck === "string" && raw.whatToCheck.trim().length > 0
        ? raw.whatToCheck.trim()
        : null;
    if (!whatToCheck) {
      continue;
    }

    items.push({
      id:
        typeof raw.id === "string" && raw.id.trim().length > 0
          ? raw.id.trim()
          : `verif-${idx + 1}`,
      whatToCheck,
      howToCheck:
        typeof raw.howToCheck === "string" && raw.howToCheck.trim().length > 0
          ? raw.howToCheck.trim()
          : null,
      expectedObservation:
        typeof raw.expectedObservation === "string" &&
        raw.expectedObservation.trim().length > 0
          ? raw.expectedObservation.trim()
          : null,
      relatedHypothesisTitle:
        typeof raw.relatedHypothesisTitle === "string" &&
        raw.relatedHypothesisTitle.trim().length > 0
          ? raw.relatedHypothesisTitle.trim()
          : null,
      relatedRecommendationTitle:
        typeof raw.relatedRecommendationTitle === "string" &&
        raw.relatedRecommendationTitle.trim().length > 0
          ? raw.relatedRecommendationTitle.trim()
          : null,
      source:
        typeof raw.source === "string" && raw.source.trim().length > 0
          ? raw.source.trim()
          : null,
    });
  }
  return items;
}

function parseSpecialistStatuses(
  value: unknown
): SpecialistStatusesSummary | null {
  if (!isObjectRecord(value)) {
    return null;
  }
  const javascript =
    typeof value.javascript === "string" && value.javascript.trim().length > 0
      ? value.javascript.trim()
      : null;
  const network =
    typeof value.network === "string" && value.network.trim().length > 0
      ? value.network.trim()
      : null;
  const performance =
    typeof value.performance === "string" && value.performance.trim().length > 0
      ? value.performance.trim()
      : null;
  const supervisor =
    typeof value.supervisor === "string" && value.supervisor.trim().length > 0
      ? value.supervisor.trim()
      : null;
  if (!javascript && !network && !performance && !supervisor) {
    return null;
  }
  return {
    javascript,
    network,
    performance,
    supervisor,
  };
}

function parseAIEnrichmentResult(value: unknown): AIEnrichmentResult | null {
  if (!isObjectRecord(value)) {
    return null;
  }
  const status = value.status;
  if (
    typeof status !== "string" ||
    !VALID_AI_CONTAINER_STATUSES.has(status as AIEnrichmentContainerStatus)
  ) {
    return null;
  }

  const rawMeta = isObjectRecord(value.contextMetadata)
    ? value.contextMetadata
    : null;
  const contextMetadata =
    rawMeta &&
    typeof rawMeta.redactedFieldsCount === "number" &&
    typeof rawMeta.wasTruncated === "boolean" &&
    typeof rawMeta.serializedSizeBytes === "number" &&
    typeof rawMeta.maxTotalContextBytes === "number"
      ? {
          redactedFieldsCount: rawMeta.redactedFieldsCount,
          redactionCategories: Array.isArray(rawMeta.redactionCategories)
            ? rawMeta.redactionCategories.filter(
                (item): item is string => typeof item === "string"
              )
            : [],
          wasTruncated: rawMeta.wasTruncated,
          serializedSizeBytes: rawMeta.serializedSizeBytes,
          maxTotalContextBytes: rawMeta.maxTotalContextBytes,
        }
      : null;

  const reasonCode =
    typeof value.reasonCode === "string" &&
    VALID_AI_FAILURE_REASONS.has(value.reasonCode as AIFailureReason)
      ? (value.reasonCode as AIFailureReason)
      : null;

  return {
    deterministicStatus: "completed",
    status: status as AIEnrichmentContainerStatus,
    reasonCode,
    optedIn: Boolean(value.optedIn),
    providerConfigured: Boolean(value.providerConfigured),
    sanitizedContextApplied: Boolean(value.sanitizedContextApplied),
    retryable: Boolean(value.retryable),
    message:
      typeof value.message === "string" && value.message.trim().length > 0
        ? value.message
        : "AI enrichment status reported by backend.",
    contextMetadata,
    executiveSummary:
      typeof value.executiveSummary === "string" &&
      value.executiveSummary.trim().length > 0
        ? value.executiveSummary
        : null,
    beginnerExplanation:
      typeof value.beginnerExplanation === "string" &&
      value.beginnerExplanation.trim().length > 0
        ? value.beginnerExplanation
        : null,
    technicalExplanation:
      typeof value.technicalExplanation === "string" &&
      value.technicalExplanation.trim().length > 0
        ? value.technicalExplanation
        : null,
    isPartial: Boolean(value.isPartial),
    specialistStatuses: parseSpecialistStatuses(value.specialistStatuses),
    hypotheses: parseRootCauseHypotheses(value.hypotheses),
    recommendedActions: parseAIRecommendationItems(value.recommendedActions),
    verificationSteps: parseAIVerificationStepItems(value.verificationSteps),
    counterEvidenceNotes: filterStringList(value.counterEvidenceNotes),
    unresolvedIssues: filterStringList(value.unresolvedIssues),
    warnings: filterStringList(value.warnings),
  };
}

/**
 * Safely validates and normalizes a response from POST /api/v1/analyze.
 * Missing optional arrays (validatedIssues, deterministicFindings, warnings)
 * are defaulted safely so partial responses do not crash the dashboard.
 */
export function parseUnifiedAnalysisResponse(
  value: unknown
): UnifiedAnalysisResponse | null {
  if (!isObjectRecord(value)) {
    return null;
  }

  if (
    value.contractVersion !== "1.0.0" ||
    typeof value.requestId !== "string" ||
    value.requestId.trim().length === 0 ||
    typeof value.generatedAt !== "number" ||
    !Number.isFinite(value.generatedAt) ||
    value.analysisMode !== "local-first-validation" ||
    typeof value.aiEnrichmentStatus !== "string" ||
    !VALID_UNIFIED_AI_STATUSES.has(
      value.aiEnrichmentStatus as UnifiedAnalysisAIStatus
    ) ||
    typeof value.pageUrl !== "string" ||
    value.pageUrl.trim().length === 0 ||
    (value.explanationMode !== "beginner" && value.explanationMode !== "developer") ||
    !isObjectRecord(value.summary)
  ) {
    return null;
  }

  const summary = value.summary;
  if (
    typeof summary.issueCount !== "number" ||
    !Number.isFinite(summary.issueCount) ||
    typeof summary.javascriptErrorCount !== "number" ||
    !Number.isFinite(summary.javascriptErrorCount) ||
    typeof summary.networkRequestCount !== "number" ||
    !Number.isFinite(summary.networkRequestCount) ||
    typeof summary.failedNetworkCount !== "number" ||
    !Number.isFinite(summary.failedNetworkCount) ||
    typeof summary.performanceFindingCount !== "number" ||
    !Number.isFinite(summary.performanceFindingCount) ||
    !isObjectRecord(summary.issueSeverityCounts)
  ) {
    return null;
  }

  const severityCounts = summary.issueSeverityCounts;
  if (
    typeof severityCounts.critical !== "number" ||
    typeof severityCounts.high !== "number" ||
    typeof severityCounts.medium !== "number" ||
    typeof severityCounts.low !== "number"
  ) {
    return null;
  }

  const overallAssessmentRaw = summary.overallPerformanceAssessment;
  const overallAssessment =
    overallAssessmentRaw === "healthy" ||
    overallAssessmentRaw === "needs-attention" ||
    overallAssessmentRaw === "degraded" ||
    overallAssessmentRaw === "insufficient-data"
      ? overallAssessmentRaw
      : null;

  return {
    contractVersion: "1.0.0",
    requestId: value.requestId,
    generatedAt: value.generatedAt,
    analysisMode: "local-first-validation",
    aiEnrichmentStatus: value.aiEnrichmentStatus as UnifiedAnalysisAIStatus,
    aiEnrichment:
      value.aiEnrichment !== undefined
        ? parseAIEnrichmentResult(value.aiEnrichment)
        : undefined,
    pageUrl: value.pageUrl,
    explanationMode: value.explanationMode,
    summary: {
      issueCount: summary.issueCount,
      javascriptErrorCount: summary.javascriptErrorCount,
      networkRequestCount: summary.networkRequestCount,
      failedNetworkCount: summary.failedNetworkCount,
      performanceFindingCount: summary.performanceFindingCount,
      issueSeverityCounts: {
        critical: severityCounts.critical,
        high: severityCounts.high,
        medium: severityCounts.medium,
        low: severityCounts.low,
      },
      overallPerformanceAssessment: overallAssessment,
    },
    validatedIssues: Array.isArray(value.validatedIssues)
      ? (value.validatedIssues as UnifiedAnalysisResponse["validatedIssues"])
      : [],
    deterministicFindings: Array.isArray(value.deterministicFindings)
      ? (value.deterministicFindings as UnifiedAnalysisResponse["deterministicFindings"])
      : [],
    warnings: Array.isArray(value.warnings)
      ? value.warnings.filter((item): item is string => typeof item === "string")
      : [],
  };
}

/**
 * Central typed HTTP client for DevLens extension -> FastAPI communication.
 * Performs single-attempt requests with explicit AbortController timeouts and no
 * implicit retries or background polling.
 */
export class DevLensApiClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(config: ApiClientConfig = {}) {
    this.baseUrl = resolveApiBaseUrl(config.baseUrl);
    this.timeoutMs =
      typeof config.timeoutMs === "number" &&
      Number.isFinite(config.timeoutMs) &&
      config.timeoutMs > 0
        ? Math.round(config.timeoutMs)
        : DEFAULT_API_TIMEOUT_MS;
    this.fetchFn = config.fetchFn ?? ((input, init) => fetch(input, init));
  }

  /**
   * Executes a typed JSON HTTP request against a relative backend route.
   */
  async request<TResponse>(
    path: string,
    options: ApiRequestOptions = {}
  ): Promise<TResponse> {
    const method = options.method ?? "GET";
    const url = `${this.baseUrl}${normalizeEndpointPath(path)}`;
    const timeoutMs =
      typeof options.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.round(options.timeoutMs)
        : this.timeoutMs;

    const controller = new AbortController();
    let timedOut = false;

    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const externalSignal = options.signal;
    const handleExternalAbort = () => {
      controller.abort();
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timeoutId);
        throw new ApiClientError({
          kind: "network",
          message: "Request was aborted before execution.",
          url,
          method,
        });
      }
      externalSignal.addEventListener("abort", handleExternalAbort, {
        once: true,
      });
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...options.headers,
    };

    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      try {
        serializedBody = JSON.stringify(options.body);
      } catch (error) {
        clearTimeout(timeoutId);
        if (externalSignal) {
          externalSignal.removeEventListener("abort", handleExternalAbort);
        }
        throw new ApiClientError({
          kind: "invalid-response",
          message: "Failed to serialize request payload as JSON.",
          url,
          method,
          cause: error,
        });
      }
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        body: serializedBody,
        signal: controller.signal,
        credentials: "omit",
      });
    } catch (error) {
      if (timedOut) {
        throw new ApiClientError({
          kind: "timeout",
          message: `Request timed out after ${timeoutMs} ms while contacting DevLens backend.`,
          url,
          method,
          cause: error,
        });
      }
      throw new ApiClientError({
        kind: "network",
        message: `Unable to reach DevLens backend at ${this.baseUrl}. Ensure the FastAPI service is running.`,
        url,
        method,
        cause: error,
      });
    } finally {
      clearTimeout(timeoutId);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", handleExternalAbort);
      }
    }

    let rawBody: string;
    try {
      rawBody = await response.text();
    } catch (error) {
      throw new ApiClientError({
        kind: "invalid-response",
        message: "Failed to read response body from DevLens backend.",
        url,
        method,
        status: response.status,
        statusText: response.statusText,
        cause: error,
      });
    }

    if (!response.ok) {
      const detail = extractBackendDetail(rawBody);
      const suffix = detail ? `: ${detail}` : "";
      throw new ApiClientError({
        kind: "http",
        message: `Backend request failed with HTTP ${response.status}${suffix}`,
        url,
        method,
        status: response.status,
        statusText: response.statusText,
        detail,
      });
    }

    if (!rawBody.trim()) {
      throw new ApiClientError({
        kind: "invalid-response",
        message: "DevLens backend returned an empty JSON response body.",
        url,
        method,
        status: response.status,
        statusText: response.statusText,
      });
    }

    try {
      return JSON.parse(rawBody) as TResponse;
    } catch (error) {
      throw new ApiClientError({
        kind: "invalid-response",
        message: "DevLens backend returned malformed JSON.",
        url,
        method,
        status: response.status,
        statusText: response.statusText,
        cause: error,
      });
    }
  }

  /**
   * Verifies FastAPI backend availability and validates the `GET /health` payload.
   */
  async checkHealth(options: Omit<ApiRequestOptions, "method" | "body"> = {}): Promise<BackendHealthResponse> {
    const data = await this.request<unknown>(API_ENDPOINTS.HEALTH, {
      ...options,
      method: "GET",
    });

    if (!isBackendHealthResponse(data)) {
      throw new ApiClientError({
        kind: "invalid-response",
        message: "Unexpected response shape received from /health.",
        url: `${this.baseUrl}${API_ENDPOINTS.HEALTH}`,
        method: "GET",
      });
    }

    return data;
  }

  /**
   * Submits sanitized JavaScript runtime error and rejection records to
   * `POST /api/v1/events/javascript` and validates confirmation.
   */
  async sendJavaScriptEvents(
    payload: JavaScriptEventsRequest,
    options: Omit<ApiRequestOptions, "method" | "body"> = {}
  ): Promise<JavaScriptEventResponse> {
    const data = await this.request<unknown>(API_ENDPOINTS.EVENTS_JAVASCRIPT, {
      ...options,
      method: "POST",
      body: payload,
    });

    if (!isJavaScriptEventResponse(data)) {
      throw new ApiClientError({
        kind: "invalid-response",
        message: "Unexpected response shape received from /api/v1/events/javascript.",
        url: `${this.baseUrl}${API_ENDPOINTS.EVENTS_JAVASCRIPT}`,
        method: "POST",
      });
    }

    return data;
  }

  /**
   * Submits sanitized network request metadata to `POST /api/v1/events/network`
   * and validates confirmation.
   */
  async sendNetworkEvents(
    payload: NetworkEventsRequest,
    options: Omit<ApiRequestOptions, "method" | "body"> = {}
  ): Promise<NetworkEventResponse> {
    const data = await this.request<unknown>(API_ENDPOINTS.EVENTS_NETWORK, {
      ...options,
      method: "POST",
      body: payload,
    });

    if (!isNetworkEventResponse(data)) {
      throw new ApiClientError({
        kind: "invalid-response",
        message: "Unexpected response shape received from /api/v1/events/network.",
        url: `${this.baseUrl}${API_ENDPOINTS.EVENTS_NETWORK}`,
        method: "POST",
      });
    }

    return data;
  }

  /**
   * Submits sanitized Stage 6.7 Performance Monitor telemetry to
   * `POST /api/v1/events/performance` and validates confirmation.
   */
  async sendPerformanceEvents(
    payload: PerformanceAnalysisRequest,
    options: Omit<ApiRequestOptions, "method" | "body"> = {}
  ): Promise<PerformanceEventResponse> {
    const data = await this.request<unknown>(API_ENDPOINTS.EVENTS_PERFORMANCE, {
      ...options,
      method: "POST",
      body: payload,
    });

    if (!isPerformanceEventResponse(data)) {
      throw new ApiClientError({
        kind: "invalid-response",
        message: "Unexpected response shape received from /api/v1/events/performance.",
        url: `${this.baseUrl}${API_ENDPOINTS.EVENTS_PERFORMANCE}`,
        method: "POST",
      });
    }

    return data;
  }

  /**
   * Sends combined sanitized extension diagnostics to POST /api/v1/analyze.
   */
  async sendUnifiedAnalysis(
    payload: UnifiedAnalysisRequest,
    options: Omit<ApiRequestOptions, "method" | "body"> = {}
  ): Promise<UnifiedAnalysisResponse> {
    const data = await this.request<unknown>(API_ENDPOINTS.ANALYZE, {
      ...options,
      method: "POST",
      body: payload,
    });

    const parsed = parseUnifiedAnalysisResponse(data);
    if (!parsed) {
      throw new ApiClientError({
        kind: "invalid-response",
        message: "Unexpected response shape received from /api/v1/analyze.",
        url: `${this.baseUrl}${API_ENDPOINTS.ANALYZE}`,
        method: "POST",
      });
    }

    return parsed;
  }
}

export function createApiClient(config?: ApiClientConfig): DevLensApiClient {
  return new DevLensApiClient(config);
}

export const apiClient = createApiClient();

export function checkBackendHealth(
  client: DevLensApiClient = apiClient,
  options?: Omit<ApiRequestOptions, "method" | "body">
): Promise<BackendHealthResponse> {
  return client.checkHealth(options);
}

export function sendJavaScriptEvents(
  payload: JavaScriptEventsRequest,
  client: DevLensApiClient = apiClient,
  options?: Omit<ApiRequestOptions, "method" | "body">
): Promise<JavaScriptEventResponse> {
  return client.sendJavaScriptEvents(payload, options);
}

export function sendNetworkEvents(
  payload: NetworkEventsRequest,
  client: DevLensApiClient = apiClient,
  options?: Omit<ApiRequestOptions, "method" | "body">
): Promise<NetworkEventResponse> {
  return client.sendNetworkEvents(payload, options);
}

export function sendPerformanceEvents(
  payload: PerformanceAnalysisRequest,
  client: DevLensApiClient = apiClient,
  options?: Omit<ApiRequestOptions, "method" | "body">
): Promise<PerformanceEventResponse> {
  return client.sendPerformanceEvents(payload, options);
}

export function sendUnifiedAnalysis(
  payload: UnifiedAnalysisRequest,
  client: DevLensApiClient = apiClient,
  options?: Omit<ApiRequestOptions, "method" | "body">
): Promise<UnifiedAnalysisResponse> {
  return client.sendUnifiedAnalysis(payload, options);
}
