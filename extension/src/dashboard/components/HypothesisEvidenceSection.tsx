import { useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  GitBranch,
  HelpCircle,
  Scale,
  SearchCheck,
} from "lucide-react";
import type {
  AIRootCauseHypothesis,
  HypothesisConfidenceLabel,
  HypothesisEvidenceItem,
} from "../../shared/types";
import {
  formatDomainLabel,
  formatSourceLabel,
  getSourceClass,
} from "../utils/evidence-labels";

export interface HypothesisEvidenceSectionProps {
  hypotheses?: readonly AIRootCauseHypothesis[];
  counterEvidenceNotes?: readonly string[];
  unresolvedIssues?: readonly string[];
}

function formatConfidenceDisplay(
  confidenceLabel?: HypothesisConfidenceLabel | null,
  confidence?: "high" | "medium" | "low" | null
): { label: string; toneClass: string } {
  const effective = confidenceLabel ?? confidence ?? null;
  switch (effective) {
    case "high":
      return { label: "Confidence: High", toneClass: "dl-confidence-badge--high" };
    case "medium":
      return { label: "Confidence: Medium", toneClass: "dl-confidence-badge--medium" };
    case "low":
      return { label: "Confidence: Low", toneClass: "dl-confidence-badge--low" };
    case "insufficient-evidence":
      return {
        label: "Confidence: Insufficient Evidence",
        toneClass: "dl-confidence-badge--insufficient",
      };
    default:
      return {
        label: "Confidence: Unavailable",
        toneClass: "dl-confidence-badge--unavailable",
      };
  }
}

function deriveDomains(hypothesis: AIRootCauseHypothesis): string[] {
  const seen = new Set<string>();
  const collected: string[] = [];

  for (const domain of hypothesis.domains ?? []) {
    const trimmed = domain.trim();
    if (trimmed && !seen.has(trimmed.toLowerCase())) {
      seen.add(trimmed.toLowerCase());
      collected.push(formatDomainLabel(trimmed));
    }
  }

  for (const item of hypothesis.supportingEvidenceItems ?? []) {
    const trimmed = item.domain.trim();
    if (trimmed && !seen.has(trimmed.toLowerCase())) {
      seen.add(trimmed.toLowerCase());
      collected.push(formatDomainLabel(trimmed));
    }
  }

  return collected;
}

function resolveEvidenceItems(
  hypothesis: AIRootCauseHypothesis
): HypothesisEvidenceItem[] {
  if (
    hypothesis.supportingEvidenceItems &&
    hypothesis.supportingEvidenceItems.length > 0
  ) {
    return [...hypothesis.supportingEvidenceItems];
  }

  if (hypothesis.confirmedFacts.length > 0) {
    return hypothesis.confirmedFacts.map((fact, idx) => ({
      source: "source-not-specified",
      sourceType: "legacy-observation",
      domain: hypothesis.domains?.[0] ?? "cross-domain",
      observedFinding: fact,
      associatedIssueId: hypothesis.relatedFindingIds[idx] ?? null,
      relationship:
        "Legacy observation recorded without structured source metadata.",
    }));
  }

  return [];
}

export function HypothesisEvidenceSection({
  hypotheses = [],
  counterEvidenceNotes = [],
  unresolvedIssues = [],
}: HypothesisEvidenceSectionProps) {
  const hasAnyHypothesisCounterEvidence = hypotheses.some(
    (hyp) => (hyp.counterEvidenceNotes?.length ?? 0) > 0
  );
  const hasTopLevelCounterEvidence = counterEvidenceNotes.length > 0;
  const hasAnyCounterEvidence =
    hasAnyHypothesisCounterEvidence || hasTopLevelCounterEvidence;
  const [expandedEvidence, setExpandedEvidence] = useState<
    Record<string, boolean>
  >({});

  const toggleEvidenceDetails = (key: string) => {
    setExpandedEvidence((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  return (
    <section
      className="dl-assistant-hypotheses-section"
      aria-labelledby="assistant-hypotheses-heading"
    >
      <article className="dl-panel dl-assistant-hypotheses-panel">
        <div className="dl-panel-header">
          <div className="dl-assistant-card-title-wrap">
            <GitBranch size={15} strokeWidth={2} aria-hidden="true" />
            <div>
              <h3 id="assistant-hypotheses-heading" className="dl-panel-title">
                Root-Cause Hypotheses &amp; Supporting Evidence
              </h3>
              <p className="dl-panel-subtitle">
                Hypotheses represent possible causes inferred from sanitized
                evidence — not confirmed root causes. Missing evidence is kept
                distinct from evidence disputing a hypothesis.
              </p>
            </div>
          </div>
          <span className="dl-placeholder-tag">
            {hypotheses.length}{" "}
            {hypotheses.length === 1 ? "Hypothesis" : "Hypotheses"}
          </span>
        </div>

        <div className="dl-panel-body dl-assistant-hypotheses-body">
          {hypotheses.length === 0 ? (
            <div
              className="dl-assistant-hypotheses-empty"
              role="note"
              aria-label="No root-cause hypotheses available"
            >
              <p className="dl-assistant-missing-copy">
                No root-cause hypotheses were returned for this AI response. Check
                scope notes or collect additional JavaScript, network, or
                performance evidence before re-analyzing.
              </p>
            </div>
          ) : (
            <ul
              className="dl-hypothesis-list"
              aria-label="Root-cause hypotheses list"
            >
              {hypotheses.map((hypothesis, hypIdx) => {
                const confidenceInfo = formatConfidenceDisplay(
                  hypothesis.confidenceLabel,
                  hypothesis.confidence
                );
                const domains = deriveDomains(hypothesis);
                const evidenceItems = resolveEvidenceItems(hypothesis);
                const uncertaintyNotes = hypothesis.uncertaintyNotes ?? [];
                const limitations = hypothesis.limitations ?? [];
                const counterEvidenceNotes = hypothesis.counterEvidenceNotes ?? [];

                return (
                  <li
                    key={`${hypIdx}-${hypothesis.title}`}
                    className="dl-hypothesis-card"
                    aria-label={`Hypothesis: ${hypothesis.title}`}
                  >
                    <div className="dl-hypothesis-header">
                      <div className="dl-hypothesis-badges">
                        <span className="dl-hypothesis-kind-badge">
                          Possible Cause (Hypothesis)
                        </span>
                        <span
                          className={`dl-confidence-badge ${confidenceInfo.toneClass}`}
                        >
                          {confidenceInfo.label}
                        </span>
                        {domains.length > 0 ? (
                          domains.map((domainLabel) => (
                            <span key={domainLabel} className="dl-domain-chip">
                              {domainLabel}
                            </span>
                          ))
                        ) : (
                          <span className="dl-domain-chip dl-domain-chip--muted">
                            Domain unspecified
                          </span>
                        )}
                      </div>
                      <h4 className="dl-hypothesis-title">{hypothesis.title}</h4>
                    </div>

                    {hypothesis.possibleCauses.length > 0 ? (
                      <div className="dl-hypothesis-explanation">
                        {hypothesis.possibleCauses.map((cause, causeIdx) => (
                          <p
                            key={`${causeIdx}-${cause}`}
                            className="dl-hypothesis-explanation-text"
                          >
                            {cause}
                          </p>
                        ))}
                      </div>
                    ) : (
                      <p className="dl-assistant-missing-copy">
                        No detailed hypothesis explanation was returned.
                      </p>
                    )}

                    <div className="dl-hypothesis-evidence-block">
                      <div className="dl-hypothesis-section-head">
                        <SearchCheck size={14} strokeWidth={2} aria-hidden="true" />
                        <h5 className="dl-hypothesis-subheading">
                          Supporting Evidence
                        </h5>
                        <span className="dl-hypothesis-count-meta">
                          {evidenceItems.length}{" "}
                          {evidenceItems.length === 1 ? "item" : "items"}
                        </span>
                      </div>

                      {evidenceItems.length > 0 ? (
                        <ul
                          className="dl-evidence-list"
                          aria-label={`Supporting evidence for ${hypothesis.title}`}
                        >
                          {evidenceItems.map((item, evIdx) => {
                            const detailKey = `${hypIdx}-ev-${evIdx}`;
                            const isExpanded = Boolean(expandedEvidence[detailKey]);

                            return (
                              <li
                                key={`${detailKey}-${item.observedFinding}`}
                                className="dl-evidence-item"
                              >
                                <div className="dl-evidence-item-top">
                                  <div className="dl-evidence-badges">
                                    <span
                                      className={`dl-evidence-source-badge ${getSourceClass(
                                        item.source
                                      )}`}
                                    >
                                      {formatSourceLabel(item.source)}
                                    </span>
                                    <span className="dl-evidence-domain-tag">
                                      {formatDomainLabel(item.domain)}
                                    </span>
                                    {item.associatedIssueId && (
                                      <span className="dl-evidence-id-chip">
                                        ID: {item.associatedIssueId}
                                      </span>
                                    )}
                                  </div>

                                  <button
                                    type="button"
                                    className="dl-evidence-toggle-btn"
                                    aria-expanded={isExpanded}
                                    onClick={() => toggleEvidenceDetails(detailKey)}
                                  >
                                    {isExpanded ? (
                                      <ChevronDown
                                        size={13}
                                        strokeWidth={2}
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <ChevronRight
                                        size={13}
                                        strokeWidth={2}
                                        aria-hidden="true"
                                      />
                                    )}
                                    <span>
                                      {isExpanded
                                        ? "Hide details"
                                        : "Technical details"}
                                    </span>
                                  </button>
                                </div>

                                <p className="dl-evidence-finding">
                                  {item.observedFinding}
                                </p>
                                <p className="dl-evidence-relationship">
                                  <span className="dl-evidence-rel-label">
                                    Hypothesis link:
                                  </span>{" "}
                                  {item.relationship}
                                </p>

                                {isExpanded && (
                                  <div className="dl-evidence-details-drawer">
                                    <dl className="dl-evidence-meta-grid">
                                      <div>
                                        <dt>Origin Source</dt>
                                        <dd>{formatSourceLabel(item.source)}</dd>
                                      </div>
                                      <div>
                                        <dt>Evidence Type</dt>
                                        <dd>{item.sourceType}</dd>
                                      </div>
                                      <div>
                                        <dt>Domain</dt>
                                        <dd>{formatDomainLabel(item.domain)}</dd>
                                      </div>
                                      <div>
                                        <dt>Associated ID</dt>
                                        <dd>
                                          {item.associatedIssueId ??
                                            "Not linked to a specific issue ID"}
                                        </dd>
                                      </div>
                                    </dl>
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      ) : (
                        <div
                          className="dl-evidence-missing-notice"
                          role="note"
                          aria-label="Missing supporting evidence"
                        >
                          <HelpCircle
                            size={14}
                            strokeWidth={2}
                            aria-hidden="true"
                          />
                          <p>
                            <strong>Missing evidence:</strong> No supporting
                            observations were supplied for this hypothesis. Lack of
                            supporting data does not confirm the cause or rule it out.
                          </p>
                        </div>
                      )}
                    </div>

                    {counterEvidenceNotes.length > 0 && (
                      <div
                        className="dl-hypothesis-counter-block"
                        role="note"
                        aria-label="Evidence against this hypothesis"
                      >
                        <div className="dl-hypothesis-section-head">
                          <Scale size={14} strokeWidth={2} aria-hidden="true" />
                          <h5 className="dl-hypothesis-subheading">
                            Counter-Evidence (Observations Disputing This Hypothesis)
                          </h5>
                        </div>
                        <ul className="dl-hypothesis-note-list">
                          {counterEvidenceNotes.map((note, idx) => (
                            <li key={`${idx}-${note}`}>{note}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {(uncertaintyNotes.length > 0 || limitations.length > 0) && (
                      <div className="dl-hypothesis-meta-columns">
                        {uncertaintyNotes.length > 0 && (
                          <div className="dl-hypothesis-note-box">
                            <h5 className="dl-hypothesis-subheading">
                              Unresolved Questions
                            </h5>
                            <ul className="dl-hypothesis-note-list">
                              {uncertaintyNotes.map((note, idx) => (
                                <li key={`${idx}-${note}`}>{note}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {limitations.length > 0 && (
                          <div className="dl-hypothesis-note-box">
                            <h5 className="dl-hypothesis-subheading">
                              Relevant Limitations
                            </h5>
                            <ul className="dl-hypothesis-note-list">
                              {limitations.map((limit, idx) => (
                                <li key={`${idx}-${limit}`}>{limit}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {hasTopLevelCounterEvidence ? (
            <div
              className="dl-hypothesis-counter-block"
              role="note"
              aria-label="Synthesized counter-evidence notes"
            >
              <div className="dl-hypothesis-section-head">
                <Scale size={14} strokeWidth={2} aria-hidden="true" />
                <h4 className="dl-hypothesis-subheading">
                  Counter-Evidence (Observations Weakening or Contradicting Hypotheses)
                </h4>
              </div>
              <ul className="dl-hypothesis-note-list">
                {counterEvidenceNotes.map((note, idx) => (
                  <li key={`${idx}-${note}`}>{note}</li>
                ))}
              </ul>
            </div>
          ) : (
            !hasAnyCounterEvidence && (
              <div
                className="dl-counter-empty-notice"
                role="note"
                aria-label="No counter-evidence identified"
              >
                <div className="dl-hypothesis-section-head">
                  <Scale size={14} strokeWidth={2} aria-hidden="true" />
                  <h4 className="dl-hypothesis-subheading">Counter-Evidence</h4>
                </div>
                <p className="dl-assistant-missing-copy">
                  No counter-evidence identified from the available telemetry. Absence
                  of counter-evidence does not prove any hypothesis is correct.
                </p>
              </div>
            )
          )}

          {unresolvedIssues.length > 0 && (
            <div
              className="dl-hypothesis-conflicts-box"
              role="note"
              aria-label="Conflicting hypotheses and unresolved questions"
            >
              <div className="dl-hypothesis-section-head">
                <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
                <h4 className="dl-hypothesis-subheading">
                  Conflicting Hypotheses &amp; Unresolved Questions
                </h4>
              </div>
              <ul className="dl-hypothesis-note-list">
                {unresolvedIssues.map((entry, idx) => (
                  <li key={`${idx}-${entry}`}>{entry}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </article>
    </section>
  );
}
