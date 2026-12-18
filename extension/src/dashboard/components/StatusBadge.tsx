import type { ErrorSeverity, ErrorStatus } from "../../shared/types";

export type IssueSeverity = ErrorSeverity;
export type IssueStatus = ErrorStatus;
export type StatusVariant = IssueSeverity | IssueStatus;

const VARIANT_CLASS_MAP: Record<StatusVariant, string> = {
  Critical: "dl-badge--critical",
  High: "dl-badge--high",
  Medium: "dl-badge--medium",
  Low: "dl-badge--low",
  Resolved: "dl-badge--resolved",
  Pending: "dl-badge--pending",
};

export interface StatusBadgeProps {
  variant: StatusVariant;
}

export function StatusBadge({ variant }: StatusBadgeProps) {
  const variantClass = VARIANT_CLASS_MAP[variant];

  return (
    <span className={`dl-badge ${variantClass}`}>
      <span className="dl-badge-dot" aria-hidden="true" />
      <span>{variant}</span>
    </span>
  );
}
