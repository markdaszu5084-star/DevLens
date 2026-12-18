import { X } from "lucide-react";
import type { Issue } from "../../shared/types";
import {
  formatIssuePriorityLabel,
  formatIssueSourceInfo,
  toBadgeSeverity,
  toBadgeStatus,
} from "../utils/issue-presentation";
import { RecommendationPanel } from "./RecommendationPanel";
import { StatusBadge } from "./StatusBadge";

export interface IssueDetailsPanelProps {
  issue: Issue;
  onClose: () => void;
}

function formatNetworkStatus(issue: Issue): string {
  if (issue.metadata?.kind !== "network") {
    return "Status unavailable";
  }
  const { statusCode, statusText, errorReason, failureSubtype } = issue.metadata;
  if (statusCode !== undefined) {
    return statusText ? `HTTP ${statusCode} ${statusText}` : `HTTP ${statusCode}`;
  }
  const detail =
    errorReason ??
    (statusText && statusText.toLowerCase() !== "failed"
      ? statusText
      : undefined);
  const subtypeLabel = failureSubtype
    ? failureSubtype.replace(/-/g, " ")
    : "Network Failure";
  return detail ? `${subtypeLabel} (${detail})` : subtypeLabel;
}

export function IssueDetailsPanel({ issue, onClose }: IssueDetailsPanelProps) {
  const firstSeen = issue.firstSeen ?? issue.timestamp;
  const lastSeen = issue.lastSeen ?? issue.timestamp;
  const priorityLabel = formatIssuePriorityLabel(issue);

  return (
    <section className="dl-panel" aria-labelledby="issue-details-heading">
      <div className="dl-panel-header">
        <div>
          <div className="dl-error-title-row">
            <h2 id="issue-details-heading" className="dl-panel-title">
              {issue.title}
            </h2>
            <StatusBadge variant={toBadgeSeverity(issue.severity)} />
            <span className="dl-priority-pill">{priorityLabel}</span>
            <StatusBadge variant={toBadgeStatus(issue.status)} />
          </div>
          <p className="dl-panel-subtitle">{issue.message}</p>
        </div>

        <button
          type="button"
          className="dl-secondary-button"
          onClick={onClose}
          aria-label="Close issue details"
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
          <span>Close</span>
        </button>
      </div>

      <dl className="dl-detail-grid">
        <div className="dl-detail-item">
          <dt className="dl-detail-label">Source & Category</dt>
          <dd className="dl-detail-value">
            <span className="dl-issue-category">
              {issue.source === "javascript" ? "JavaScript" : "Network"} •{" "}
              {issue.category}
            </span>
          </dd>
        </div>

        <div className="dl-detail-item">
          <dt className="dl-detail-label">Occurrences</dt>
          <dd className="dl-detail-value dl-detail-mono">
            {issue.occurrenceCount}x
          </dd>
        </div>

        <div className="dl-detail-item">
          <dt className="dl-detail-label">First Seen / Last Seen</dt>
          <dd className="dl-detail-value">
            {new Date(firstSeen).toLocaleTimeString()} →{" "}
            {new Date(lastSeen).toLocaleTimeString()}
          </dd>
        </div>

        {issue.metadata?.kind === "javascript" && (
          <>
            <div className="dl-detail-item">
              <dt className="dl-detail-label">Error Type</dt>
              <dd className="dl-detail-value dl-detail-mono">
                {issue.metadata.errorType ??
                  (issue.category === "unhandled-rejection"
                    ? "UnhandledRejection"
                    : "Error")}
              </dd>
            </div>

            <div className="dl-detail-item dl-detail-item--full">
              <dt className="dl-detail-label">Source Location</dt>
              <dd className="dl-detail-value dl-detail-mono">
                {formatIssueSourceInfo(issue)}
              </dd>
            </div>
          </>
        )}

        {issue.metadata?.kind === "network" && (
          <>
            <div className="dl-detail-item">
              <dt className="dl-detail-label">HTTP Method & Status</dt>
              <dd className="dl-detail-value dl-detail-mono">
                {issue.metadata.method} • {formatNetworkStatus(issue)}
              </dd>
            </div>

            <div className="dl-detail-item">
              <dt className="dl-detail-label">Resource Type & Duration</dt>
              <dd className="dl-detail-value dl-detail-mono">
                {issue.metadata.resourceType}
                {issue.metadata.duration !== undefined
                  ? ` • ${issue.metadata.duration} ms`
                  : ""}
              </dd>
            </div>

            <div className="dl-detail-item dl-detail-item--full">
              <dt className="dl-detail-label">Sanitized Request URL</dt>
              <dd className="dl-detail-value dl-detail-mono">
                {issue.metadata.url}
              </dd>
            </div>
          </>
        )}

        {issue.fingerprint && (
          <div className="dl-detail-item dl-detail-item--full">
            <dt className="dl-detail-label">Issue Fingerprint</dt>
            <dd className="dl-detail-value dl-detail-mono">
              {issue.fingerprint}
            </dd>
          </div>
        )}
      </dl>

      {issue.metadata?.kind === "javascript" && issue.metadata.stack && (
        <div className="dl-detail-guidance">
          <span className="dl-detail-label">Stack Trace</span>
          <pre className="dl-error-stack">{issue.metadata.stack}</pre>
        </div>
      )}

      {issue.debuggingRecommendation ? (
        <div className="dl-detail-guidance">
          <RecommendationPanel recommendation={issue.debuggingRecommendation} />
        </div>
      ) : (
        issue.recommendation && (
          <div className="dl-detail-guidance">
            <p className="dl-net-issue-explanation">{issue.recommendation}</p>
          </div>
        )
      )}
    </section>
  );
}
