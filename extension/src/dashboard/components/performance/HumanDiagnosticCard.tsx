import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { HumanDiagnosticViewModel } from "../../../analysis/performance-narrator";
import { StatusBadge } from "../StatusBadge";

export interface HumanDiagnosticCardProps {
  diagnostic: HumanDiagnosticViewModel;
  isExpanded?: boolean;
  onToggleExpanded?: () => void;
  defaultExpanded?: boolean;
  defaultEvidenceExpanded?: boolean;
}

const CONFIDENCE_LABEL: Record<HumanDiagnosticViewModel["confidence"], string> =
  {
    high: "High confidence",
    medium: "Medium confidence",
    low: "Low confidence",
  };

export function HumanDiagnosticCard({
  diagnostic,
  isExpanded,
  onToggleExpanded,
  defaultExpanded = true,
  defaultEvidenceExpanded = false,
}: HumanDiagnosticCardProps) {
  const [uncontrolledExpanded, setUncontrolledExpanded] =
    useState(defaultExpanded);
  const [evidenceOpen, setEvidenceOpen] = useState(defaultEvidenceExpanded);

  const expanded = isExpanded ?? uncontrolledExpanded;
  const handleToggle = () => {
    if (onToggleExpanded) {
      onToggleExpanded();
    } else {
      setUncontrolledExpanded((prev) => !prev);
    }
  };

  const badgeVariant =
    diagnostic.severity === "critical"
      ? "Critical"
      : diagnostic.severity === "high"
        ? "High"
        : diagnostic.severity === "medium"
          ? "Medium"
          : "Low";

  return (
    <article className="dl-perf-diag-card">
      <div className="dl-perf-diag-head">
        <button
          type="button"
          className="dl-perf-diag-toggle-btn"
          aria-expanded={expanded}
          onClick={handleToggle}
        >
          <span className="dl-perf-diag-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </span>
          <div className="dl-perf-diag-title-wrap">
            <h3 className="dl-perf-diag-title">{diagnostic.title}</h3>
            <div className="dl-perf-diag-meta-row">
              <span className="dl-perf-diag-chip">
                {diagnostic.metricOrResource}
              </span>
              <span className="dl-perf-diag-chip">
                {diagnostic.observedValue}
              </span>
              <span className="dl-perf-diag-chip">
                {CONFIDENCE_LABEL[diagnostic.confidence]}
              </span>
            </div>
          </div>
        </button>
        <StatusBadge variant={badgeVariant} />
      </div>

      {expanded && (
        <>
          <div className="dl-perf-diag-grid">
            <div className="dl-perf-diag-block dl-perf-diag-block--confirmed">
              <span className="dl-perf-diag-label">
                What happened (Confirmed measurement)
              </span>
              <p>{diagnostic.whatHappened}</p>
            </div>

            <div className="dl-perf-diag-block">
              <span className="dl-perf-diag-label">What does it mean?</span>
              <p>{diagnostic.whatItMeans}</p>
            </div>

            <div className="dl-perf-diag-block">
              <span className="dl-perf-diag-label">Why should you care?</span>
              <p>{diagnostic.whyItMatters}</p>
            </div>

            <div className="dl-perf-diag-block">
              <span className="dl-perf-diag-label">
                What might have caused it? (Possible causes)
              </span>
              <ul>
                {diagnostic.possibleCauses.map((cause) => (
                  <li key={cause}>{cause}</li>
                ))}
              </ul>
            </div>
          </div>

          <div className="dl-perf-diag-next">
            <span className="dl-perf-diag-label">What can you do next?</span>
            <ol>
              {diagnostic.nextSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <p className="dl-perf-diag-verify">
              <strong>How to verify:</strong> {diagnostic.verificationStep}
            </p>
          </div>

          {diagnostic.supportingEvidence.length > 0 && (
            <div className="dl-perf-diag-evidence">
              <button
                type="button"
                className="dl-perf-inline-btn"
                aria-expanded={evidenceOpen}
                onClick={() => setEvidenceOpen((prev) => !prev)}
              >
                {evidenceOpen ? (
                  <ChevronDown size={12} aria-hidden="true" />
                ) : (
                  <ChevronRight size={12} aria-hidden="true" />
                )}
                <span>
                  {evidenceOpen
                    ? "Hide technical evidence"
                    : "Show technical evidence"}
                </span>
              </button>

              {evidenceOpen && (
                <ul className="dl-perf-evidence-list">
                  {diagnostic.supportingEvidence.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </article>
  );
}
