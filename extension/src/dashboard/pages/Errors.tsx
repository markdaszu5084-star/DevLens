import { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  Trash2,
} from "lucide-react";
import type {
  BackendSyncStatus,
  ErrorCollectorSnapshot,
  Issue,
  JavaScriptIssueMetadata,
} from "../../shared/types";
import { BackendSyncBadge } from "../components/BackendSyncBadge";
import { RecommendationPanel } from "../components/RecommendationPanel";
import { StatusBadge } from "../components/StatusBadge";
import {
  deriveGroupedJavaScriptIssues,
  formatIssuePriorityLabel,
  getIssueSelectionKey,
  toBadgeSeverity,
  toBadgeStatus,
} from "../utils/issue-presentation";

export interface ErrorsProps {
  errorSnapshot: ErrorCollectorSnapshot;
  onClearErrors: () => void;
  backendSyncStatus?: BackendSyncStatus;
}

function getDisplayErrorType(
  issue: Issue,
  meta?: JavaScriptIssueMetadata
): string {
  if (meta?.errorType) {
    return meta.errorType;
  }
  return issue.category === "unhandled-rejection"
    ? "UnhandledRejection"
    : "Error";
}

function formatLineAndColumn(meta?: JavaScriptIssueMetadata): string {
  if (meta?.lineNumber !== undefined && meta?.columnNumber !== undefined) {
    return `Line ${meta.lineNumber}, Col ${meta.columnNumber}`;
  }
  if (meta?.lineNumber !== undefined) {
    return `Line ${meta.lineNumber}`;
  }
  return "Line/Col unavailable";
}

export function Errors({
  errorSnapshot,
  onClearErrors,
  backendSyncStatus,
}: ErrorsProps) {
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [isConfirmingClear, setIsConfirmingClear] = useState(false);

  const orderedErrors = deriveGroupedJavaScriptIssues(errorSnapshot.errors).sort(
    (a, b) => (b.lastSeen ?? b.timestamp) - (a.lastSeen ?? a.timestamp)
  );
  const hasErrors = orderedErrors.length > 0;

  const toggleExpanded = (issueKey: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(issueKey)) {
        next.delete(issueKey);
      } else {
        next.add(issueKey);
      }
      return next;
    });
  };

  const handleConfirmClear = () => {
    onClearErrors();
    setExpandedKeys(new Set());
    setIsConfirmingClear(false);
  };

  return (
    <div className="dl-overview">
      <section className="dl-panel" aria-labelledby="errors-heading">
        <div className="dl-panel-header">
          <div>
            <h2 id="errors-heading" className="dl-panel-title">
              Captured JavaScript Errors
            </h2>
            <p className="dl-panel-subtitle">
              Uncaught runtime exceptions and unhandled Promise rejections from
              the inspected page ({orderedErrors.length} unique).
            </p>
          </div>

          <div className="dl-panel-actions">
            {backendSyncStatus && (
              <BackendSyncBadge
                status={backendSyncStatus}
                scopeLabel="JavaScript errors"
              />
            )}
            {isConfirmingClear && hasErrors ? (
              <div
                className="dl-confirm-group"
                role="group"
                aria-label="Confirm clearing errors"
              >
                <span className="dl-confirm-prompt">Clear all?</span>
                <button
                  type="button"
                  className="dl-danger-button"
                  onClick={handleConfirmClear}
                >
                  Confirm
                </button>
                <button
                  type="button"
                  className="dl-secondary-button"
                  onClick={() => setIsConfirmingClear(false)}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="dl-secondary-button"
                onClick={() => setIsConfirmingClear(true)}
                disabled={!hasErrors}
              >
                <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
                <span>Clear Errors</span>
              </button>
            )}
          </div>
        </div>

        {errorSnapshot.state === "error" && errorSnapshot.lastErrorMessage && (
          <div className="dl-alert-notice" role="alert">
            {errorSnapshot.lastErrorMessage}
          </div>
        )}

        {!hasErrors && errorSnapshot.state === "idle" ? (
          <div className="dl-table-empty" role="status">
            <div className="dl-table-empty-icon" aria-hidden="true">
              <Loader2 size={22} strokeWidth={1.8} className="dl-spin" />
            </div>
            <h3 className="dl-table-empty-title">
              Initializing error collector...
            </h3>
            <p className="dl-table-empty-description">
              Attaching to the inspected page to capture uncaught runtime
              exceptions and unhandled Promise rejections.
            </p>
          </div>
        ) : !hasErrors ? (
          <div className="dl-table-empty" role="status">
            <div className="dl-table-empty-icon" aria-hidden="true">
              <CheckCircle2 size={22} strokeWidth={1.8} />
            </div>
            <h3 className="dl-table-empty-title">
              No JavaScript errors captured
            </h3>
            <p className="dl-table-empty-description">
              Uncaught exceptions and unhandled Promise rejections from the
              inspected page will appear here as they occur.
            </p>
          </div>
        ) : (
          <ul className="dl-error-detail-list">
            {orderedErrors.map((issue) => {
              const meta =
                issue.metadata?.kind === "javascript"
                  ? issue.metadata
                  : undefined;
              const issueKey = getIssueSelectionKey(issue);
              const isExpanded = expandedKeys.has(issueKey);
              const errorType = getDisplayErrorType(issue, meta);
              const stackPanelId = `error-stack-${issue.id}`;
              const lastSeen = issue.lastSeen ?? issue.timestamp;

              return (
                <li key={issueKey} className="dl-error-detail-item">
                  <div className="dl-error-detail-top">
                    <div className="dl-error-detail-main">
                      <button
                        type="button"
                        className="dl-error-expand-btn"
                        onClick={() => toggleExpanded(issueKey)}
                        aria-expanded={isExpanded}
                        aria-controls={stackPanelId}
                        aria-label={
                          isExpanded
                            ? `Collapse stack trace for ${errorType}`
                            : `Expand stack trace for ${errorType}`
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

                      <div className="dl-error-detail-heading">
                        <div className="dl-error-title-row">
                          <span className="dl-error-type-tag">{errorType}</span>
                          <span className="dl-issue-name">
                            {issue.message}
                          </span>
                        </div>

                        <div className="dl-error-meta-grid">
                          <span className="dl-error-meta-item">
                            <strong>File:</strong>{" "}
                            {meta?.filename ?? "Source unavailable"}
                          </span>
                          <span className="dl-error-meta-item">
                            <strong>Location:</strong>{" "}
                            {formatLineAndColumn(meta)}
                          </span>
                          <span className="dl-error-meta-item">
                            <strong>Time:</strong>{" "}
                            {new Date(lastSeen).toLocaleTimeString()}
                          </span>
                          {issue.occurrenceCount > 1 && (
                            <>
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
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="dl-error-detail-badges">
                      <span className="dl-priority-pill">
                        {formatIssuePriorityLabel(issue)}
                      </span>
                      <StatusBadge variant={toBadgeSeverity(issue.severity)} />
                      <StatusBadge variant={toBadgeStatus(issue.status)} />
                    </div>
                  </div>

                  {isExpanded && (
                    <div id={stackPanelId} className="dl-error-stack-panel">
                      {meta?.stack ? (
                        <pre className="dl-error-stack">{meta.stack}</pre>
                      ) : (
                        <p className="dl-error-no-stack">
                          No stack trace was provided for this error.
                        </p>
                      )}
                      {issue.debuggingRecommendation && (
                        <RecommendationPanel
                          recommendation={issue.debuggingRecommendation}
                        />
                      )}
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
