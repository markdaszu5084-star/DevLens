import {
  ChevronDown,
  ChevronRight,
  HelpCircle,
  type LucideIcon,
} from "lucide-react";
import type {
  ExplanationMode,
  MetricCardViewModel,
} from "../../../analysis/performance-narrator";

export interface MetricExplainerCardProps {
  card: MetricCardViewModel;
  icon: LucideIcon;
  mode: ExplanationMode;
  isExplainOpen: boolean;
  isTechnicalOpen: boolean;
  onToggleExplain: () => void;
  onToggleTechnical: () => void;
}

function getRatingPillClass(rating: MetricCardViewModel["rating"]): string {
  switch (rating) {
    case "good":
      return "dl-perf-pill--good";
    case "needs-improvement":
      return "dl-perf-pill--warn";
    case "poor":
      return "dl-perf-pill--poor";
    case "unavailable":
    case "informational":
      return "dl-perf-pill--muted";
  }
}

export function MetricExplainerCard({
  card,
  icon: Icon,
  mode,
  isExplainOpen,
  isTechnicalOpen,
  onToggleExplain,
  onToggleTechnical,
}: MetricExplainerCardProps) {
  const isTextOnlyValue =
    card.displayValue.length > 14 &&
    !/^\d/.test(card.displayValue);

  return (
    <article className="dl-perf-metric-card">
      <div className="dl-perf-metric-card-top">
        <div className="dl-perf-metric-heading">
          <h3 className="dl-perf-metric-title">{card.title}</h3>
          <button
            type="button"
            className="dl-perf-tooltip-trigger"
            title={card.tooltipText}
            aria-label={card.tooltipText}
            aria-expanded={isExplainOpen}
            onClick={onToggleExplain}
          >
            <HelpCircle size={13} aria-hidden="true" />
          </button>
        </div>

        <div className="dl-perf-metric-badges">
          <span className={`dl-perf-pill ${getRatingPillClass(card.rating)}`}>
            {card.statusLabel}
          </span>
          <span className="dl-perf-metric-icon" aria-hidden="true">
            <Icon size={15} strokeWidth={2} />
          </span>
        </div>
      </div>

      <p
        className={`dl-perf-metric-value ${
          isTextOnlyValue ? "dl-perf-metric-value--text" : ""
        }`}
      >
        {card.displayValue}
      </p>
      <p className="dl-perf-metric-subtitle">{card.shortSubtitle}</p>

      <div className="dl-perf-metric-actions">
        <button
          type="button"
          className="dl-perf-inline-btn"
          aria-expanded={isExplainOpen}
          onClick={onToggleExplain}
        >
          <HelpCircle size={12} aria-hidden="true" />
          <span>{isExplainOpen ? "Hide explanation" : "Explain this metric"}</span>
        </button>

        <button
          type="button"
          className="dl-perf-inline-btn"
          aria-expanded={isTechnicalOpen}
          onClick={onToggleTechnical}
        >
          {isTechnicalOpen ? (
            <ChevronDown size={12} aria-hidden="true" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" />
          )}
          <span>
            {mode === "developer" && !isTechnicalOpen
              ? "Show API details"
              : isTechnicalOpen
                ? "Hide technical details"
                : "Technical details"}
          </span>
        </button>
      </div>

      {isExplainOpen && (
        <div className="dl-perf-explainer-drawer">
          <p>
            <strong>What it measures:</strong> {card.explanation.whatIsIt}
          </p>
          <p>
            <strong>Why it matters:</strong> {card.explanation.whyItMatters}
          </p>
          {card.explanation.analogy && (
            <p>
              <strong>In everyday terms:</strong> {card.explanation.analogy}
            </p>
          )}
          <p className="dl-perf-explainer-target">
            {card.explanation.goodTarget}
          </p>
        </div>
      )}

      {isTechnicalOpen && (
        <dl className="dl-perf-tech-list">
          {card.technicalDetails.map((detail) => (
            <div key={detail.label} className="dl-perf-tech-row">
              <dt>{detail.label}</dt>
              <dd>{detail.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  );
}
