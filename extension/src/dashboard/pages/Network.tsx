import { useState, type KeyboardEvent } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FilterX,
  Network as NetworkIcon,
  Search,
  ServerCrash,
  ShieldCheck,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import {
  classifyNetworkStatusCategory,
  detectNetworkIssue,
  detectNetworkIssues,
  summarizeNetworkRequests,
} from "../../analysis/issue-detector";
import type {
  BackendSyncStatus,
  Issue,
  IssueCategory,
  NetworkCollectorSnapshot,
  NetworkRequest,
} from "../../shared/types";
import { BackendSyncBadge } from "../components/BackendSyncBadge";
import { RecommendationPanel } from "../components/RecommendationPanel";
import { StatCard } from "../components/StatCard";
import { StatusBadge } from "../components/StatusBadge";
import {
  deriveGroupedNetworkIssues,
  formatIssuePriorityLabel,
  getIssueSelectionKey,
  scoreNetworkRequestIssue,
  toBadgeSeverity,
} from "../utils/issue-presentation";
import {
  NETWORK_METHOD_OPTIONS,
  NETWORK_STATUS_OPTIONS,
  classifyHttpStatus,
  filterNetworkRequests,
  type NetworkMethodFilter,
  type NetworkStatusFilter,
} from "../hooks/useNetworkCollector";

const ISSUE_CATEGORY_LABEL_MAP: Record<
  Extract<IssueCategory, "client-error" | "server-error" | "network-failure">,
  { label: string; tone: string }
> = {
  "client-error": { label: "Client error", tone: "client-error" },
  "server-error": { label: "Server error", tone: "server-error" },
  "network-failure": { label: "Network failure", tone: "failed" },
};

export interface NetworkProps {
  networkSnapshot: NetworkCollectorSnapshot;
  onClearRequests: () => void;
  backendSyncStatus?: BackendSyncStatus;
}

function formatDetailStatus(request: NetworkRequest): string {
  if (request.hasStatusCode && request.statusCode > 0) {
    return request.statusText
      ? `${request.statusCode} ${request.statusText}`
      : String(request.statusCode);
  }
  if (request.confirmedFailure) {
    const detail = request.errorReason ?? request.statusText;
    return detail ? `0 (${detail})` : "0 (Network failure)";
  }
  return "Status unavailable";
}

export function Network({
  networkSnapshot,
  onClearRequests,
  backendSyncStatus,
}: NetworkProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [methodFilter, setMethodFilter] = useState<NetworkMethodFilter>("All");
  const [statusFilter, setStatusFilter] = useState<NetworkStatusFilter>("All");
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(
    null
  );
  const [expandedIssueKeys, setExpandedIssueKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const orderedRequests = [...networkSnapshot.requests]
    .reverse()
    .sort((a, b) => b.timestamp - a.timestamp);
  const summary = summarizeNetworkRequests(orderedRequests);
  const detectedIssues = detectNetworkIssues(orderedRequests);
  const groupedNetworkIssues: Issue[] =
    deriveGroupedNetworkIssues(orderedRequests);
  const suggestedActionByRequestId = new Map(
    detectedIssues.map((item) => [item.requestId, item.suggestedAction] as const)
  );
  const scoredIssueByRequestId = new Map(
    orderedRequests.flatMap((request) => {
      const scored = scoreNetworkRequestIssue(request);
      return scored ? [[request.id, scored] as const] : [];
    })
  );

  const hasActiveFilters =
    searchQuery.trim() !== "" ||
    methodFilter !== "All" ||
    statusFilter !== "All";

  const filteredRequests = filterNetworkRequests(orderedRequests, {
    searchQuery,
    method: methodFilter,
    status: statusFilter,
  });

  const selectedRequest =
    selectedRequestId !== null
      ? (orderedRequests.find((req) => req.id === selectedRequestId) ?? null)
      : null;

  const selectedStatusInfo = selectedRequest
    ? classifyHttpStatus(
        selectedRequest.statusCode,
        selectedRequest.hasStatusCode,
        selectedRequest.confirmedFailure
      )
    : null;
  const selectedCategory = selectedRequest
    ? classifyNetworkStatusCategory(selectedRequest)
    : null;
  const selectedIssue = selectedRequest
    ? detectNetworkIssue(selectedRequest)
    : null;
  const selectedScoredIssue = selectedRequest
    ? (scoredIssueByRequestId.get(selectedRequest.id) ?? null)
    : null;

  const handleClearFilters = () => {
    setSearchQuery("");
    setMethodFilter("All");
    setStatusFilter("All");
  };

  const handleClearRequests = () => {
    setSelectedRequestId(null);
    setExpandedIssueKeys(new Set());
    onClearRequests();
  };

  const toggleIssueExpanded = (issueKey: string) => {
    setExpandedIssueKeys((prev) => {
      const next = new Set(prev);
      if (next.has(issueKey)) {
        next.delete(issueKey);
      } else {
        next.add(issueKey);
      }
      return next;
    });
  };

  const handleRowSelect = (id: string) => {
    setSelectedRequestId((prev) => (prev === id ? null : id));
  };

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLTableRowElement>,
    id: string
  ) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handleRowSelect(id);
    }
  };

  return (
    <div className="dl-overview">
      <section className="dl-stats-grid" aria-label="Network summary">
        <StatCard
          title="Successful Requests"
          value={summary.successful}
          icon={CheckCircle2}
          description="2xx HTTP responses completed"
          tone="emerald"
        />
        <StatCard
          title="Client Errors"
          value={summary.clientErrors}
          icon={AlertCircle}
          description="4xx HTTP responses detected"
          tone="amber"
        />
        <StatCard
          title="Server Errors"
          value={summary.serverErrors}
          icon={ServerCrash}
          description="5xx HTTP responses detected"
          tone="red"
        />
        <StatCard
          title="Network Failures"
          value={summary.networkFailures}
          icon={WifiOff}
          description="Status 0 or confirmed failed requests"
          tone="purple"
        />
      </section>

      <section className="dl-panel" aria-labelledby="network-heading">
        <div className="dl-panel-header">
          <div>
            <h2 id="network-heading" className="dl-panel-title">
              Network Requests
            </h2>
            <p className="dl-panel-subtitle">
              Sanitized HTTP activity from the inspected page. Select any row to
              inspect request details.
            </p>
          </div>

          <div className="dl-panel-actions">
            {backendSyncStatus && (
              <BackendSyncBadge
                status={backendSyncStatus}
                scopeLabel="network requests"
              />
            )}
            <span className="dl-placeholder-tag" aria-live="polite">
              {hasActiveFilters
                ? `${filteredRequests.length} of ${summary.total} requests`
                : `${summary.total} ${summary.total === 1 ? "request" : "requests"}`}
              {summary.redirects > 0 ? ` • ${summary.redirects} 3xx` : ""}
            </span>
            <button
              type="button"
              className="dl-secondary-button"
              onClick={handleClearRequests}
              disabled={summary.total === 0}
            >
              <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
              <span>Clear</span>
            </button>
          </div>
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
              placeholder="Search by URL, method, or status code..."
              aria-label="Search network requests by URL, method, or status code"
            />
          </div>

          <div className="dl-filter-controls">
            <div
              className="dl-method-pills"
              role="group"
              aria-label="Filter by HTTP method"
            >
              {NETWORK_METHOD_OPTIONS.map((method) => {
                const isActive = methodFilter === method;
                return (
                  <button
                    key={method}
                    type="button"
                    className={`dl-filter-pill ${isActive ? "is-active" : ""}`}
                    aria-pressed={isActive}
                    onClick={() => setMethodFilter(method)}
                  >
                    {method}
                  </button>
                );
              })}
            </div>

            <div className="dl-select-wrap">
              <label htmlFor="network-status-filter" className="dl-sr-only">
                Filter by HTTP status category
              </label>
              <select
                id="network-status-filter"
                className="dl-filter-select"
                value={statusFilter}
                onChange={(event) =>
                  setStatusFilter(event.target.value as NetworkStatusFilter)
                }
              >
                {NETWORK_STATUS_OPTIONS.map((option) => (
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

        {networkSnapshot.state === "error" &&
          networkSnapshot.lastErrorMessage && (
            <div className="dl-alert-notice" role="alert">
              {networkSnapshot.lastErrorMessage}
            </div>
          )}

        {summary.total === 0 ? (
          <div className="dl-table-empty" role="status">
            <div className="dl-table-empty-icon" aria-hidden="true">
              <NetworkIcon size={22} strokeWidth={1.8} />
            </div>
            <h3 className="dl-table-empty-title">
              No network requests captured
            </h3>
            <p className="dl-table-empty-description">
              Reload the inspected page or trigger an API call while DevLens is
              open to monitor HTTP requests in real time.
            </p>
          </div>
        ) : filteredRequests.length === 0 ? (
          <div className="dl-table-empty" role="status">
            <div className="dl-table-empty-icon" aria-hidden="true">
              <FilterX size={22} strokeWidth={1.8} />
            </div>
            <h3 className="dl-table-empty-title">
              No matching network requests
            </h3>
            <p className="dl-table-empty-description">
              No captured requests match the current search query and active
              filters.
            </p>
            <button
              type="button"
              className="dl-secondary-button"
              onClick={handleClearFilters}
            >
              <FilterX size={14} strokeWidth={2} aria-hidden="true" />
              <span>Clear filters</span>
            </button>
          </div>
        ) : (
          <div className="dl-table-scroll">
            <table className="dl-issue-table dl-network-table">
              <thead>
                <tr>
                  <th scope="col">Method</th>
                  <th scope="col">URL</th>
                  <th scope="col">Status</th>
                  <th scope="col">Resource Type</th>
                  <th scope="col">Duration</th>
                  <th scope="col">Timestamp</th>
                </tr>
              </thead>
              <tbody>
                {filteredRequests.map((request) => {
                  const statusInfo = classifyHttpStatus(
                    request.statusCode,
                    request.hasStatusCode,
                    request.confirmedFailure
                  );
                  const statusDisplay =
                    request.hasStatusCode && request.statusCode > 0
                      ? String(request.statusCode)
                      : request.confirmedFailure
                        ? "ERR"
                        : "—";
                  const isSelected = selectedRequest?.id === request.id;

                  return (
                    <tr
                      key={request.id}
                      className={`dl-network-row ${
                        isSelected ? "is-selected" : ""
                      }`}
                      tabIndex={0}
                      aria-selected={isSelected}
                      onClick={() => handleRowSelect(request.id)}
                      onKeyDown={(event) =>
                        handleRowKeyDown(event, request.id)
                      }
                    >
                      <td>
                        <span className="dl-network-method">
                          {request.method}
                        </span>
                      </td>
                      <td className="dl-network-url-cell">
                        <span className="dl-network-url" title={request.url}>
                          {request.url}
                        </span>
                      </td>
                      <td>
                        <div className="dl-http-status">
                          <span className="dl-status-code">
                            {statusDisplay}
                          </span>
                          <span
                            className={`dl-net-badge dl-net-badge--${statusInfo.tone}`}
                          >
                            <span className="dl-badge-dot" aria-hidden="true" />
                            <span>{statusInfo.label}</span>
                          </span>
                        </div>
                      </td>
                      <td>
                        <span className="dl-issue-category">
                          {request.resourceType}
                        </span>
                      </td>
                      <td className="dl-network-duration">
                        {request.duration} ms
                      </td>
                      <td className="dl-network-time">
                        {new Date(request.timestamp).toLocaleTimeString()}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedRequest && selectedStatusInfo && selectedCategory && (
        <section
          className="dl-panel"
          aria-labelledby="request-details-heading"
        >
          <div className="dl-panel-header">
            <div>
              <h2 id="request-details-heading" className="dl-panel-title">
                Request Details
              </h2>
              <p className="dl-panel-subtitle">
                Sanitized metadata for the selected network request.
              </p>
            </div>

            <button
              type="button"
              className="dl-secondary-button"
              onClick={() => setSelectedRequestId(null)}
              aria-label="Close request details"
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
              <span>Close</span>
            </button>
          </div>

          <dl className="dl-detail-grid">
            <div className="dl-detail-item dl-detail-item--full">
              <dt className="dl-detail-label">Sanitized URL</dt>
              <dd className="dl-detail-value dl-detail-mono">
                {selectedRequest.url}
              </dd>
            </div>

            <div className="dl-detail-item">
              <dt className="dl-detail-label">HTTP Method</dt>
              <dd className="dl-detail-value">
                <span className="dl-network-method">
                  {selectedRequest.method}
                </span>
              </dd>
            </div>

            <div className="dl-detail-item">
              <dt className="dl-detail-label">Status Code & Text</dt>
              <dd className="dl-detail-value dl-detail-mono">
                {formatDetailStatus(selectedRequest)}
              </dd>
            </div>

            <div className="dl-detail-item">
              <dt className="dl-detail-label">Resource Type</dt>
              <dd className="dl-detail-value">
                <span className="dl-issue-category">
                  {selectedRequest.resourceType}
                </span>
              </dd>
            </div>

            <div className="dl-detail-item">
              <dt className="dl-detail-label">Request Duration</dt>
              <dd className="dl-detail-value dl-detail-mono">
                {selectedRequest.duration} ms
              </dd>
            </div>

            <div className="dl-detail-item">
              <dt className="dl-detail-label">Timestamp</dt>
              <dd className="dl-detail-value">
                {new Date(selectedRequest.timestamp).toLocaleString()}
              </dd>
            </div>

            <div className="dl-detail-item">
              <dt className="dl-detail-label">Classification</dt>
              <dd className="dl-detail-value">
                <span
                  className={`dl-net-badge dl-net-badge--${selectedStatusInfo.tone}`}
                >
                  <span className="dl-badge-dot" aria-hidden="true" />
                  <span>
                    {selectedCategory} (
                    {selectedRequest.success ? "Success" : "Failure"})
                  </span>
                </span>
              </dd>
            </div>
          </dl>

            {selectedIssue && (
            <div className="dl-detail-guidance">
              {selectedScoredIssue && (
                <p className="dl-net-issue-explanation">
                  <strong>Severity:</strong>{" "}
                  <StatusBadge
                    variant={toBadgeSeverity(selectedScoredIssue.severity)}
                  />
                </p>
              )}
              <p className="dl-net-issue-explanation">
                <strong>Diagnostic note:</strong> {selectedIssue.explanation}
              </p>
              {selectedScoredIssue?.debuggingRecommendation ? (
                <RecommendationPanel
                  recommendation={selectedScoredIssue.debuggingRecommendation}
                />
              ) : (
                <p className="dl-net-issue-action">
                  <strong>Next step:</strong> {selectedIssue.suggestedAction}
                </p>
              )}
            </div>
          )}
        </section>
      )}

      <section className="dl-panel" aria-labelledby="network-issues-heading">
        <div className="dl-panel-header">
          <div>
            <h2 id="network-issues-heading" className="dl-panel-title">
              Detected Network Issues
            </h2>
            <p className="dl-panel-subtitle">
              Rule-based diagnostics for 4xx, 5xx, and confirmed failed network
              requests.
            </p>
          </div>

          <span className="dl-placeholder-tag" aria-live="polite">
            {groupedNetworkIssues.length}{" "}
            {groupedNetworkIssues.length === 1 ? "issue" : "issues"}
          </span>
        </div>

        {groupedNetworkIssues.length === 0 ? (
          <div className="dl-table-empty" role="status">
            <div className="dl-table-empty-icon" aria-hidden="true">
              <ShieldCheck size={22} strokeWidth={1.8} />
            </div>
            <h3 className="dl-table-empty-title">
              No failed network requests detected
            </h3>
            <p className="dl-table-empty-description">
              Client errors (4xx), server errors (5xx), and confirmed network
              failures will appear here with debugging guidance.
            </p>
          </div>
        ) : (
          <ul className="dl-error-detail-list">
            {groupedNetworkIssues.map((issue) => {
              const netMeta =
                issue.metadata?.kind === "network" ? issue.metadata : undefined;
              const categoryInfo =
                issue.category === "client-error" ||
                issue.category === "server-error" ||
                issue.category === "network-failure"
                  ? ISSUE_CATEGORY_LABEL_MAP[issue.category]
                  : { label: "Network failure", tone: "failed" };
              const suggestedAction = netMeta
                ? suggestedActionByRequestId.get(netMeta.requestId)
                : undefined;
              const lastSeen = issue.lastSeen ?? issue.timestamp;
              const issueKey = getIssueSelectionKey(issue);
              const isExpanded = expandedIssueKeys.has(issueKey);
              const recommendationPanelId = `net-rec-${issue.id}`;

              return (
                <li key={issueKey} className="dl-error-detail-item">
                  <div className="dl-error-detail-top">
                    <div className="dl-error-detail-main">
                      {issue.debuggingRecommendation && (
                        <button
                          type="button"
                          className="dl-error-expand-btn"
                          onClick={() => toggleIssueExpanded(issueKey)}
                          aria-expanded={isExpanded}
                          aria-controls={recommendationPanelId}
                          aria-label={
                            isExpanded
                              ? `Collapse debugging guide for ${issue.title}`
                              : `Expand debugging guide for ${issue.title}`
                          }
                        >
                          {isExpanded ? (
                            <ChevronDown
                              size={15}
                              strokeWidth={2}
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronRight
                              size={15}
                              strokeWidth={2}
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      )}

                      <div className="dl-error-detail-heading">
                        <div className="dl-error-title-row">
                          <span className="dl-network-method">
                            {netMeta?.method ?? "GET"}
                          </span>
                          {netMeta?.statusCode !== undefined && (
                            <span className="dl-status-code">
                              HTTP {netMeta.statusCode}
                            </span>
                          )}
                          <span
                            className="dl-issue-name dl-net-issue-url"
                            title={netMeta?.url ?? issue.title}
                          >
                            {netMeta?.url ?? issue.title}
                          </span>
                        </div>

                        <p className="dl-net-issue-explanation">
                          {issue.message}
                        </p>
                        {issue.debuggingRecommendation ? (
                          <p className="dl-net-issue-action">
                            <strong>Next step:</strong>{" "}
                            {issue.debuggingRecommendation.debuggingActions[0] ??
                              suggestedAction}
                          </p>
                        ) : (
                          suggestedAction && (
                            <p className="dl-net-issue-action">
                              <strong>Next step:</strong> {suggestedAction}
                            </p>
                          )
                        )}
                        {issue.occurrenceCount > 1 && (
                          <div className="dl-error-meta-grid">
                            <span className="dl-error-meta-item">
                              <strong>Occurrences:</strong>{" "}
                              {issue.occurrenceCount}
                            </span>
                            <span className="dl-error-meta-item">
                              <strong>First seen:</strong>{" "}
                              {new Date(
                                issue.firstSeen ?? issue.timestamp
                              ).toLocaleTimeString()}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="dl-error-detail-badges">
                      <span className="dl-priority-pill">
                        {formatIssuePriorityLabel(issue)}
                      </span>
                      <StatusBadge variant={toBadgeSeverity(issue.severity)} />
                      <span
                        className={`dl-net-badge dl-net-badge--${categoryInfo.tone}`}
                      >
                        <span className="dl-badge-dot" aria-hidden="true" />
                        <span>{categoryInfo.label}</span>
                      </span>
                      <span className="dl-network-time">
                        {new Date(lastSeen).toLocaleTimeString()}
                      </span>
                    </div>
                  </div>

                  {isExpanded && issue.debuggingRecommendation && (
                    <div
                      id={recommendationPanelId}
                      className="dl-error-stack-panel"
                    >
                      <RecommendationPanel
                        recommendation={issue.debuggingRecommendation}
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
