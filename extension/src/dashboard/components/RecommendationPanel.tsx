import type { DebuggingRecommendation } from "../../shared/types";

export interface RecommendationPanelProps {
  recommendation: DebuggingRecommendation;
}

export function RecommendationPanel({
  recommendation,
}: RecommendationPanelProps) {
  return (
    <div className="dl-recommendation-card">
      <div className="dl-recommendation-section">
        <h4 className="dl-recommendation-heading">Problem</h4>
        <p className="dl-recommendation-text">
          {recommendation.problemDescription}
        </p>
      </div>

      <div className="dl-recommendation-section">
        <h4 className="dl-recommendation-heading">Possible Causes</h4>
        <ul className="dl-recommendation-list">
          {recommendation.possibleCauses.map((cause, index) => (
            <li key={index}>{cause}</li>
          ))}
        </ul>
      </div>

      <div className="dl-recommendation-section">
        <h4 className="dl-recommendation-heading">Potential Impact</h4>
        <p className="dl-recommendation-text">
          {recommendation.potentialImpact}
        </p>
      </div>

      <div className="dl-recommendation-section">
        <h4 className="dl-recommendation-heading">Debugging Actions</h4>
        <ol className="dl-recommendation-list">
          {recommendation.debuggingActions.map((action, index) => (
            <li key={index}>{action}</li>
          ))}
        </ol>
      </div>

      <div className="dl-recommendation-section">
        <h4 className="dl-recommendation-heading">Verification Steps</h4>
        <ul className="dl-recommendation-list">
          {recommendation.verificationSteps.map((step, index) => (
            <li key={index}>{step}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
