import { CheckCircle2, Loader2 } from "lucide-react";
import type { KeyboardEvent } from "react";
import {
  StatusBadge,
  type IssueSeverity,
  type IssueStatus,
} from "./StatusBadge";

export interface IssueItem {
  id: string;
  selectionKey?: string;
  issue: string;
  category: string;
  description: string;
  severity: IssueSeverity;
  status: IssueStatus;
  priority?: string;
  occurrenceCount?: number;
  firstSeen?: number;
  lastSeen?: number;
  sourceInfo?: string;
}

export interface IssueTableProps {
  issues: readonly IssueItem[];
  selectedIssueId?: string | null;
  onSelectIssue?: (id: string) => void;
  isLoading?: boolean;
  loadingTitle?: string;
  loadingDescription?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyActionLabel?: string;
  onEmptyAction?: () => void;
}

function formatTimeCell(timestamp?: number): string {
  if (
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0
  ) {
    return "—";
  }
  return new Date(timestamp).toLocaleTimeString();
}

export function IssueTable({
  issues,
  selectedIssueId = null,
  onSelectIssue,
  isLoading = false,
  loadingTitle = "Initializing diagnostics...",
  loadingDescription = "Connecting to Chrome DevTools collectors to monitor JavaScript errors and network traffic.",
  emptyTitle = "No issues recorded",
  emptyDescription = "Detected JavaScript errors, failed network calls, and performance bottlenecks will appear here.",
  emptyActionLabel,
  onEmptyAction,
}: IssueTableProps) {
  if (isLoading && issues.length === 0) {
    return (
      <div className="dl-table-empty" role="status">
        <div className="dl-table-empty-icon" aria-hidden="true">
          <Loader2 size={22} strokeWidth={1.8} className="dl-spin" />
        </div>
        <h3 className="dl-table-empty-title">{loadingTitle}</h3>
        <p className="dl-table-empty-description">{loadingDescription}</p>
      </div>
    );
  }

  if (issues.length === 0) {
    return (
      <div className="dl-table-empty" role="status">
        <div className="dl-table-empty-icon" aria-hidden="true">
          <CheckCircle2 size={22} strokeWidth={1.8} />
        </div>
        <h3 className="dl-table-empty-title">{emptyTitle}</h3>
        <p className="dl-table-empty-description">{emptyDescription}</p>
        {emptyActionLabel && onEmptyAction && (
          <button
            type="button"
            className="dl-secondary-button"
            onClick={onEmptyAction}
          >
            {emptyActionLabel}
          </button>
        )}
      </div>
    );
  }

  const isInteractive = typeof onSelectIssue === "function";

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLTableRowElement>,
    id: string
  ) => {
    if (!onSelectIssue) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelectIssue(id);
    }
  };

  return (
    <div className="dl-table-scroll">
      <table className="dl-issue-table dl-unified-table">
        <thead>
          <tr>
            <th scope="col">Issue</th>
            <th scope="col">Category</th>
            <th scope="col">Severity</th>
            <th scope="col">Priority</th>
            <th scope="col">Occurrences</th>
            <th scope="col">First Seen</th>
            <th scope="col">Last Seen</th>
            <th scope="col">Source</th>
          </tr>
        </thead>
        <tbody>
          {issues.map((item) => {
            const itemKey = item.selectionKey ?? item.id;
            const isSelected = selectedIssueId === itemKey;
            const occurrences = item.occurrenceCount ?? 1;

            return (
              <tr
                key={itemKey}
                className={`${isInteractive ? "dl-network-row" : ""} ${
                  isSelected ? "is-selected" : ""
                }`.trim()}
                tabIndex={isInteractive ? 0 : undefined}
                aria-selected={isInteractive ? isSelected : undefined}
                onClick={isInteractive ? () => onSelectIssue(itemKey) : undefined}
                onKeyDown={
                  isInteractive
                    ? (event) => handleRowKeyDown(event, itemKey)
                    : undefined
                }
              >
                <td className="dl-issue-main-cell">
                  <div className="dl-issue-name">{item.issue}</div>
                  <div className="dl-issue-subdescription">
                    {item.description}
                  </div>
                </td>
                <td>
                  <span className="dl-issue-category">{item.category}</span>
                </td>
                <td>
                  <StatusBadge variant={item.severity} />
                </td>
                <td>
                  <span className="dl-priority-pill">
                    {item.priority ?? "P3"}
                  </span>
                </td>
                <td className="dl-network-duration">{occurrences}x</td>
                <td className="dl-network-time">
                  {formatTimeCell(item.firstSeen)}
                </td>
                <td className="dl-network-time">
                  {formatTimeCell(item.lastSeen)}
                </td>
                <td className="dl-issue-source-cell">
                  <span className="dl-issue-source-text" title={item.sourceInfo}>
                    {item.sourceInfo ?? "Unavailable"}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
