import type {
  OverallPerformanceAssessment,
  PerformanceFinding,
} from "../analysis/performance-analysis-engine";
import type { ResourceCategoryStats } from "../analysis/performance-analyzer";

/**
 * Severity classification aligned with dashboard StatusBadge variants.
 */
export type ErrorSeverity = "Critical" | "High" | "Medium" | "Low";

/**
 * Resolution status aligned with dashboard StatusBadge variants.
 */
export type ErrorStatus = "Resolved" | "Pending";

/**
 * Mechanism through which a JavaScript runtime error was captured.
 * Note: This foundation covers uncaught errors and unhandled promise rejections,
 * not arbitrary console.log/warn/error calls.
 */
export type JavaScriptErrorSource = "uncaught-error" | "unhandled-rejection";

/**
 * Lifecycle state of a browser diagnostic collector.
 */
export type CollectorState = "idle" | "active" | "stopped" | "error";

/**
 * JSON-safe error payload returned from the inspected page before
 * extension-side normalization and deduplication.
 * Optional fields account for cross-origin masking ("Script error.")
 * or non-Error rejection values (e.g. Promise.reject("reason")).
 */
export interface RawCapturedError {
  message: string;
  source: JavaScriptErrorSource;
  timestamp: number;
  errorType?: string;
  filename?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: string;
}

/**
 * Normalized JavaScript error record stored in DevLens extension state.
 */
export interface JavaScriptErrorRecord {
  id: string;
  fingerprint: string;
  message: string;
  errorType?: string;
  source: JavaScriptErrorSource;
  filename?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: string;
  timestamp: number;
  lastSeenAt: number;
  occurrenceCount: number;
  severity: ErrorSeverity;
  status: ErrorStatus;
}

/**
 * Diagnostic snapshot exposed by the JavaScript error collector.
 */
export interface ErrorCollectorSnapshot {
  state: CollectorState;
  errors: readonly JavaScriptErrorRecord[];
  lastErrorMessage?: string;
  lastUpdatedAt?: number;
}

/**
 * Resource categories reported by Chrome DevTools HAR entries.
 */
export type NetworkResourceType =
  | "document"
  | "stylesheet"
  | "image"
  | "media"
  | "font"
  | "script"
  | "texttrack"
  | "xhr"
  | "fetch"
  | "prefetch"
  | "eventsource"
  | "websocket"
  | "webtransport"
  | "wasm"
  | "manifest"
  | "signed-exchange"
  | "ping"
  | "csp-violation-report"
  | "preflight"
  | "other"
  | "unknown";

/**
 * Genuine network failure subtypes detected from reliable browser error evidence.
 */
export type NetworkFailureSubtype =
  | "dns-resolution"
  | "connection-timeout"
  | "connection-refused-or-reset"
  | "other-network-failure";

/**
 * Minimal HAR-derived network request metadata prior to normalization.
 * Excludes cookies, headers, query parameters, and request/response bodies.
 */
export interface RawNetworkRequest {
  url: string;
  method: string;
  statusCode?: number;
  statusText: string;
  resourceType?: string;
  duration: number;
  timestamp: number;
  hasStatusCode?: boolean;
  confirmedFailure?: boolean;
  errorReason?: string;
}

/**
 * Normalized HTTP network request record stored in DevLens extension state.
 */
export interface NetworkRequest {
  id: string;
  url: string;
  method: string;
  statusCode: number;
  statusText: string;
  resourceType: NetworkResourceType;
  duration: number;
  timestamp: number;
  success: boolean;
  hasStatusCode: boolean;
  confirmedFailure: boolean;
  errorReason?: string;
}

/**
 * HTTP status classification categories for network diagnostics.
 */
export type NetworkStatusCategory =
  | "Successful"
  | "Redirect"
  | "Client error"
  | "Server error"
  | "Network failure"
  | "Unknown";

/**
 * Issue categories produced by rule-based failed network request detection.
 */
export type NetworkIssueCategory =
  | "Client error"
  | "Server error"
  | "Network failure";

/**
 * Rule-based diagnostic issue generated from a failed network request.
 */
export interface NetworkIssue {
  id: string;
  requestId: string;
  url: string;
  method: string;
  statusCode?: number;
  category: NetworkIssueCategory;
  explanation: string;
  suggestedAction: string;
  timestamp: number;
}

/**
 * Summary counts across captured network requests.
 */
export interface NetworkRequestSummary {
  total: number;
  successful: number;
  redirects: number;
  clientErrors: number;
  serverErrors: number;
  networkFailures: number;
}

/**
 * Diagnostic snapshot exposed by the network request collector.
 */
export interface NetworkCollectorSnapshot {
  state: CollectorState;
  requests: readonly NetworkRequest[];
  lastErrorMessage?: string;
  lastUpdatedAt?: number;
}

/**
 * Origin domain of a unified diagnostic issue.
 */
export type IssueSource = "javascript" | "network";

/**
 * Normalized severity levels for unified diagnostic issues.
 */
export type IssueSeverity = "critical" | "high" | "medium" | "low";

/**
 * Lifecycle resolution states for unified diagnostic issues.
 */
export type IssueStatus = "open" | "pending" | "resolved";

/**
 * Cross-collector diagnostic categories for unified issues.
 */
export type IssueCategory =
  | "runtime-error"
  | "unhandled-rejection"
  | "client-error"
  | "server-error"
  | "network-failure";

/**
 * Safely sanitized JavaScript-specific context retained on a unified Issue.
 */
export interface JavaScriptIssueMetadata {
  kind: "javascript";
  errorType?: string;
  errorSource: JavaScriptErrorSource;
  filename?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

/**
 * Safely sanitized HTTP network context retained on a unified Issue.
 * Excludes query strings, URL fragments, cookies, headers, and bodies.
 */
export interface NetworkIssueMetadata {
  kind: "network";
  requestId: string;
  url: string;
  method: string;
  statusCode?: number;
  statusText?: string;
  resourceType: NetworkResourceType;
  duration?: number;
  failureSubtype?: NetworkFailureSubtype;
  errorReason?: string;
}

/**
 * Source-specific sanitized metadata attached to a unified Issue.
 */
export type IssueMetadata = JavaScriptIssueMetadata | NetworkIssueMetadata;

/**
 * Structured deterministic debugging guidance linked to a unified Issue fingerprint.
 * Kept modular so future stages (FastAPI / Flowise / Gemini) can enrich or replace
 * deterministic recommendations by fingerprint.
 */
export interface DebuggingRecommendation {
  fingerprint: string;
  issueId: string;
  source: IssueSource;
  category: IssueCategory;
  severity: IssueSeverity;
  problemDescription: string;
  possibleCauses: readonly string[];
  potentialImpact: string;
  debuggingActions: readonly string[];
  verificationSteps: readonly string[];
  summary: string;
  generatedBy: "deterministic-rules";
}

/**
 * Unified diagnostic issue model representing both JavaScript runtime errors
 * and failed HTTP network requests without losing source-specific details.
 */
export interface Issue {
  id: string;
  fingerprint?: string;
  source: IssueSource;
  category: IssueCategory;
  title: string;
  message: string;
  severity: IssueSeverity;
  timestamp: number;
  firstSeen?: number;
  lastSeen?: number;
  status: IssueStatus;
  occurrenceCount: number;
  recommendation?: string;
  debuggingRecommendation?: DebuggingRecommendation;
  metadata?: IssueMetadata;
}

/**
 * Core Web Vitals and runtime performance threshold classification.
 */
export type PerformanceMetricRating =
  | "good"
  | "needs-improvement"
  | "poor"
  | "unavailable";

/**
 * Observed Core Web Vitals or runtime performance scalar reading.
 * `value === null` denotes an unavailable or awaiting-interaction reading,
 * distinguishing it explicitly from a genuinely measured `0`.
 */
export interface PerformanceMetricObservation {
  value: number | null;
  rating: PerformanceMetricRating;
  supported: boolean;
  isFinalized: boolean;
  sampleCount: number;
  timestamp?: number;
}

/**
 * Normalized initiator/asset bucket for resource analysis visualizations.
 */
export type NormalizedResourceCategory =
  | "script"
  | "stylesheet"
  | "image"
  | "font"
  | "fetch-xhr"
  | "document"
  | "other";

/**
 * Sanitized navigation timing milestone sample for a single document load.
 */
export interface PerformanceNavigationTimingSample {
  id: string;
  sessionId: string;
  url: string;
  timestamp: number;
  ttfbMs: number | null;
  domInteractiveMs: number | null;
  domContentLoadedMs: number | null;
  loadEventMs: number | null;
  fcpMs: number | null;
}

/**
 * Sanitized resource timing observation stored by DevLens.
 * Excludes query strings, fragments, credentials, headers, and bodies.
 */
export interface PerformanceResourceRecord {
  id: string;
  navigationId: string;
  url: string;
  category: NormalizedResourceCategory;
  rawInitiatorType: string;
  startTimeMs: number;
  durationMs: number;
  transferSize: number;
  hasDetailedTiming: boolean;
  timestamp: number;
}

/**
 * Sanitized main-thread long task observation (> 50 ms).
 */
export interface PerformanceLongTaskRecord {
  id: string;
  navigationId: string;
  startTimeMs: number;
  durationMs: number;
  blockingTimeMs: number;
  containerType?: string;
  timestamp: number;
}

/**
 * Event categories shown on the runtime performance timeline.
 */
export type PerformanceTimelineEventKind =
  | "navigation"
  | "fcp"
  | "lcp"
  | "cls"
  | "inp"
  | "longtask";

/**
 * Chronological performance event anchored relative to document navigation start.
 */
export interface PerformanceTimelineEvent {
  id: string;
  navigationId: string;
  kind: PerformanceTimelineEventKind;
  label: string;
  relativeTimeMs: number;
  durationMs?: number;
  value?: number;
  timestamp: number;
}

/**
 * Timestamped Core Web Vitals checkpoint collected over a browsing session.
 */
export interface CoreWebVitalsObservationPoint {
  timestamp: number;
  navigationId: string;
  lcpMs: number | null;
  inpMs: number | null;
  cls: number | null;
}

/**
 * Feature support flags reported by browser Performance APIs.
 */
export interface PerformanceApiSupportFlags {
  lcp: boolean;
  inp: boolean;
  cls: boolean;
  longtask: boolean;
  resource: boolean;
  navigation: boolean;
  paint: boolean;
}

/**
 * Raw JSON-safe performance payload drained from the inspected MAIN world.
 */
export interface RawPagePerformancePayload {
  sessionId: string;
  pageUrl: string;
  supported: PerformanceApiSupportFlags;
  navigation: {
    timestamp: number;
    ttfbMs: number | null;
    domInteractiveMs: number | null;
    domContentLoadedMs: number | null;
    loadEventMs: number | null;
    fcpMs: number | null;
  } | null;
  lcp: {
    valueMs: number | null;
    isFinalized: boolean;
    candidateCount: number;
    timestamp?: number;
    elementTag?: string;
  };
  inp: {
    valueMs: number | null;
    interactionCount: number;
    timestamp?: number;
  };
  cls: {
    value: number | null;
    shiftCount: number;
    windowCount: number;
    timestamp?: number;
  };
  longTasks: Array<{
    startTimeMs: number;
    durationMs: number;
    containerType?: string;
    timestamp: number;
  }>;
  resources: Array<{
    url: string;
    initiatorType: string;
    startTimeMs: number;
    durationMs: number;
    transferSize: number;
    hasDetailedTiming: boolean;
    timestamp: number;
  }>;
  timelineEvents: Array<{
    kind: PerformanceTimelineEventKind;
    label: string;
    relativeTimeMs: number;
    durationMs?: number;
    value?: number;
    timestamp: number;
  }>;
}

/**
 * Diagnostic snapshot exposed by the browser performance collector.
 */
export interface PerformanceCollectorSnapshot {
  state: CollectorState;
  pageUrl?: string;
  supported: PerformanceApiSupportFlags;
  lcp: PerformanceMetricObservation;
  inp: PerformanceMetricObservation;
  cls: PerformanceMetricObservation;
  navigations: readonly PerformanceNavigationTimingSample[];
  cwvHistory: readonly CoreWebVitalsObservationPoint[];
  resources: readonly PerformanceResourceRecord[];
  longTasks: readonly PerformanceLongTaskRecord[];
  timelineEvents: readonly PerformanceTimelineEvent[];
  lastErrorMessage?: string;
  lastUpdatedAt?: number;
}

/**
 * Operational status value returned by FastAPI GET /health.
 */
export type BackendHealthStatus = "ok";

/**
 * Health check response aligned with backend/app/schemas/health.py (HealthResponse).
 */
export interface BackendHealthResponse {
  status: BackendHealthStatus;
  application: string;
  version: string;
  environment: string;
}

/**
 * Error categories produced by the central DevLens API client.
 */
export type ApiErrorKind = "timeout" | "network" | "http" | "invalid-response";

/**
 * FastAPI error payload shape (plain detail or Pydantic validation error list).
 */
export interface BackendValidationErrorItem {
  type?: string;
  loc?: readonly (string | number)[];
  msg?: string;
}

export interface BackendErrorEnvelope {
  detail?: string | readonly BackendValidationErrorItem[];
}

/**
 * Request payload matching backend/app/schemas/analysis.py (JavaScriptEventsRequest).
 */
export interface JavaScriptEventsRequest {
  contractVersion: "1.0.0";
  capturedAt: number;
  pageUrl: string;
  events: readonly JavaScriptErrorRecord[];
}

/**
 * Severity breakdown matching backend SeverityCounts.
 */
export interface SeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

/**
 * Summary counts matching backend JavaScriptEventSummary.
 */
export interface JavaScriptEventSummary {
  uniqueFingerprints: number;
  totalOccurrences: number;
  uncaughtErrorCount: number;
  unhandledRejectionCount: number;
  severityCounts: SeverityCounts;
}

/**
 * Response payload matching backend JavaScriptEventResponse.
 */
export interface JavaScriptEventResponse {
  status: "accepted";
  eventType: "javascript";
  requestId: string;
  receivedAt: number;
  pageUrl: string;
  acceptedCount: number;
  summary: JavaScriptEventSummary;
}

/**
 * Subtle UI indicator for optional FastAPI JavaScript event synchronization.
 */
export type BackendSyncState =
  | "idle"
  | "syncing"
  | "synced"
  | "unavailable"
  | "error";

export interface BackendSyncStatus {
  state: BackendSyncState;
  submittedCount: number;
  pendingCount: number;
  lastRequestId?: string;
  lastSyncedAt?: number;
  errorMessage?: string;
}

/**
 * Request payload matching backend/app/schemas/analysis.py (NetworkEventsRequest).
 */
export interface NetworkEventsRequest {
  contractVersion: "1.0.0";
  capturedAt: number;
  pageUrl: string;
  requests: readonly NetworkRequest[];
}

/**
 * Summary counts matching backend NetworkEventSummary.
 */
export interface NetworkEventSummary {
  failedCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  networkFailureCount: number;
  avgDurationMs: number;
}

/**
 * Response payload matching backend NetworkEventResponse.
 */
export interface NetworkEventResponse {
  status: "accepted";
  eventType: "network";
  requestId: string;
  receivedAt: number;
  pageUrl: string;
  acceptedCount: number;
  summary: NetworkEventSummary;
}

/**
 * Page context matching backend/app/schemas/performance.py (PerformancePageContext).
 */
export interface PerformancePageContext {
  pageUrl: string;
  navigationId?: string | null;
  timeRange: "session" | "last-1m" | "last-5m" | "latest-navigation";
  measurementScope: "single-browser-lab-session";
  explanationMode: "beginner" | "developer";
  supportedApis: PerformanceApiSupportFlags;
}

/**
 * Long task summary matching backend/app/schemas/performance.py (LongTaskSummary).
 */
export interface BackendLongTaskSummary {
  count: number;
  totalBlockingTimeMs: number;
  maxDurationMs: number | null;
  isRepeated: boolean;
  rating: PerformanceMetricRating;
}

/**
 * Resource summary matching backend/app/schemas/performance.py (PerformanceResourceSummary).
 */
export interface BackendPerformanceResourceSummary {
  totalResourcesObserved: number;
  avgResourceDurationMs: number | null;
  detailedTimingResourceCount: number;
  byCategory: readonly ResourceCategoryStats[];
}

/**
 * Measurement bundle matching backend/app/schemas/performance.py (PerformanceMeasurements).
 */
export interface PerformanceMeasurements {
  overallAssessment: OverallPerformanceAssessment;
  coreWebVitals: {
    lcp: PerformanceMetricObservation;
    inp: PerformanceMetricObservation;
    cls: PerformanceMetricObservation;
  };
  longTaskSummary: BackendLongTaskSummary;
  navigations: readonly PerformanceNavigationTimingSample[];
  slowestResources: readonly PerformanceResourceRecord[];
  longTasks: readonly PerformanceLongTaskRecord[];
  resourceSummary: BackendPerformanceResourceSummary;
}

/**
 * Request payload matching backend/app/schemas/performance.py (PerformanceAnalysisRequest).
 */
export interface PerformanceAnalysisRequest {
  contractVersion: "1.0.0";
  capturedAt: number;
  pageContext: PerformancePageContext;
  measurements: PerformanceMeasurements;
  deterministicFindings: readonly PerformanceFinding[];
}

/**
 * Summary counts matching backend PerformanceEventSummary.
 */
export interface PerformanceEventSummary {
  overallAssessment: OverallPerformanceAssessment;
  navigationsCount: number;
  resourcesObserved: number;
  longTasksCount: number;
  findingsCount: number;
  unavailableMetrics: readonly ("lcp" | "inp" | "cls")[];
}

/**
 * Response payload matching backend PerformanceEventResponse.
 */
export interface PerformanceEventResponse {
  status: "accepted";
  eventType: "performance";
  requestId: string;
  receivedAt: number;
  pageUrl: string;
  summary: PerformanceEventSummary;
}

/**
 * Counts grouped by normalized DevLens severity levels (backend SeverityCounts).
 */
export interface BackendSeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

/**
 * Request payload matching backend/app/schemas/analysis.py (UnifiedAnalysisRequest).
 */
export interface UnifiedAnalysisRequest {
  contractVersion: "1.0.0";
  capturedAt: number;
  pageUrl: string;
  explanationMode: "beginner" | "developer";
  includeAi?: boolean;
  issues: readonly Issue[];
  javascriptErrors: readonly JavaScriptErrorRecord[];
  networkRequests: readonly NetworkRequest[];
  performance: PerformanceAnalysisRequest | null;
}

export type AIEnrichmentContainerStatus =
  | "disabled"
  | "pending"
  | "successful"
  | "unavailable"
  | "failed";

export type UnifiedAnalysisAIStatus =
  | "not-configured"
  | "disabled"
  | "pending"
  | "successful"
  | "unavailable"
  | "failed";

export type AIFailureReason =
  | "disabled"
  | "provider-not-configured"
  | "provider-unavailable"
  | "provider-timeout"
  | "provider-rate-limited"
  | "provider-error"
  | "langgraph-unavailable"
  | "graph-execution-failed"
  | "graph-timeout"
  | "invalid-graph-output"
  | "validation-error";

export interface AIEnrichmentContextMetadata {
  redactedFieldsCount: number;
  redactionCategories: readonly string[];
  wasTruncated: boolean;
  serializedSizeBytes: number;
  maxTotalContextBytes: number;
}

export type HypothesisEvidenceSource =
  | "javascript-analyst"
  | "network-analyst"
  | "performance-analyst"
  | "deterministic-engine"
  | "source-not-specified";

export type HypothesisConfidenceLabel =
  | "high"
  | "medium"
  | "low"
  | "insufficient-evidence";

export interface HypothesisEvidenceItem {
  source: HypothesisEvidenceSource;
  sourceType: string;
  domain: string;
  observedFinding: string;
  associatedIssueId?: string | null;
  relationship: string;
}

export interface AIRootCauseHypothesis {
  relatedFindingIds: readonly string[];
  severity: IssueSeverity;
  confidence?: "high" | "medium" | "low" | null;
  confidenceLabel?: HypothesisConfidenceLabel | null;
  title: string;
  domains?: readonly string[];
  confirmedFacts: readonly string[];
  possibleCauses: readonly string[];
  uncertaintyNotes?: readonly string[];
  limitations?: readonly string[];
  counterEvidenceNotes?: readonly string[];
  supportingEvidenceItems?: readonly HypothesisEvidenceItem[];
  recommendedActions: readonly string[];
  verificationSteps: readonly string[];
}

export interface AIRecommendationItem {
  id: string;
  title: string;
  explanation?: string | null;
  priority?: IssueSeverity | null;
  relatedDomain?: string | null;
  relatedIssueIds?: readonly string[];
  supportingEvidenceRefs?: readonly HypothesisEvidenceItem[];
  debuggingAction: string;
  verificationStep?: string | null;
  relatedHypothesisTitle?: string | null;
  source?: string | null;
}

export interface AIVerificationStepItem {
  id: string;
  whatToCheck: string;
  howToCheck?: string | null;
  expectedObservation?: string | null;
  relatedHypothesisTitle?: string | null;
  relatedRecommendationTitle?: string | null;
  source?: string | null;
}

export interface SpecialistStatusesSummary {
  javascript?: string | null;
  network?: string | null;
  performance?: string | null;
  supervisor?: string | null;
}

export interface AIEnrichmentResult {
  deterministicStatus?: "completed";
  status: AIEnrichmentContainerStatus;
  reasonCode?: AIFailureReason | null;
  optedIn: boolean;
  providerConfigured: boolean;
  sanitizedContextApplied: boolean;
  retryable?: boolean;
  message: string;
  contextMetadata?: AIEnrichmentContextMetadata | null;
  executiveSummary?: string | null;
  beginnerExplanation?: string | null;
  technicalExplanation?: string | null;
  isPartial?: boolean;
  specialistStatuses?: SpecialistStatusesSummary | null;
  hypotheses?: readonly AIRootCauseHypothesis[];
  recommendedActions?: readonly AIRecommendationItem[];
  verificationSteps?: readonly AIVerificationStepItem[];
  counterEvidenceNotes?: readonly string[];
  unresolvedIssues?: readonly string[];
  warnings?: readonly string[];
}

/**
 * Cross-domain factual summary returned by POST /api/v1/analyze (UnifiedAnalysisSummary).
 */
export interface UnifiedAnalysisSummary {
  issueCount: number;
  javascriptErrorCount: number;
  networkRequestCount: number;
  failedNetworkCount: number;
  performanceFindingCount: number;
  issueSeverityCounts: BackendSeverityCounts;
  overallPerformanceAssessment: OverallPerformanceAssessment | null;
}

/**
 * Local-first validated response returned by POST /api/v1/analyze (UnifiedAnalysisResponse).
 */
export interface UnifiedAnalysisResponse {
  contractVersion: "1.0.0";
  requestId: string;
  generatedAt: number;
  analysisMode: "local-first-validation";
  aiEnrichmentStatus: UnifiedAnalysisAIStatus;
  aiEnrichment?: AIEnrichmentResult | null;
  pageUrl: string;
  explanationMode: "beginner" | "developer";
  summary: UnifiedAnalysisSummary;
  validatedIssues: readonly Issue[];
  deterministicFindings: readonly PerformanceFinding[];
  warnings: readonly string[];
}

/**
 * Combined dashboard state for the backend unified analysis pipeline.
 */
export interface UnifiedAnalysisState {
  syncStatus: BackendSyncStatus;
  response: UnifiedAnalysisResponse | null;
}
