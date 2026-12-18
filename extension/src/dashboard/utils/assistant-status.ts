import type {
  AIEnrichmentResult,
  BackendSyncStatus,
  UnifiedAnalysisResponse,
} from "../../shared/types";

export type AssistantStatusCategory =
  | "completed"
  | "partial"
  | "unavailable"
  | "disabled"
  | "deterministic-only"
  | "error"
  | "syncing"
  | "idle";

export interface AssistantStatusDescriptor {
  category: AssistantStatusCategory;
  label: string;
  secondaryLabel?: string;
  description: string;
  toneClass: string;
}

export function hasNonEmptyText(
  value: string | null | undefined
): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPartialSuccessfulResponse(enrichment: AIEnrichmentResult): boolean {
  if (enrichment.isPartial) {
    return true;
  }
  const hasExec = hasNonEmptyText(enrichment.executiveSummary);
  const hasBeginner = hasNonEmptyText(enrichment.beginnerExplanation);
  const hasTechnical = hasNonEmptyText(enrichment.technicalExplanation);
  const presentCount =
    Number(hasExec) + Number(hasBeginner) + Number(hasTechnical);
  return presentCount < 3;
}

export function resolveAssistantStatus(params: {
  includeAi: boolean;
  syncStatus?: BackendSyncStatus;
  response: UnifiedAnalysisResponse | null;
  hasLocalTelemetry: boolean;
}): AssistantStatusDescriptor {
  const { includeAi, syncStatus, response, hasLocalTelemetry } = params;
  const enrichment = response?.aiEnrichment ?? null;

  if (syncStatus?.state === "syncing") {
    return {
      category: "syncing",
      label: includeAi
        ? "Running AI analysis..."
        : "Running deterministic validation...",
      secondaryLabel: "Deterministic-only analysis active",
      description: includeAi
        ? "Sending sanitized, bounded telemetry to the backend AI pipeline. Local deterministic findings remain available below."
        : "Validating telemetry with deterministic rules while keeping AI disabled.",
      toneClass: "dl-assistant-status--syncing",
    };
  }

  if (enrichment?.status === "successful") {
    if (isPartialSuccessfulResponse(enrichment)) {
      return {
        category: "partial",
        label: "Partial AI analysis",
        description:
          enrichment.message ||
          "Partial AI explanations were generated from available telemetry; deterministic findings remain unchanged.",
        toneClass: "dl-assistant-status--partial",
      };
    }

    return {
      category: "completed",
      label: "AI analysis completed",
      description:
        enrichment.message ||
        "Structured AI explanations generated from sanitized debugging context; deterministic severity and measurements remain unchanged.",
      toneClass: "dl-assistant-status--completed",
    };
  }

  if (
    enrichment?.status === "unavailable" ||
    syncStatus?.state === "unavailable"
  ) {
    return {
      category: "unavailable",
      label: "AI analysis unavailable",
      secondaryLabel: "Deterministic-only analysis",
      description:
        enrichment?.message ||
        syncStatus?.errorMessage ||
        "The backend AI provider is unavailable or not configured. Local rule-based diagnostics remain active.",
      toneClass: "dl-assistant-status--unavailable",
    };
  }

  if (enrichment?.status === "failed" || syncStatus?.state === "error") {
    return {
      category: "error",
      label: "AI analysis unavailable",
      secondaryLabel: "Deterministic-only analysis",
      description:
        enrichment?.message ||
        syncStatus?.errorMessage ||
        "The backend AI request failed cleanly without affecting local deterministic diagnostics.",
      toneClass: "dl-assistant-status--error",
    };
  }

  if (
    enrichment?.status === "disabled" ||
    enrichment?.reasonCode === "disabled" ||
    (!includeAi && (response !== null || hasLocalTelemetry))
  ) {
    return {
      category: "disabled",
      label: "AI analysis disabled",
      secondaryLabel: "Deterministic-only analysis",
      description:
        enrichment?.message ||
        "AI enrichment is turned off by default. DevLens continues analyzing JavaScript, Network, and Performance data deterministically.",
      toneClass: "dl-assistant-status--disabled",
    };
  }

  if (response && !enrichment) {
    return {
      category: "deterministic-only",
      label: "Deterministic-only analysis",
      description:
        "Backend validated diagnostics using local-first deterministic rules with no AI payload attached.",
      toneClass: "dl-assistant-status--disabled",
    };
  }

  return {
    category: includeAi ? "idle" : "disabled",
    label: includeAi ? "Awaiting telemetry" : "AI analysis disabled",
    secondaryLabel: "Deterministic-only analysis",
    description: includeAi
      ? "Capture JavaScript errors, network requests, or performance metrics on the inspected page to generate sanitized AI explanations."
      : "Enable AI enrichment above after capturing page telemetry to request sanitized explanations.",
    toneClass: "dl-assistant-status--disabled",
  };
}
