import { useState } from "react";
import { CheckSquare, ClipboardCheck, Lightbulb } from "lucide-react";
import type {
  AIRecommendationItem,
  AIRootCauseHypothesis,
  AIVerificationStepItem,
  IssueSeverity,
} from "../../shared/types";
import {
  formatDomainLabel,
  formatSourceLabel,
  getSourceClass,
} from "../utils/evidence-labels";

export interface RecommendationVerificationSectionProps {
  recommendedActions?: readonly AIRecommendationItem[];
  verificationSteps?: readonly AIVerificationStepItem[];
  hypotheses?: readonly AIRootCauseHypothesis[];
}

function normalizeRecommendations(
  recommendedActions: readonly AIRecommendationItem[],
  hypotheses: readonly AIRootCauseHypothesis[]
): AIRecommendationItem[] {
  if (recommendedActions.length > 0) {
    return [...recommendedActions];
  }

  const derived: AIRecommendationItem[] = [];
  const seen = new Set<string>();

  for (let hIdx = 0; hIdx < hypotheses.length; hIdx += 1) {
    const hyp = hypotheses[hIdx];
    const domain = hyp.domains?.[0] ?? null;
    for (let aIdx = 0; aIdx < hyp.recommendedActions.length; aIdx += 1) {
      const action = hyp.recommendedActions[aIdx].trim();
      const key = action.toLowerCase();
      if (!action || seen.has(key)) {
        continue;
      }
      seen.add(key);
      derived.push({
        id: `legacy-rec-${hIdx}-${aIdx}`,
        title: action,
        explanation: null,
        priority: null,
        relatedDomain: domain,
        relatedIssueIds: hyp.relatedFindingIds,
        supportingEvidenceRefs: hyp.supportingEvidenceItems ?? [],
        debuggingAction: action,
        verificationStep: hyp.verificationSteps[aIdx] ?? null,
        relatedHypothesisTitle: hyp.title,
        source: null,
      });
    }
  }

  return derived;
}

function normalizeVerificationSteps(
  verificationSteps: readonly AIVerificationStepItem[],
  hypotheses: readonly AIRootCauseHypothesis[]
): AIVerificationStepItem[] {
  if (verificationSteps.length > 0) {
    return [...verificationSteps];
  }

  const derived: AIVerificationStepItem[] = [];
  const seen = new Set<string>();

  for (let hIdx = 0; hIdx < hypotheses.length; hIdx += 1) {
    const hyp = hypotheses[hIdx];
    for (let vIdx = 0; vIdx < hyp.verificationSteps.length; vIdx += 1) {
      const stepText = hyp.verificationSteps[vIdx].trim();
      const key = stepText.toLowerCase();
      if (!stepText || seen.has(key)) {
        continue;
      }
      seen.add(key);
      derived.push({
        id: `legacy-verif-${hIdx}-${vIdx}`,
        whatToCheck: stepText,
        howToCheck: null,
        expectedObservation: null,
        relatedHypothesisTitle: hyp.title,
        relatedRecommendationTitle: hyp.recommendedActions[vIdx] ?? null,
        source: null,
      });
    }
  }

  return derived;
}

function getPriorityBadgeInfo(priority?: IssueSeverity | null): {
  label: string;
  toneClass: string;
} | null {
  switch (priority) {
    case "critical":
      return { label: "Priority: Critical", toneClass: "dl-rec-priority--critical" };
    case "high":
      return { label: "Priority: High", toneClass: "dl-rec-priority--high" };
    case "medium":
      return { label: "Priority: Medium", toneClass: "dl-rec-priority--medium" };
    case "low":
      return { label: "Priority: Low", toneClass: "dl-rec-priority--low" };
    default:
      return null;
  }
}

export function RecommendationVerificationSection({
  recommendedActions = [],
  verificationSteps = [],
  hypotheses = [],
}: RecommendationVerificationSectionProps) {
  const [checkedSteps, setCheckedSteps] = useState<Record<string, boolean>>({});

  const normalizedRecs = normalizeRecommendations(recommendedActions, hypotheses);
  const normalizedVerifs = normalizeVerificationSteps(verificationSteps, hypotheses);

  const toggleStep = (stepId: string) => {
    setCheckedSteps((prev) => ({
      ...prev,
      [stepId]: !prev[stepId],
    }));
  };

  return (
    <div className="dl-assistant-actions-grid">
      <section
        className="dl-panel dl-assistant-recommendations-panel"
        aria-labelledby="assistant-recommendations-heading"
      >
        <div className="dl-panel-header">
          <div className="dl-assistant-card-title-wrap">
            <Lightbulb size={15} strokeWidth={2} aria-hidden="true" />
            <div>
              <h3 id="assistant-recommendations-heading" className="dl-panel-title">
                Recommended Debugging Actions
              </h3>
              <p className="dl-panel-subtitle">
                Targeted troubleshooting steps grounded in reported evidence. DevLens
                does not modify user code automatically.
              </p>
            </div>
          </div>
          <span className="dl-placeholder-tag">
            {normalizedRecs.length}{" "}
            {normalizedRecs.length === 1 ? "Recommendation" : "Recommendations"}
          </span>
        </div>

        <div className="dl-panel-body dl-assistant-rec-body">
          {normalizedRecs.length === 0 ? (
            <div
              className="dl-assistant-hypotheses-empty"
              role="note"
              aria-label="No debugging recommendations available"
            >
              <p className="dl-assistant-missing-copy">
                No AI debugging recommendations were returned for this response. Use the
                deterministic baseline rules while collecting more telemetry.
              </p>
            </div>
          ) : (
            <ul
              className="dl-recommendation-list"
              aria-label="AI recommended debugging actions"
            >
              {normalizedRecs.map((rec) => {
                const prio = getPriorityBadgeInfo(rec.priority);
                const evidenceRefs = rec.supportingEvidenceRefs ?? [];
                const issueIds = rec.relatedIssueIds ?? [];

                return (
                  <li key={rec.id} className="dl-recommendation-card">
                    <div className="dl-recommendation-header">
                      <div className="dl-recommendation-badges">
                        {prio ? (
                          <span className={`dl-rec-priority-badge ${prio.toneClass}`}>
                            {prio.label}
                          </span>
                        ) : (
                          <span className="dl-rec-priority-badge dl-rec-priority--unspecified">
                            Priority not specified
                          </span>
                        )}
                        {rec.relatedDomain && (
                          <span className="dl-domain-chip">
                            {formatDomainLabel(rec.relatedDomain)}
                          </span>
                        )}
                        {issueIds.map((issueId) => (
                          <span key={issueId} className="dl-evidence-id-chip">
                            Issue: {issueId}
                          </span>
                        ))}
                        {rec.source && (
                          <span className="dl-rec-source-chip">{rec.source}</span>
                        )}
                      </div>
                      <h4 className="dl-recommendation-title">{rec.title}</h4>
                    </div>

                    {rec.explanation && (
                      <p className="dl-recommendation-explanation">{rec.explanation}</p>
                    )}

                    <div className="dl-recommendation-action-box">
                      <span className="dl-recommendation-action-label">
                        Debugging Action:
                      </span>
                      <p className="dl-recommendation-action-text">
                        {rec.debuggingAction}
                      </p>
                    </div>

                    {rec.relatedHypothesisTitle && (
                      <p className="dl-recommendation-link-meta">
                        <span>Related hypothesis:</span> {rec.relatedHypothesisTitle}
                      </p>
                    )}

                    {evidenceRefs.length > 0 && (
                      <div className="dl-recommendation-evidence-refs">
                        <span className="dl-recommendation-evidence-label">
                          Supporting Evidence References:
                        </span>
                        <ul className="dl-recommendation-ref-list">
                          {evidenceRefs.map((ref, refIdx) => (
                            <li
                              key={`${rec.id}-ref-${refIdx}`}
                              className="dl-recommendation-ref-item"
                            >
                              <span
                                className={`dl-evidence-source-badge ${getSourceClass(
                                  ref.source
                                )}`}
                              >
                                {formatSourceLabel(ref.source)}
                              </span>
                              <span>{ref.observedFinding}</span>
                              {ref.associatedIssueId && (
                                <span className="dl-evidence-id-chip">
                                  ID: {ref.associatedIssueId}
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      <section
        className="dl-panel dl-assistant-verification-panel"
        aria-labelledby="assistant-verification-heading"
      >
        <div className="dl-panel-header">
          <div className="dl-assistant-card-title-wrap">
            <ClipboardCheck size={15} strokeWidth={2} aria-hidden="true" />
            <div>
              <h3 id="assistant-verification-heading" className="dl-panel-title">
                Verification Checklist
              </h3>
              <p className="dl-panel-subtitle">
                Presentation-only checklist to track manual verification steps. Checking
                an item does not mean DevLens independently verified the fix.
              </p>
            </div>
          </div>
          <span className="dl-placeholder-tag">
            {normalizedVerifs.length}{" "}
            {normalizedVerifs.length === 1 ? "Step" : "Steps"}
          </span>
        </div>

        <div className="dl-panel-body dl-assistant-verif-body">
          {normalizedVerifs.length === 0 ? (
            <div
              className="dl-assistant-hypotheses-empty"
              role="note"
              aria-label="No verification steps available"
            >
              <p className="dl-assistant-missing-copy">
                No verification steps were returned for this response. Re-check the page
                manually after applying fixes to confirm telemetry stabilizes.
              </p>
            </div>
          ) : (
            <ul
              className="dl-verification-list"
              aria-label="AI verification steps checklist"
            >
              {normalizedVerifs.map((step) => {
                const isChecked = Boolean(checkedSteps[step.id]);

                return (
                  <li
                    key={step.id}
                    className={`dl-verification-card ${
                      isChecked ? "dl-verification-card--checked" : ""
                    }`}
                  >
                    <label className="dl-verification-check-label">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleStep(step.id)}
                      />
                      <span className="dl-verification-what">
                        {step.whatToCheck}
                      </span>
                    </label>

                    <div className="dl-verification-meta-rows">
                      {isChecked && (
                        <p className="dl-verification-manual-note">
                          <CheckSquare size={12} strokeWidth={2} aria-hidden="true" />
                          <span>
                            Checked locally by you (not independently verified by DevLens)
                          </span>
                        </p>
                      )}

                      {step.howToCheck && (
                        <p className="dl-verification-detail-line">
                          <strong>How to check:</strong> {step.howToCheck}
                        </p>
                      )}

                      {step.expectedObservation && (
                        <p className="dl-verification-detail-line">
                          <strong>Expected observation:</strong>{" "}
                          {step.expectedObservation}
                        </p>
                      )}

                      {(step.relatedHypothesisTitle ||
                        step.relatedRecommendationTitle) && (
                        <div className="dl-verification-links">
                          {step.relatedRecommendationTitle && (
                            <span className="dl-verification-link-chip">
                              Recommendation: {step.relatedRecommendationTitle}
                            </span>
                          )}
                          {step.relatedHypothesisTitle && (
                            <span className="dl-verification-link-chip">
                              Hypothesis: {step.relatedHypothesisTitle}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
