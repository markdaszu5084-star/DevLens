import type { HypothesisEvidenceSource } from "../../shared/types";

export function formatSourceLabel(source: HypothesisEvidenceSource): string {
  switch (source) {
    case "javascript-analyst":
      return "JavaScript Error Analyst";
    case "network-analyst":
      return "Network Diagnosis Analyst";
    case "performance-analyst":
      return "Performance Analysis Analyst";
    case "deterministic-engine":
      return "Deterministic Engine";
    case "source-not-specified":
      return "Source not specified";
  }
}

export function getSourceClass(source: HypothesisEvidenceSource): string {
  switch (source) {
    case "javascript-analyst":
      return "dl-evidence-source--js";
    case "network-analyst":
      return "dl-evidence-source--network";
    case "performance-analyst":
      return "dl-evidence-source--performance";
    case "deterministic-engine":
      return "dl-evidence-source--deterministic";
    case "source-not-specified":
      return "dl-evidence-source--unspecified";
  }
}

export function formatDomainLabel(domain: string): string {
  switch (domain.trim().toLowerCase()) {
    case "javascript":
      return "JavaScript";
    case "network":
      return "Network";
    case "performance":
      return "Performance";
    case "cross-domain":
      return "Cross-Domain";
    default:
      return domain;
  }
}
