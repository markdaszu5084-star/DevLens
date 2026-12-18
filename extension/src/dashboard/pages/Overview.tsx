import { useState } from "react";
import {
  Activity,
  AlertTriangle,
  FilterX,
  Gauge,
  Network,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import { summarizeNetworkRequests } from "../../analysis/issue-detector";
import type { OverallPerformanceAssessment } from "../../analysis/performance-analysis-engine";
import type {
  CollectorState,
  ErrorCollectorSnapshot,
  Issue,
  IssueSeverity,
  NetworkCollectorSnapshot,
  PerformanceCollectorSnapshot,
  UnifiedAnalysisState,
} from "../../shared/types";
import { BackendSyncBadge } from "../components/BackendSyncBadge";
import { IssueDetailsPanel } from "../components/IssueDetailsPanel";
import { IssueTable } from "../components/IssueTable";
import { StatCard } from "../components/StatCard";
import { StatusBadge } from "../components/StatusBadge";
import {
  ISSUE_SEVERITY_OPTIONS,
  ISSUE_SORT_OPTIONS,
  ISSUE_SOURCE_OPTIONS,
  deriveUnifiedIssues,
  filterAndSortUnifiedIssues,
  formatIssuePriorityLabel,
  getIssueSelectionKey,
  mapUnifiedIssueToIssueItem,
  resolveSelectedIssue,
  summarizeUnifiedIssues,
  toBadgeSeverity,
  type IssueSeverityFilter,
  type IssueSortBy,
  type IssueSourceFilter,
} from "../utils/issue-presentation";

interface HealthRow {
  id: string;
  label: string;
  status: string;
  tone: "healthy" | "awaiting" | "alert";
  icon: LucideIcon;
}

interface ActivityEvent {
  id: string;
  title: string;
  detail: string;
  timestamp: string;
}

export interface OverviewProps {
  errorSnapshot: ErrorCollectorSnapshot;
  networkSnapshot?: NetworkCollectorSnapshot;
  performanceSnapshot?: PerformanceCollectorSnapshot;
  unifiedAnalysis?: UnifiedAnalysisState;
  onRefreshUnifiedAnalysis?: () => void;
  includeAi?: boolean;
  onToggleIncludeAi?: (enabled: boolean) => void;
}

const EMPTY_NETWORK_SNAPSHOT: NetworkCollectorSnapshot = {
  state: "idle",
  requests: [],
};

const SEVERITY_ORDER: readonly IssueSeverity[] = [
  "critical",
  "high",
  "medium",
  "low",
];

function getCollectorHealthStatus(
  state: CollectorState
): Pick<HealthRow, "status" | "tone"> {
  switch (state) {
    case "active":
      return { status: "Active", tone: "healthy" };
    case "error":
      return { status: "Unavailable", tone: "alert" };
    case "stopped":
      return { status: "Stopped", tone: "awaiting" };
    case "idle":
      return { status: "Initializing", tone: "awaiting" };
  }
}

function formatRecentActivityEvent(issue: Issue): ActivityEvent {
  const occurrences =
    issue.occurrenceCount > 1 ? ` (${issue.occurrenceCount}x)` : "";
  const eventTime = issue.lastSeen ?? issue.timestamp;

  if (issue.metadata?.kind === "javascript") {
    const label = issue.metadata.errorType
      ? `${issue.metadata.errorType}: ${issue.message}`
      : issue.message;
    const detail = issue.metadata.filename
      ? issue.metadata.lineNumber !== undefined
        ? `${issue.metadata.filename}:${issue.metadata.lineNumber}`
        : issue.metadata.filename
      : "Location unavailable";

    return {
      id: getIssueSelectionKey(issue),
      title: `${label}${occurrences}`,
      detail,
      timestamp: new Date(eventTime).toLocaleTimeString(),
    };
  }

  return {
    id: getIssueSelectionKey(issue),
    title: `${issue.title}${occurrences}`,
    detail: issue.message,
    timestamp: new Date(eventTime).toLocaleTimeString(),
  };
}

function formatPerformanceAssessmentLabel(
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

export function Overview({
  errorSnapshot,
  networkSnapshot = EMPTY_NETWORK_SNAPSHOT,
  performanceSnapshot,
  unifiedAnalysis,
  onRefreshUnifiedAnalysis,
  includeAi = true,
  onToggleIncludeAi,
}: OverviewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<IssueSourceFilter>("all");
  const [severityFilter, setSeverityFilter] =
    useState<IssueSeverityFilter>("all");
  const [sortBy, setSortBy] = useState<IssueSortBy>("priority");
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);

  const unifiedIssues = deriveUnifiedIssues(errorSnapshot, networkSnapshot);
  const summary = summarizeUnifiedIssues(unifiedIssues);

  const networkSummary = summarizeNetworkRequests(networkSnapshot.requests);
  const failedRequestCount =
    networkSummary.clientErrors +
    networkSummary.serverErrors +
    networkSummary.networkFailures;

  const hasActiveFilters =
    searchQuery.trim() !== "" ||
    sourceFilter !== "all" ||
    severityFilter !== "all";

  const filteredIssues = filterAndSortUnifiedIssues(unifiedIssues, {
    searchQuery,
    source: sourceFilter,
    severity: severityFilter,
    sortBy,
  });
  const tableItems = filteredIssues.map(mapUnifiedIssueToIssueItem);

  const selectedIssue = resolveSelectedIssue(unifiedIssues, selectedIssueKey);

  const isInitializing =
    errorSnapshot.state === "idle" && networkSnapshot.state === "idle";

  const recentActivity: ActivityEvent[] = [...unifiedIssues]
    .sort((a, b) => (b.lastSeen ?? b.timestamp) - (a.lastSeen ?? a.timestamp))
    .slice(0, 5)
    .map(formatRecentActivityEvent);

  const jsMonitorHealth = getCollectorHealthStatus(errorSnapshot.state);
  const networkMonitorHealth = getCollectorHealthStatus(networkSnapshot.state);
  const hasPerfData = Boolean(
    performanceSnapshot &&
      (performanceSnapshot.navigations.length > 0 ||
        performanceSnapshot.resources.length > 0 ||
        performanceSnapshot.longTasks.length > 0 ||
        performanceSnapshot.lcp.value !== null ||
        performanceSnapshot.inp.value !== null ||
        performanceSnapshot.cls.value !== null)
  );
  const perfMonitorHealth = performanceSnapshot
    ? performanceSnapshot.state === "active" && !hasPerfData
      ? { status: "Awaiting data", tone: "awaiting" as const }
      : getCollectorHealthStatus(performanceSnapshot.state)
    : { status: "Awaiting data", tone: "awaiting" as const };

  const healthItems: readonly HealthRow[] = [
    {
      id: "overall",
      label: "Overall status",
      status:
        summary.totalIssues === 0
          ? "No issues detected"
          : `${summary.totalIssues} ${summary.totalIssues === 1 ? "issue" : "issues"} detected`,
      tone: summary.totalIssues === 0 ? "healthy" : "alert",
      icon: summary.totalIssues === 0 ? ShieldCheck : ShieldAlert,
    },
    {
      id: "javascript",
      label: "JavaScript monitoring",
      status: jsMonitorHealth.status,
      tone: jsMonitorHealth.tone,
      icon: AlertTriangle,
    },
    {
      id: "network",
      label: "Network monitoring",
      status: networkMonitorHealth.status,
      tone: networkMonitorHealth.tone,
      icon: Network,
    },
    {
      id: "performance",
      label: "Performance monitoring",
      status: perfMonitorHealth.status,
      tone: perfMonitorHealth.tone,
      icon: Gauge,
    },
  ];

  const unifiedResponse = unifiedAnalysis?.response ?? null;
  const unifiedSyncStatus = unifiedAnalysis?.syncStatus;

  const handleClearFilters = () => {
    setSearchQuery("");
    setSourceFilter("all");
    setSeverityFilter("all");
  };

  const handleSelectIssue = (issueKey: string) => {
    setSelectedIssueKey((prev) => (prev === issueKey ? null : issueKey));
  };

  return (
    <div className="dl-overview">
      <section className="dl-stats-grid" aria-label="Diagnostic summary">
        <StatCard
          title="Total Issues"
          value={summary.totalIssues}
          icon={ShieldAlert}
          description="Grouped issues across JS & Network"
          tone="blue"
        />
        <StatCard
          title="JavaScript Errors"
          value={summary.jsIssueCount}
          icon={AlertTriangle}
          description="Runtime exceptions & promise rejections"
          tone="red"
        />
        <StatCard
          title="Network Issues"
          value={summary.networkIssueCount}
          icon={WifiOff}
          description={`${failedRequestCount} failed HTTP ${failedRequestCount === 1 ? "request" : "requests"} grouped`}
          tone="amber"
        />
        <StatCard
          title="Critical & High"
          value={summary.criticalAndHighIssues.length}
          icon={Gauge}
          description={`${summary.severityDistribution.critical} Critical • ${summary.severityDistribution.high} High`}
          tone="purple"
        />
      </section>

      <div className="dl-overview-split">
        <section className="dl-panel" aria-labelledby="system-health-heading">
          <div className="dl-panel-header">
            <div>
              <h2 id="system-health-heading" className="dl-panel-title">
                System Health & Severity
              </h2>
              <p className="dl-panel-subtitle">
                Live collector status and severity distribution across detected
                issues.
              </p>
            </div>
            <span className="dl-placeholder-tag">
              {errorSnapshot.state === "active" ||
              networkSnapshot.state === "active"
                ? "Live"
                : "Status"}
            </span>
          </div>

          {errorSnapshot.state === "error" && errorSnapshot.lastErrorMessage && (
            <div className="dl-alert-notice" role="alert">
              JavaScript collector: {errorSnapshot.lastErrorMessage}
            </div>
          )}

          {networkSnapshot.state === "error" &&
            networkSnapshot.lastErrorMessage && (
              <div className="dl-alert-notice" role="alert">
                Network collector: {networkSnapshot.lastErrorMessage}
              </div>
            )}

          <ul className="dl-health-list">
            {healthItems.map((item) => {
              const Icon = item.icon;
              return (
                <li key={item.id} className="dl-health-item">
                  <div className="dl-health-label-group">
                    <span className="dl-health-icon" aria-hidden="true">
                      <Icon size={15} strokeWidth={2} />
                    </span>
                    <span className="dl-health-label">{item.label}</span>
                  </div>

                  <span
                    className={`dl-health-state dl-health-state--${item.tone}`}
                  >
                    <span className="dl-health-dot" aria-hidden="true" />
                    <span>{item.status}</span>
                  </span>
                </li>
              );
            })}
          </ul>

          <div
            className="dl-severity-dist"
            aria-label="Severity distribution"
          >
            {SEVERITY_ORDER.map((level) => (
              <div key={level} className="dl-severity-dist-item">
                <StatusBadge variant={toBadgeSeverity(level)} />
                <span className="dl-severity-dist-count">
                  {summary.severityDistribution[level]}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="dl-panel" aria-labelledby="recent-activity-heading">
          <div className="dl-panel-header">
            <div>
              <h2 id="recent-activity-heading" className="dl-panel-title">
                Priority Highlights & Recent Issues
              </h2>
              <p className="dl-panel-subtitle">
                High-impact findings and most recently updated issues.
              </p>
            </div>
          </div>

          {summary.criticalAndHighIssues.length > 0 && (
            <div className="dl-priority-highlights">
              <div className="dl-priority-highlights-label">
                Critical & High-Priority Summary
              </div>
              <ul className="dl-priority-highlight-list">
                {summary.criticalAndHighIssues.slice(0, 3).map((issue) => {
                  const issueKey = getIssueSelectionKey(issue);
                  return (
                    <li key={issueKey}>
                      <button
                        type="button"
                        className={`dl-priority-highlight-btn ${
                          selectedIssueKey === issueKey ? "is-selected" : ""
                        }`}
                        onClick={() => handleSelectIssue(issueKey)}
                      >
                        <span className="dl-priority-highlight-title">
                          {issue.title}
                          {issue.occurrenceCount > 1
                            ? ` (${issue.occurrenceCount}x)`
                            : ""}
                        </span>
                        <span className="dl-priority-highlight-badges">
                          <span className="dl-priority-pill">
                            {formatIssuePriorityLabel(issue)}
                          </span>
                          <StatusBadge
                            variant={toBadgeSeverity(issue.severity)}
                          />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {recentActivity.length === 0 ? (
            <div className="dl-activity-empty" role="status">
              <div className="dl-timeline-track" aria-hidden="true">
                <span className="dl-timeline-node">
                  <Activity size={15} strokeWidth={2} />
                </span>
                <span className="dl-timeline-line" />
              </div>
              <div className="dl-activity-empty-copy">
                <h3 className="dl-activity-empty-title">
                  {isInitializing
                    ? "Connecting to DevTools collectors..."
                    : "No recent issues detected"}
                </h3>
                <p className="dl-activity-empty-description">
                  Recent JavaScript errors and failed network requests will
                  appear here with occurrence counts and timestamps.
                </p>
              </div>
            </div>
          ) : (
            <ol className="dl-timeline">
              {recentActivity.map((event) => (
                <li key={event.id} className="dl-timeline-item">
                  <span className="dl-timeline-bullet" aria-hidden="true" />
                  <div className="dl-timeline-body">
                    <div className="dl-timeline-row">
                      <span className="dl-timeline-title">{event.title}</span>
                      <time className="dl-timeline-time">
                        {event.timestamp}
                      </time>
                    </div>
                    <p className="dl-timeline-detail">{event.detail}</p>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      <section className="dl-panel" aria-labelledby="overview-issues-heading">
        <div className="dl-panel-header">
          <div>
            <h2 id="overview-issues-heading" className="dl-panel-title">
              Unified Issues
            </h2>
            <p className="dl-panel-subtitle">
              Deduplicated, severity-scored issues across JavaScript and Network
              collectors. Select any row to inspect debugging recommendations.
            </p>
          </div>

          <span className="dl-placeholder-tag" aria-live="polite">
            {hasActiveFilters
              ? `${filteredIssues.length} of ${summary.totalIssues} issues`
              : `${summary.totalIssues} ${summary.totalIssues === 1 ? "issue" : "issues"}`}
          </span>
        </div>

        <div className="dl-network-toolbar">
          <div className="dl-search-field">
            <Search
              size={14}
              strokeWidth={2}
              className="dl-search-icon"
              aria-hidden="true"
            />
            <input
              type="search"
              className="dl-search-input"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search by error message, URL, HTTP status, file, or category..."
              aria-label="Search unified issues"
            />
          </div>

          <div className="dl-filter-controls">
            <div
              className="dl-method-pills"
              role="group"
              aria-label="Filter by issue source"
            >
              {ISSUE_SOURCE_OPTIONS.map((option) => {
                const isActive = sourceFilter === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    className={`dl-filter-pill ${isActive ? "is-active" : ""}`}
                    aria-pressed={isActive}
                    onClick={() => setSourceFilter(option.value)}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>

            <div className="dl-filter-select-group">
              <div className="dl-select-wrap">
                <label htmlFor="overview-severity-filter" className="dl-sr-only">
                  Filter by severity
                </label>
                <select
                  id="overview-severity-filter"
                  className="dl-filter-select"
                  value={severityFilter}
                  onChange={(event) =>
                    setSeverityFilter(
                      event.target.value as IssueSeverityFilter
                    )
                  }
                >
                  {ISSUE_SEVERITY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="dl-select-wrap">
                <label htmlFor="overview-sort-by" className="dl-sr-only">
                  Sort issues
                </label>
                <select
                  id="overview-sort-by"
                  className="dl-filter-select"
                  value={sortBy}
                  onChange={(event) =>
                    setSortBy(event.target.value as IssueSortBy)
                  }
                >
                  {ISSUE_SORT_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="button"
                className="dl-secondary-button"
                onClick={handleClearFilters}
                disabled={!hasActiveFilters}
              >
                <FilterX size={14} strokeWidth={2} aria-hidden="true" />
                <span>Clear filters</span>
              </button>
            </div>
          </div>
        </div>

        <IssueTable
          issues={tableItems}
          selectedIssueId={selectedIssueKey}
          onSelectIssue={handleSelectIssue}
          isLoading={isInitializing}
          emptyTitle={
            hasActiveFilters ? "No matching issues" : "No issues detected"
          }
          emptyDescription={
            hasActiveFilters
              ? "No captured JavaScript or network issues match the active search query and filters."
              : "No uncaught JavaScript errors, unhandled Promise rejections, or failed network requests have been recorded for the inspected page yet."
          }
          emptyActionLabel={hasActiveFilters ? "Clear filters" : undefined}
          onEmptyAction={hasActiveFilters ? handleClearFilters : undefined}
        />
      </section>

      {selectedIssue && (
        <IssueDetailsPanel
          issue={selectedIssue}
          onClose={() => setSelectedIssueKey(null)}
        />
      )}

      {unifiedAnalysis && (
        <section
          className="dl-panel dl-unified-backend-panel"
          aria-labelledby="unified-backend-heading"
        >
          <div className="dl-panel-header">
            <div>
              <h2 id="unified-backend-heading" className="dl-panel-title">
                Backend Unified Analysis
              </h2>
              <p className="dl-panel-subtitle">
                Combined FastAPI validation across JavaScript errors, network
                requests, and performance telemetry.
              </p>
            </div>

            <div className="dl-unified-header-actions">
              {unifiedSyncStatus && (
                <BackendSyncBadge
                  status={unifiedSyncStatus}
                  scopeLabel="unified analysis"
                />
              )}
              {onRefreshUnifiedAnalysis && (
                <button
                  type="button"
                  className="dl-secondary-button"
                  onClick={onRefreshUnifiedAnalysis}
                  disabled={unifiedSyncStatus?.state === "syncing"}
                >
                  <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
                  <span>
                    {unifiedSyncStatus?.state === "syncing"
                      ? includeAi
                        ? "Running AI..."
                        : "Analyzing..."
                      : "Analyze Now"}
                  </span>
                </button>
              )}
            </div>
          </div>

          <div className="dl-panel-body dl-unified-body">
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
                  Enabled by default. Uncheck to run local deterministic
                  analysis only; enabling permits sanitized, bounded debugging
                  context to be processed by the configured backend AI provider.
                </p>
              </div>
            )}

            {unifiedSyncStatus?.state === "syncing" && (
              <div className="dl-unified-ai-status-box" role="status">
                <strong>
                  {includeAi
                    ? "Preparing sanitized AI context..."
                    : "Running backend validation..."}
                </strong>{" "}
                <span>Local deterministic diagnostics below remain active.</span>
              </div>
            )}

            {(unifiedSyncStatus?.state === "unavailable" ||
              unifiedSyncStatus?.state === "error") &&
              unifiedSyncStatus.errorMessage && (
                <div className="dl-alert-notice" role="status">
                  {unifiedSyncStatus.errorMessage} Local rule-based diagnostics
                  below remain active.
                </div>
              )}

            {unifiedResponse ? (
              <div className="dl-unified-results">
                <div className="dl-unified-meta-row">
                  <span className="dl-unified-meta-chip">
                    Deterministic: Completed (local-first validation)
                  </span>
                  <span className="dl-unified-meta-chip">
                    AI enrichment:{" "}
                    {unifiedResponse.aiEnrichment
                      ? `${unifiedResponse.aiEnrichment.status} (${
                          unifiedResponse.aiEnrichment.sanitizedContextApplied
                            ? "sanitized context"
                            : "deterministic only"
                        })`
                      : unifiedResponse.aiEnrichmentStatus === "not-configured"
                        ? "Not configured (deterministic rules)"
                        : unifiedResponse.aiEnrichmentStatus}
                  </span>
                  <span className="dl-unified-meta-chip">
                    Page: {unifiedResponse.pageUrl}
                  </span>
                </div>

                {unifiedResponse.aiEnrichment && (
                  <div
                    className={`dl-unified-ai-status-box dl-unified-ai-status-box--${unifiedResponse.aiEnrichment.status}`}
                    aria-label="AI enrichment status"
                    role="status"
                  >
                    <div className="dl-unified-ai-status-content">
                      <strong>
                        AI Enrichment ({unifiedResponse.aiEnrichment.status}):
                      </strong>{" "}
                      <span>{unifiedResponse.aiEnrichment.message}</span>
                      {unifiedResponse.aiEnrichment.reasonCode && (
                        <span className="dl-unified-ai-meta">
                          {" "}
                          [{unifiedResponse.aiEnrichment.reasonCode}]
                        </span>
                      )}
                      {unifiedResponse.aiEnrichment.contextMetadata && (
                        <span className="dl-unified-ai-meta">
                          {" "}
                          [Redacted fields:{" "}
                          {
                            unifiedResponse.aiEnrichment.contextMetadata
                              .redactedFieldsCount
                          }
                          , Context bytes:{" "}
                          {
                            unifiedResponse.aiEnrichment.contextMetadata
                              .serializedSizeBytes
                          }
                          ]
                        </span>
                      )}
                    </div>
                    {(unifiedResponse.aiEnrichment.retryable ||
                      unifiedResponse.aiEnrichment.status === "failed") &&
                      onRefreshUnifiedAnalysis && (
                        <button
                          type="button"
                          className="dl-secondary-button"
                          onClick={onRefreshUnifiedAnalysis}
                          disabled={unifiedSyncStatus?.state === "syncing"}
                        >
                          Retry AI
                        </button>
                      )}
                  </div>
                )}

                <div
                  className="dl-unified-summary-grid"
                  aria-label="Backend unified summary"
                >
                  <div className="dl-unified-summary-item">
                    <span className="dl-unified-summary-label">
                      Validated Issues
                    </span>
                    <strong className="dl-unified-summary-value">
                      {unifiedResponse.summary.issueCount}
                    </strong>
                  </div>
                  <div className="dl-unified-summary-item">
                    <span className="dl-unified-summary-label">
                      JS Errors Captured
                    </span>
                    <strong className="dl-unified-summary-value">
                      {unifiedResponse.summary.javascriptErrorCount}
                    </strong>
                  </div>
                  <div className="dl-unified-summary-item">
                    <span className="dl-unified-summary-label">
                      Network Failed / Total
                    </span>
                    <strong className="dl-unified-summary-value">
                      {unifiedResponse.summary.failedNetworkCount} /{" "}
                      {unifiedResponse.summary.networkRequestCount}
                    </strong>
                  </div>
                  <div className="dl-unified-summary-item">
                    <span className="dl-unified-summary-label">
                      Perf Findings
                    </span>
                    <strong className="dl-unified-summary-value">
                      {unifiedResponse.summary.performanceFindingCount}
                    </strong>
                  </div>
                  <div className="dl-unified-summary-item">
                    <span className="dl-unified-summary-label">
                      Overall Performance
                    </span>
                    <strong className="dl-unified-summary-value">
                      {formatPerformanceAssessmentLabel(
                        unifiedResponse.summary.overallPerformanceAssessment
                      )}
                    </strong>
                  </div>
                </div>

                {unifiedResponse.validatedIssues.length > 0 && (
                  <div className="dl-unified-list-block">
                    <h3 className="dl-unified-subheading">
                      Backend-Validated Issues (
                      {unifiedResponse.validatedIssues.length})
                    </h3>
                    <ul className="dl-unified-finding-list">
                      {Array.from(
                        new Map(
                          unifiedResponse.validatedIssues.map((item) => [
                            getIssueSelectionKey(item),
                            item,
                          ])
                        ).values()
                      )
                        .slice(0, 5)
                        .map((issue) => (
                          <li
                            key={getIssueSelectionKey(issue)}
                            className="dl-unified-finding-card"
                          >
                            <div className="dl-unified-finding-head">
                              <span className="dl-unified-finding-title">
                                {issue.title}
                                {issue.occurrenceCount > 1
                                  ? ` (${issue.occurrenceCount}x)`
                                  : ""}
                              </span>
                              <StatusBadge
                                variant={toBadgeSeverity(issue.severity)}
                              />
                            </div>
                            <p className="dl-unified-finding-desc">
                              {issue.message}
                            </p>
                            {issue.debuggingRecommendation && (
                              <p className="dl-unified-finding-rec">
                                <strong>Suggested check:</strong>{" "}
                                {issue.debuggingRecommendation.summary}
                              </p>
                            )}
                          </li>
                        ))}
                    </ul>
                  </div>
                )}

                {unifiedResponse.deterministicFindings.length > 0 && (
                  <div className="dl-unified-list-block">
                    <h3 className="dl-unified-subheading">
                      Backend Performance Findings (
                      {unifiedResponse.deterministicFindings.length})
                    </h3>
                    <ul className="dl-unified-finding-list">
                      {unifiedResponse.deterministicFindings
                        .slice(0, 5)
                        .map((finding) => (
                          <li
                            key={finding.id}
                            className="dl-unified-finding-card"
                          >
                            <div className="dl-unified-finding-head">
                              <span className="dl-unified-finding-title">
                                {finding.title}
                              </span>
                              <StatusBadge
                                variant={
                                  finding.severity === "critical"
                                    ? "Critical"
                                    : finding.severity === "high"
                                      ? "High"
                                      : finding.severity === "medium"
                                        ? "Medium"
                                        : "Low"
                                }
                              />
                            </div>
                            <p className="dl-unified-finding-desc">
                              <strong>{finding.metricOrResource}:</strong>{" "}
                              {finding.observedValue} —{" "}
                              {finding.simpleExplanation}
                            </p>
                            {finding.suggestedNextSteps.length > 0 && (
                              <p className="dl-unified-finding-rec">
                                <strong>Next step:</strong>{" "}
                                {finding.suggestedNextSteps[0]}
                              </p>
                            )}
                            {finding.supportingEvidence.length > 0 && (
                              <p className="dl-unified-finding-evidence">
                                <strong>Evidence:</strong>{" "}
                                {finding.supportingEvidence.join(" | ")}
                              </p>
                            )}
                          </li>
                        ))}
                    </ul>
                  </div>
                )}

                {unifiedResponse.validatedIssues.length === 0 &&
                  unifiedResponse.deterministicFindings.length === 0 && (
                    <p className="dl-unified-empty-note">
                      Backend validated captured telemetry with zero diagnostic
                      issues or performance warnings.
                    </p>
                  )}

                {unifiedResponse.warnings.length > 0 && (
                  <ul
                    className="dl-unified-warnings"
                    aria-label="Unified analysis warnings"
                  >
                    {unifiedResponse.warnings.map((warning, idx) => (
                      <li key={`${idx}-${warning}`}>{warning}</li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              unifiedSyncStatus?.state === "idle" && (
                <p className="dl-unified-empty-note">
                  Unified backend analysis runs automatically when JavaScript
                  errors, network requests, or performance metrics are captured.
                </p>
              )
            )}
          </div>
        </section>
      )}
    </div>
  );
}
