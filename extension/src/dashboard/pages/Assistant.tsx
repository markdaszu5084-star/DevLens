import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Code2,
  Cpu,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  WifiOff,
} from "lucide-react";
import type { OverallPerformanceAssessment } from "../../analysis/performance-analysis-engine";
import {
  hasNonEmptyText,
  resolveAssistantStatus,
} from "../utils/assistant-status";
import { deriveUnifiedIssues, toBadgeSeverity } from "../utils/issue-presentation";
import type {
  ErrorCollectorSnapshot,
  Issue,
  NetworkCollectorSnapshot,
  PerformanceCollectorSnapshot,
  UnifiedAnalysisState,
} from "../../shared/types";
import { BackendSyncBadge } from "../components/BackendSyncBadge";
import { HypothesisEvidenceSection } from "../components/HypothesisEvidenceSection";
import { RecommendationVerificationSection } from "../components/RecommendationVerificationSection";
import { StatusBadge } from "../components/StatusBadge";

export interface AssistantProps {
  unifiedAnalysis?: UnifiedAnalysisState;
  onRefreshUnifiedAnalysis?: () => void;
  includeAi?: boolean;
  onToggleIncludeAi?: (enabled: boolean) => void;
  errorSnapshot?: ErrorCollectorSnapshot;
  networkSnapshot?: NetworkCollectorSnapshot;
  performanceSnapshot?: PerformanceCollectorSnapshot;
}

const EMPTY_ERROR_SNAPSHOT: ErrorCollectorSnapshot = {
  state: "idle",
  errors: [],
};

const EMPTY_NETWORK_SNAPSHOT: NetworkCollectorSnapshot = {
  state: "idle",
  requests: [],
};

function formatAssessmentText(
  assessment: OverallPerformanceAssessment | null | undefined
): string {
  switch (assessment) {
    case "healthy":
      return "Healthy";
    case "needs-attention":
      return "Needs Attention";
    case "degraded":
      return "Degraded";
    case "insufficient-data":
      return "Insufficient Data";
    default:
      return "Unavailable";
  }
}

export function Assistant({
  unifiedAnalysis,
  onRefreshUnifiedAnalysis,
  includeAi = true,
  onToggleIncludeAi,
  errorSnapshot = EMPTY_ERROR_SNAPSHOT,
  networkSnapshot = EMPTY_NETWORK_SNAPSHOT,
  performanceSnapshot,
}: AssistantProps) {
  const response = unifiedAnalysis?.response ?? null;
  const syncStatus = unifiedAnalysis?.syncStatus;
  const enrichment = response?.aiEnrichment ?? null;

  const localIssues = deriveUnifiedIssues(errorSnapshot, networkSnapshot);
  const hasPerfData = Boolean(
    performanceSnapshot &&
      (performanceSnapshot.navigations.length > 0 ||
        performanceSnapshot.resources.length > 0 ||
        performanceSnapshot.longTasks.length > 0 ||
        performanceSnapshot.lcp.value !== null ||
        performanceSnapshot.inp.value !== null ||
        performanceSnapshot.cls.value !== null)
  );
  const hasLocalTelemetry =
    localIssues.length > 0 ||
    errorSnapshot.errors.length > 0 ||
    networkSnapshot.requests.length > 0 ||
    hasPerfData;

  const statusDescriptor = resolveAssistantStatus({
    includeAi,
    syncStatus,
    response,
    hasLocalTelemetry,
  });

  const isSyncing = syncStatus?.state === "syncing";
  const isBackendConnectionError = syncStatus?.state === "error";
  const hasSuccessfulAi = enrichment?.status === "successful";
  const hasOverallSummary = hasNonEmptyText(enrichment?.executiveSummary);
  const hasBeginnerExplanation = hasNonEmptyText(
    enrichment?.beginnerExplanation
  );
  const hasTechnicalExplanation = hasNonEmptyText(
    enrichment?.technicalExplanation
  );
  const isEmptyAiResponse =
    hasSuccessfulAi &&
    !hasOverallSummary &&
    !hasBeginnerExplanation &&
    !hasTechnicalExplanation &&
    (enrichment?.hypotheses?.length ?? 0) === 0 &&
    (enrichment?.recommendedActions?.length ?? 0) === 0 &&
    (enrichment?.verificationSteps?.length ?? 0) === 0;

  const specialistEntries = [
    enrichment?.specialistStatuses?.javascript
      ? {
          id: "javascript",
          label: "JavaScript Analyst",
          status: enrichment.specialistStatuses.javascript,
        }
      : null,
    enrichment?.specialistStatuses?.network
      ? {
          id: "network",
          label: "Network Analyst",
          status: enrichment.specialistStatuses.network,
        }
      : null,
    enrichment?.specialistStatuses?.performance
      ? {
          id: "performance",
          label: "Performance Analyst",
          status: enrichment.specialistStatuses.performance,
        }
      : null,
    enrichment?.specialistStatuses?.supervisor
      ? {
          id: "supervisor",
          label: "Supervisor",
          status: enrichment.specialistStatuses.supervisor,
        }
      : null,
  ].filter(
    (entry): entry is { id: string; label: string; status: string } =>
      entry !== null
  );

  const deterministicIssues: readonly Issue[] = response
    ? response.validatedIssues
    : localIssues;
  const deterministicIssueCount = response
    ? response.summary.issueCount
    : localIssues.length;
  const deterministicJsCount = response
    ? response.summary.javascriptErrorCount
    : errorSnapshot.errors.length;
  const deterministicFailedNetwork = response
    ? response.summary.failedNetworkCount
    : networkSnapshot.requests.filter(
        (req) => req.confirmedFailure || req.statusCode >= 400
      ).length;
  const deterministicPerfFindingsCount = response
    ? response.summary.performanceFindingCount
    : null;
  const deterministicPerfAssessment = response
    ? formatAssessmentText(response.summary.overallPerformanceAssessment)
    : "Unavailable";

  const showRetryAction =
    Boolean(onRefreshUnifiedAnalysis) &&
    (statusDescriptor.category === "error" ||
      statusDescriptor.category === "unavailable" ||
      enrichment?.retryable === true ||
      isEmptyAiResponse);

  return (
    <div className="dl-assistant" data-testid="ai-assistant-view">
      <section
        className="dl-panel dl-assistant-controls-panel"
        aria-labelledby="assistant-heading"
      >
        <div className="dl-panel-header">
          <div className="dl-assistant-heading-group">
            <div className="dl-assistant-title-row">
              <span className="dl-assistant-badge-icon" aria-hidden="true">
                <Sparkles size={16} strokeWidth={2} />
              </span>
              <h2 id="assistant-heading" className="dl-panel-title">
                AI Debugging Assistant
              </h2>
            </div>
            <p className="dl-panel-subtitle">
              Sanitized explanations layered over DevLens deterministic rules —
              built to stay readable while preserving technical accuracy.
            </p>
          </div>

          <div className="dl-unified-header-actions">
            {syncStatus && (
              <BackendSyncBadge
                status={syncStatus}
                scopeLabel="AI assistant"
              />
            )}
            {onRefreshUnifiedAnalysis && (
              <button
                type="button"
                className="dl-secondary-button"
                onClick={onRefreshUnifiedAnalysis}
                disabled={isSyncing}
                aria-busy={isSyncing}
              >
                {isSyncing ? (
                  <Loader2
                    size={14}
                    strokeWidth={2}
                    className="dl-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
                )}
                <span>
                  {isSyncing
                    ? includeAi
                      ? "Analyzing AI..."
                      : "Validating..."
                    : showRetryAction
                      ? "Retry AI"
                      : "Analyze Now"}
                </span>
              </button>
            )}
          </div>
        </div>

        <div className="dl-panel-body dl-assistant-controls-body">
          {onToggleIncludeAi && (
            <div className="dl-unified-optin-row">
              <label className="dl-unified-optin-toggle">
                <input
                  type="checkbox"
                  checked={includeAi}
                  onChange={(event) => onToggleIncludeAi(event.target.checked)}
                />
                <span>Include AI enrichment (opt-in)</span>
              </label>
              <p className="dl-unified-optin-note">
                Enabled by default. Uncheck to run local deterministic analysis
                only; when enabled, only redacted and bounded diagnostic
                summaries are shared with the backend AI pipeline.
              </p>
            </div>
          )}

          <div
            className={`dl-assistant-status-card ${statusDescriptor.toneClass}`}
            role="status"
            aria-label="AI analysis status"
            aria-busy={isSyncing}
          >
            <div className="dl-assistant-status-main">
              <div className="dl-assistant-status-badges">
                <span className="dl-assistant-status-pill">
                  {statusDescriptor.category === "syncing" && (
                    <Loader2
                      size={14}
                      strokeWidth={2}
                      className="dl-spin"
                      aria-hidden="true"
                    />
                  )}
                  {statusDescriptor.category === "completed" && (
                    <CheckCircle2 size={14} strokeWidth={2} aria-hidden="true" />
                  )}
                  {(statusDescriptor.category === "unavailable" ||
                    statusDescriptor.category === "error") && (
                    <AlertCircle size={14} strokeWidth={2} aria-hidden="true" />
                  )}
                  {statusDescriptor.category === "disabled" && (
                    <WifiOff size={14} strokeWidth={2} aria-hidden="true" />
                  )}
                  {statusDescriptor.category === "partial" && (
                    <Cpu size={14} strokeWidth={2} aria-hidden="true" />
                  )}
                  <span>{statusDescriptor.label}</span>
                </span>

                {statusDescriptor.secondaryLabel && (
                  <span className="dl-assistant-secondary-pill">
                    <ShieldCheck size={13} strokeWidth={2} aria-hidden="true" />
                    <span>{statusDescriptor.secondaryLabel}</span>
                  </span>
                )}

                {isBackendConnectionError && (
                  <span className="dl-assistant-connection-chip">
                    Backend connection failure
                  </span>
                )}

                {enrichment?.reasonCode && (
                  <span className="dl-assistant-meta-chip">
                    {enrichment.reasonCode}
                  </span>
                )}
              </div>

              <p className="dl-assistant-status-description">
                {statusDescriptor.description}
              </p>

              {specialistEntries.length > 0 && (
                <div
                  className="dl-assistant-specialist-strip"
                  aria-label="Specialist processing status"
                >
                  {specialistEntries.map((spec) => (
                    <span
                      key={spec.id}
                      className={`dl-specialist-status-chip dl-specialist-status--${spec.status.toLowerCase()}`}
                    >
                      <strong>{spec.label}:</strong> {spec.status}
                    </span>
                  ))}
                </div>
              )}

              {enrichment?.contextMetadata && (
                <p className="dl-assistant-privacy-meta">
                  Privacy guard applied:{" "}
                  {enrichment.contextMetadata.redactedFieldsCount} redacted{" "}
                  {enrichment.contextMetadata.redactedFieldsCount === 1
                    ? "field"
                    : "fields"}{" "}
                  • {enrichment.contextMetadata.serializedSizeBytes} bytes
                  bounded context
                </p>
              )}
            </div>
          </div>

          {isSyncing && !hasSuccessfulAi && (
            <div
              className="dl-assistant-loading-banner"
              role="status"
              aria-live="polite"
            >
              <Loader2
                size={15}
                strokeWidth={2}
                className="dl-spin"
                aria-hidden="true"
              />
              <p>
                {includeAi
                  ? "Sanitizing telemetry and awaiting AI specialist analysis. Deterministic local measurements remain accessible below."
                  : "Validating local telemetry deterministically..."}
              </p>
            </div>
          )}
        </div>
      </section>

      {hasSuccessfulAi && (
        <section
          className="dl-assistant-explanations-section"
          aria-label="AI debugging explanations"
        >
          {isEmptyAiResponse && (
            <div
              className="dl-panel dl-assistant-empty-ai-banner"
              role="note"
              aria-label="Empty AI response"
            >
              <p className="dl-assistant-explanation-text">
                AI analysis returned an empty response with no explanations,
                hypotheses, recommendations, or verification steps. Deterministic
                findings remain active below.
              </p>
            </div>
          )}
          <article
            className="dl-panel dl-assistant-summary-card"
            aria-labelledby="assistant-overall-summary-heading"
          >
            <div className="dl-panel-header">
              <div className="dl-assistant-card-title-wrap">
                <Sparkles size={15} strokeWidth={2} aria-hidden="true" />
                <div>
                  <h3
                    id="assistant-overall-summary-heading"
                    className="dl-panel-title"
                  >
                    Overall debugging summary
                  </h3>
                  <p className="dl-panel-subtitle">
                    Concise overview of the current debugging situation from
                    sanitized evidence.
                  </p>
                </div>
              </div>
              <span className="dl-placeholder-tag">AI Overview</span>
            </div>
            <div className="dl-panel-body">
              {hasOverallSummary ? (
                <p className="dl-assistant-explanation-text">
                  {enrichment.executiveSummary}
                </p>
              ) : (
                <p className="dl-assistant-missing-copy">
                  Overall debugging summary was not provided in this response.
                </p>
              )}
            </div>
          </article>

          <div className="dl-assistant-explanations-grid">
            <article
              className="dl-panel dl-assistant-detail-card"
              aria-labelledby="assistant-beginner-heading"
            >
              <div className="dl-panel-header">
                <div className="dl-assistant-card-title-wrap">
                  <BookOpen size={15} strokeWidth={2} aria-hidden="true" />
                  <div>
                    <h3
                      id="assistant-beginner-heading"
                      className="dl-panel-title"
                    >
                      Beginner-friendly explanation
                    </h3>
                    <p className="dl-panel-subtitle">
                      Plain-language context on what is happening.
                    </p>
                  </div>
                </div>
              </div>
              <div className="dl-panel-body">
                {hasBeginnerExplanation ? (
                  <p className="dl-assistant-explanation-text">
                    {enrichment.beginnerExplanation}
                  </p>
                ) : (
                  <p className="dl-assistant-missing-copy">
                    Beginner-friendly explanation was not returned for this
                    response.
                  </p>
                )}
              </div>
            </article>

            <article
              className="dl-panel dl-assistant-detail-card"
              aria-labelledby="assistant-technical-heading"
            >
              <div className="dl-panel-header">
                <div className="dl-assistant-card-title-wrap">
                  <Code2 size={15} strokeWidth={2} aria-hidden="true" />
                  <div>
                    <h3
                      id="assistant-technical-heading"
                      className="dl-panel-title"
                    >
                      Technical explanation
                    </h3>
                    <p className="dl-panel-subtitle">
                      Developer execution context and technical diagnostics.
                    </p>
                  </div>
                </div>
              </div>
              <div className="dl-panel-body">
                {hasTechnicalExplanation ? (
                  <p className="dl-assistant-explanation-text">
                    {enrichment.technicalExplanation}
                  </p>
                ) : (
                  <p className="dl-assistant-missing-copy">
                    Technical explanation was not returned for this response.
                  </p>
                )}
              </div>
            </article>
          </div>

          <HypothesisEvidenceSection
            hypotheses={enrichment.hypotheses ?? []}
            counterEvidenceNotes={enrichment.counterEvidenceNotes ?? []}
            unresolvedIssues={enrichment.unresolvedIssues ?? []}
          />

          <RecommendationVerificationSection
            recommendedActions={enrichment.recommendedActions ?? []}
            verificationSteps={enrichment.verificationSteps ?? []}
            hypotheses={enrichment.hypotheses ?? []}
          />

          {enrichment.warnings && enrichment.warnings.length > 0 && (
            <section
              className="dl-panel dl-assistant-notes-card"
              aria-label="AI analysis limitations and notes"
            >
              <h3 className="dl-unified-subheading">
                Scope &amp; Missing Data Notes
              </h3>
              <ul className="dl-unified-warnings">
                {enrichment.warnings.map((warning, idx) => (
                  <li key={`${idx}-${warning}`}>{warning}</li>
                ))}
              </ul>
            </section>
          )}
        </section>
      )}

      <section
        className="dl-panel dl-assistant-deterministic-card"
        aria-labelledby="assistant-deterministic-heading"
      >
        <div className="dl-panel-header">
          <div>
            <h3
              id="assistant-deterministic-heading"
              className="dl-panel-title"
            >
              Deterministic Baseline Snapshot
            </h3>
            <p className="dl-panel-subtitle">
              Local rule-based measurements and severities remain intact
              regardless of AI availability.
            </p>
          </div>
          <span className="dl-placeholder-tag">
            {response ? "Backend + Local Verified" : "Local Rules"}
          </span>
        </div>

        <div className="dl-panel-body dl-assistant-deterministic-body">
          <div className="dl-unified-summary-grid">
            <div className="dl-unified-summary-item">
              <span className="dl-unified-summary-label">Issues Detected</span>
              <strong className="dl-unified-summary-value">
                {deterministicIssueCount}
              </strong>
            </div>
            <div className="dl-unified-summary-item">
              <span className="dl-unified-summary-label">JS Errors</span>
              <strong className="dl-unified-summary-value">
                {deterministicJsCount}
              </strong>
            </div>
            <div className="dl-unified-summary-item">
              <span className="dl-unified-summary-label">Failed Network</span>
              <strong className="dl-unified-summary-value">
                {deterministicFailedNetwork}
              </strong>
            </div>
            <div className="dl-unified-summary-item">
              <span className="dl-unified-summary-label">
                Performance Findings
              </span>
              <strong className="dl-unified-summary-value">
                {deterministicPerfFindingsCount !== null
                  ? deterministicPerfFindingsCount
                  : "Local only"}
              </strong>
            </div>
            <div className="dl-unified-summary-item">
              <span className="dl-unified-summary-label">
                Performance Status
              </span>
              <strong className="dl-unified-summary-value">
                {deterministicPerfAssessment}
              </strong>
            </div>
          </div>

          {deterministicIssues.length > 0 ? (
            <ul
              className="dl-unified-finding-list"
              aria-label="Active deterministic findings"
            >
              {deterministicIssues.slice(0, 4).map((issue) => (
                <li
                  key={issue.fingerprint || issue.id}
                  className="dl-unified-finding-card"
                >
                  <div className="dl-unified-finding-head">
                    <span className="dl-unified-finding-title">
                      {issue.title}
                      {issue.occurrenceCount > 1
                        ? ` (${issue.occurrenceCount}x)`
                        : ""}
                    </span>
                    <StatusBadge variant={toBadgeSeverity(issue.severity)} />
                  </div>
                  <p className="dl-unified-finding-desc">{issue.message}</p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="dl-unified-empty-note">
              {hasLocalTelemetry || response
                ? "No JavaScript errors or failed network issues detected in the deterministic baseline."
                : "No diagnostic telemetry has been captured for this page yet."}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
