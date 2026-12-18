import type { BackendSyncStatus } from "../../shared/types";

export interface BackendSyncBadgeProps {
  status: BackendSyncStatus;
  scopeLabel?: string;
}

function formatBackendSyncBadge(
  status: BackendSyncStatus,
  scopeLabel: string
): {
  label: string;
  toneClass: string;
  title: string;
} {
  switch (status.state) {
    case "syncing":
      return {
        label: "Backend: Syncing...",
        toneClass: "dl-sync-pill--syncing",
        title: `Sending captured ${scopeLabel} to FastAPI backend.`,
      };
    case "synced":
      return {
        label: `Backend: Confirmed (${status.submittedCount})`,
        toneClass: "dl-sync-pill--synced",
        title: status.lastRequestId
          ? `Confirmed by FastAPI (request ${status.lastRequestId}).`
          : "Confirmed by FastAPI backend.",
      };
    case "unavailable":
      return {
        label: "Backend: Offline",
        toneClass: "dl-sync-pill--offline",
        title:
          status.errorMessage ??
          `FastAPI backend is unavailable. Local ${scopeLabel} capture remains active.`,
      };
    case "error":
      return {
        label: "Backend: Sync error",
        toneClass: "dl-sync-pill--error",
        title:
          status.errorMessage ??
          `Backend rejected or returned an invalid sync response. Local ${scopeLabel} capture remains active.`,
      };
    case "idle":
      return {
        label: "Backend: Ready",
        toneClass: "dl-sync-pill--idle",
        title: `Ready to sync newly captured ${scopeLabel} to FastAPI.`,
      };
  }
}

export function BackendSyncBadge({
  status,
  scopeLabel = "events",
}: BackendSyncBadgeProps) {
  const badge = formatBackendSyncBadge(status, scopeLabel);
  return (
    <span
      className={`dl-sync-pill ${badge.toneClass}`}
      role="status"
      title={badge.title}
    >
      {badge.label}
    </span>
  );
}
