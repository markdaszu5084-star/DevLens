import {
  classifyJavaScriptError,
  classifyJavaScriptErrors,
} from "../../analysis/error-classifier";
import { deduplicateIssues } from "../../analysis/issue-deduplicator";
import {
  classifyNetworkRequest,
  classifyNetworkRequests,
} from "../../analysis/network-classifier";
import { applyRecommendationsToIssues } from "../../analysis/recommendation-engine";
import {
  applyIssueSeverity,
  prioritizeIssues,
  scoreIssueSeverity,
  type PriorityRank,
} from "../../analysis/severity-scorer";
import type {
  ErrorCollectorSnapshot,
  ErrorSeverity,
  ErrorStatus,
  Issue,
  IssueSeverity,
  IssueStatus,
  JavaScriptErrorRecord,
  NetworkCollectorSnapshot,
  NetworkRequest,
} from "../../shared/types";
import type { IssueItem } from "../components/IssueTable";

export type IssueSourceFilter = "all" | "javascript" | "network";
export type IssueSeverityFilter = "all" | IssueSeverity;
export type IssueSortBy = "priority" | "recent";

export interface UnifiedIssueFilterCriteria {
  searchQuery: string;
  source: IssueSourceFilter;
  severity: IssueSeverityFilter;
  sortBy: IssueSortBy;
}

export interface UnifiedIssueSummary {
  totalIssues: number;
  jsIssueCount: number;
  networkIssueCount: number;
  severityDistribution: Readonly<Record<IssueSeverity, number>>;
  criticalAndHighIssues: readonly Issue[];
}

export const ISSUE_SOURCE_OPTIONS: ReadonlyArray<{
  value: IssueSourceFilter;
  label: string;
}> = [
  { value: "all", label: "All Sources" },
  { value: "javascript", label: "JavaScript" },
  { value: "network", label: "Network" },
];

export const ISSUE_SEVERITY_OPTIONS: ReadonlyArray<{
  value: IssueSeverityFilter;
  label: string;
}> = [
  { value: "all", label: "All Severities" },
  { value: "critical", label: "Critical" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

export const ISSUE_SORT_OPTIONS: ReadonlyArray<{
  value: IssueSortBy;
  label: string;
}> = [
  { value: "priority", label: "Sort: Priority" },
  { value: "recent", label: "Sort: Most Recent" },
];

const BADGE_SEVERITY_MAP: Readonly<Record<IssueSeverity, ErrorSeverity>> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
};

const BADGE_STATUS_MAP: Readonly<Record<IssueStatus, ErrorStatus>> = {
  open: "Pending",
  pending: "Pending",
  resolved: "Resolved",
};

export function toBadgeSeverity(severity: IssueSeverity): ErrorSeverity {
  return BADGE_SEVERITY_MAP[severity];
}

export function toBadgeStatus(status: IssueStatus): ErrorStatus {
  return BADGE_STATUS_MAP[status];
}

export function getIssueSelectionKey(
  issue: Pick<Issue, "id" | "fingerprint">
): string {
  return typeof issue.fingerprint === "string" && issue.fingerprint.trim()
    ? issue.fingerprint
    : issue.id;
}

/**
 * Resolves the currently selected Issue from the latest issue list by stable
 * fingerprint key (with id fallback), returning null if genuinely removed.
 */
export function resolveSelectedIssue(
  issues: readonly Issue[],
  selectedKey: string | null
): Issue | null {
  if (selectedKey === null) {
    return null;
  }
  return issues.find((issue) => getIssueSelectionKey(issue) === selectedKey) ?? null;
}

function getIssuePriorityInfo(issue: Issue): {
  rank: PriorityRank;
  score: number;
  label: string;
} {
  const scored = scoreIssueSeverity(issue);
  return {
    rank: scored.priorityRank,
    score: scored.priorityScore,
    label: `P${scored.priorityRank} (${scored.priorityScore})`,
  };
}

export function formatIssuePriorityLabel(issue: Issue): string {
  return getIssuePriorityInfo(issue).label;
}

/**
 * Classifies a JavaScriptErrorRecord and assigns its deterministic Stage 5.4 severity
 * and Stage 5.6 debugging recommendation.
 */
export function scoreJavaScriptErrorRecord(
  record: JavaScriptErrorRecord
): Issue {
  const scored = applyIssueSeverity(classifyJavaScriptError(record));
  return applyRecommendationsToIssues([scored])[0] ?? scored;
}

/**
 * Classifies a NetworkRequest and assigns its deterministic Stage 5.4 severity
 * and Stage 5.6 debugging recommendation, or returns null when not a failure.
 */
export function scoreNetworkRequestIssue(
  request: NetworkRequest
): Issue | null {
  const issue = classifyNetworkRequest(request);
  if (!issue) {
    return null;
  }
  const scored = applyIssueSeverity(issue);
  return applyRecommendationsToIssues([scored])[0] ?? scored;
}

function finalizeIssuePipeline(classified: readonly Issue[]): Issue[] {
  const deduplicated = deduplicateIssues(classified);
  return applyRecommendationsToIssues(prioritizeIssues(deduplicated));
}

/**
 * Classifies, deduplicates, severity-scores, and attaches recommendations to
 * JavaScript errors.
 */
export function deriveGroupedJavaScriptIssues(
  errors: readonly JavaScriptErrorRecord[]
): Issue[] {
  return finalizeIssuePipeline(classifyJavaScriptErrors(errors));
}

/**
 * Classifies, deduplicates, severity-scores, and attaches recommendations to
 * failed network requests.
 */
export function deriveGroupedNetworkIssues(
  requests: readonly NetworkRequest[]
): Issue[] {
  return finalizeIssuePipeline(classifyNetworkRequests(requests));
}

/**
 * Builds the unified, deduplicated, severity-scored, priority-ordered, and
 * recommendation-enriched Issue list across JavaScript and network snapshots.
 */
export function deriveUnifiedIssues(
  errorSnapshot: ErrorCollectorSnapshot,
  networkSnapshot: NetworkCollectorSnapshot
): Issue[] {
  const jsIssues = classifyJavaScriptErrors(errorSnapshot.errors);
  const networkIssues = classifyNetworkRequests(networkSnapshot.requests);
  return finalizeIssuePipeline([...jsIssues, ...networkIssues]);
}

/**
 * Computes dashboard KPI counts, severity distribution, and critical/high
 * issue summaries from unified deduplicated issues.
 */
export function summarizeUnifiedIssues(
  issues: readonly Issue[]
): UnifiedIssueSummary {
  const severityDistribution: Record<IssueSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  let jsIssueCount = 0;
  let networkIssueCount = 0;
  const criticalAndHighIssues: Issue[] = [];

  for (const issue of issues) {
    if (issue.source === "javascript") {
      jsIssueCount += 1;
    } else if (issue.source === "network") {
      networkIssueCount += 1;
    }

    severityDistribution[issue.severity] += 1;
    if (issue.severity === "critical" || issue.severity === "high") {
      criticalAndHighIssues.push(issue);
    }
  }

  return {
    totalIssues: issues.length,
    jsIssueCount,
    networkIssueCount,
    severityDistribution,
    criticalAndHighIssues,
  };
}

function issueMatchesSearch(issue: Issue, normalizedQuery: string): boolean {
  if (!normalizedQuery) {
    return true;
  }

  const tokens: string[] = [
    issue.title,
    issue.message,
    issue.category,
    issue.source,
    issue.severity,
    issue.fingerprint ?? "",
  ];

  if (issue.metadata?.kind === "javascript") {
    tokens.push(
      issue.metadata.errorType ?? "",
      issue.metadata.filename ?? "",
      issue.metadata.errorSource
    );
  } else if (issue.metadata?.kind === "network") {
    tokens.push(
      issue.metadata.method,
      issue.metadata.url,
      issue.metadata.statusCode !== undefined
        ? String(issue.metadata.statusCode)
        : "",
      issue.metadata.statusText ?? "",
      issue.metadata.resourceType
    );
  }

  return tokens.some((value) => value.toLowerCase().includes(normalizedQuery));
}

/**
 * Filters unified issues by source category, severity, and search query, then
 * sorts deterministically by priority or most recently detected timestamp.
 */
export function filterAndSortUnifiedIssues(
  issues: readonly Issue[],
  criteria: UnifiedIssueFilterCriteria
): Issue[] {
  const normalizedQuery = criteria.searchQuery.trim().toLowerCase();

  const filtered = issues.filter((issue) => {
    if (criteria.source !== "all" && issue.source !== criteria.source) {
      return false;
    }
    if (criteria.severity !== "all" && issue.severity !== criteria.severity) {
      return false;
    }
    return issueMatchesSearch(issue, normalizedQuery);
  });

  return [...filtered].sort((a, b) => {
    const aTime = a.lastSeen ?? a.timestamp;
    const bTime = b.lastSeen ?? b.timestamp;
    const aScore = scoreIssueSeverity(a).priorityScore;
    const bScore = scoreIssueSeverity(b).priorityScore;

    if (criteria.sortBy === "recent") {
      if (bTime !== aTime) {
        return bTime - aTime;
      }
      if (bScore !== aScore) {
        return bScore - aScore;
      }
      return a.id.localeCompare(b.id);
    }

    if (bScore !== aScore) {
      return bScore - aScore;
    }
    if (bTime !== aTime) {
      return bTime - aTime;
    }
    return a.id.localeCompare(b.id);
  });
}

function formatJavaScriptIssueLocation(issue: Issue): string {
  if (issue.metadata?.kind !== "javascript") {
    return "Location unavailable";
  }

  const { filename, lineNumber, columnNumber } = issue.metadata;
  if (!filename) {
    return "Location unavailable";
  }
  if (lineNumber !== undefined && columnNumber !== undefined) {
    return `${filename}:${lineNumber}:${columnNumber}`;
  }
  if (lineNumber !== undefined) {
    return `${filename}:${lineNumber}`;
  }
  return filename;
}

export function formatIssueSourceInfo(issue: Issue): string {
  if (issue.metadata?.kind === "javascript") {
    return formatJavaScriptIssueLocation(issue);
  }
  if (issue.metadata?.kind === "network") {
    return `${issue.metadata.method} ${issue.metadata.url} (${issue.metadata.resourceType})`;
  }
  return issue.source === "network" ? "Network" : "JavaScript";
}

/**
 * Maps a grouped and scored unified Issue into an IssueTable row for Overview.
 */
export function mapUnifiedIssueToIssueItem(issue: Issue): IssueItem {
  const occurrences =
    issue.occurrenceCount > 1 ? ` (${issue.occurrenceCount}x)` : "";
  const selectionKey = getIssueSelectionKey(issue);
  const priorityLabel = formatIssuePriorityLabel(issue);
  const firstSeen = issue.firstSeen ?? issue.timestamp;
  const lastSeen = issue.lastSeen ?? issue.timestamp;
  const sourceInfo = formatIssueSourceInfo(issue);

  if (issue.metadata?.kind === "javascript") {
    const issueLabel = issue.metadata.errorType
      ? `${issue.metadata.errorType}: ${issue.message}`
      : issue.message;

    return {
      id: issue.id,
      selectionKey,
      issue: issueLabel,
      category:
        issue.category === "unhandled-rejection"
          ? "Promise Rejection"
          : "JavaScript",
      description: `${sourceInfo}${occurrences}`,
      severity: toBadgeSeverity(issue.severity),
      status: toBadgeStatus(issue.status),
      priority: priorityLabel,
      occurrenceCount: issue.occurrenceCount,
      firstSeen,
      lastSeen,
      sourceInfo,
    };
  }

  if (issue.metadata?.kind === "network") {
    const statusLabel =
      issue.metadata.statusCode !== undefined
        ? `HTTP ${issue.metadata.statusCode}`
        : "Network Failure";

    return {
      id: issue.id,
      selectionKey,
      issue: issue.title,
      category: statusLabel,
      description: `${issue.message}${occurrences}`,
      severity: toBadgeSeverity(issue.severity),
      status: toBadgeStatus(issue.status),
      priority: priorityLabel,
      occurrenceCount: issue.occurrenceCount,
      firstSeen,
      lastSeen,
      sourceInfo,
    };
  }

  return {
    id: issue.id,
    selectionKey,
    issue: issue.title,
    category: issue.source === "network" ? "Network" : "JavaScript",
    description: `${issue.message}${occurrences}`,
    severity: toBadgeSeverity(issue.severity),
    status: toBadgeStatus(issue.status),
    priority: priorityLabel,
    occurrenceCount: issue.occurrenceCount,
    firstSeen,
    lastSeen,
    sourceInfo,
  };
}
