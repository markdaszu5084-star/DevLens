import { AlertTriangle, CheckCircle2, Clock, Sparkles } from "lucide-react";
import type { HealthHeroViewModel } from "../../../analysis/performance-narrator";

export interface HealthSummaryHeroProps {
  hero: HealthHeroViewModel;
}

export function HealthSummaryHero({ hero }: HealthSummaryHeroProps) {
  const Icon =
    hero.tone === "good"
      ? CheckCircle2
      : hero.tone === "warn"
        ? Clock
        : hero.tone === "poor"
          ? AlertTriangle
          : Sparkles;

  return (
    <section
      className={`dl-perf-hero dl-perf-hero--${hero.tone}`}
      aria-live="polite"
    >
      <div className="dl-perf-hero-top">
        <div className="dl-perf-hero-icon" aria-hidden="true">
          <Icon size={20} strokeWidth={2} />
        </div>
        <div className="dl-perf-hero-copy">
          <div className="dl-perf-hero-heading-row">
            <h2 className="dl-perf-hero-title">{hero.headline}</h2>
            <span className="dl-perf-completeness-badge">
              {hero.completenessLabel}
            </span>
          </div>
          <p className="dl-perf-hero-summary">{hero.summary}</p>
        </div>
      </div>
      <p className="dl-perf-hero-scope">{hero.labScopeNote}</p>
    </section>
  );
}
