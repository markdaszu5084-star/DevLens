"""Structured, validated AI output contracts for DevLens Stage 8.3.3.

These contracts define strictly bounded, evidence-referenced outputs for future
JavaScript, Network, and Performance specialists plus Supervisor synthesis.
They remain cleanly separated from deterministic `app.schemas` telemetry models
and enforce `extra="forbid"` (via `CamelCaseModel`) so uncontracted metrics,
HTTP status codes, error counts, or invented numeric scores are rejected.
"""

from __future__ import annotations

import copy
import re
from collections.abc import Mapping
from typing import Any, Literal

from pydantic import Field, ValidationInfo, field_validator, model_validator

from app.ai.state import (
    CrossDomainCorrelation,
    DevLensAnalysisState,
    JavaScriptSpecialistResult,
    NetworkSpecialistResult,
    PerformanceSpecialistResult,
    PrioritizedRecommendation,
    SanitizedAIContext,
    SpecialistExecutionError,
    SupervisorSynthesisResult,
)
from app.schemas.issues import CamelCaseModel, IssueSeverity
from app.schemas.performance import (
    AIRecommendationItem,
    AIVerificationStepItem,
    HypothesisEvidenceItem,
    HypothesisEvidenceSource,
    PerformanceFindingConfidence,
    RootCauseHypothesis,
)

SpecialistDomain = Literal["javascript", "network", "performance"]
RecommendationDomain = Literal["javascript", "network", "performance", "cross-domain"]
SpecialistOutputStatus = Literal["completed", "skipped", "failed"]
ConfidenceClassification = Literal["high", "medium", "low", "insufficient-evidence"]
EvidenceSourceType = Literal[
    "issue",
    "javascript-error",
    "network-request",
    "performance-finding",
    "performance-metric",
    "deterministic-summary",
    "specialist-output",
]

VALID_SPECIALIST_DOMAINS: tuple[SpecialistDomain, ...] = (
    "javascript",
    "network",
    "performance",
)
VALID_RECOMMENDATION_DOMAINS: tuple[RecommendationDomain, ...] = (
    "javascript",
    "network",
    "performance",
    "cross-domain",
)
VALID_SPECIALIST_OUTPUT_STATUSES: tuple[SpecialistOutputStatus, ...] = (
    "completed",
    "skipped",
    "failed",
)
VALID_CONFIDENCE_CLASSIFICATIONS: tuple[ConfidenceClassification, ...] = (
    "high",
    "medium",
    "low",
    "insufficient-evidence",
)

_MAX_LIST_ITEM_LENGTH = 500
_PRIORITY_SORT_ORDER: dict[IssueSeverity, int] = {
    "critical": 0,
    "high": 1,
    "medium": 2,
    "low": 3,
}
_CONFIDENCE_SET = frozenset({"high", "medium", "low", "insufficient-evidence"})
_CONFIRMED_ROOT_CAUSE_CLAIM_RE = re.compile(
    r"\b(?:confirmed|proven|definitive)\s+root\s+cause\b|"
    r"\b(?:100%\s+certain|definitely\s+caused\s+by)\b",
    re.IGNORECASE,
)
_DESTRUCTIVE_ACTION_RE = re.compile(
    r"\b(?:auto-apply|automatically\s+modify|overwrite\s+user\s+code|rm\s+-rf|drop\s+table|git\s+reset\s+--hard)\b",
    re.IGNORECASE,
)
_CITED_HTTP_STATUS_RE = re.compile(
    r"\b(?:HTTP|status(?:\s+code)?)\s*[:=]?\s*([45]\d{2})\b",
    re.IGNORECASE,
)


def _claims_confirmed_root_cause(text: str) -> bool:
    for match in _CONFIRMED_ROOT_CAUSE_CLAIM_RE.finditer(text):
        prefix = text[max(0, match.start() - 28) : match.start()].lower()
        if any(
            neg in prefix
            for neg in (
                "not ",
                "not a ",
                "cannot confirm",
                "never confirm",
                "rather than ",
                "instead of ",
            )
        ):
            continue
        return True
    return False


def _reject_numeric_confidence(value: object) -> object:
    """Reject numeric probabilities and non-literal confidence values before Pydantic parsing."""
    if isinstance(value, (bool, int, float)):
        raise ValueError(
            "Confidence must be a qualitative classification ('high', 'medium', 'low', or 'insufficient-evidence'), not a numeric score or boolean."
        )
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned.endswith("%") or re.fullmatch(r"\d+(?:\.\d+)?", cleaned):
            raise ValueError(
                "Confidence must not be expressed as a numeric probability or percentage."
            )
        if cleaned not in _CONFIDENCE_SET:
            raise ValueError(
                f"Unsupported confidence value {cleaned!r}; expected one of {sorted(_CONFIDENCE_SET)}."
            )
    return value


def _normalize_string_items(
    values: list[str],
    *,
    field_name: str,
    max_item_length: int = _MAX_LIST_ITEM_LENGTH,
) -> list[str]:
    """Strip list strings, reject blanks, and enforce bounded per-item lengths."""
    normalized: list[str] = []
    for index, raw in enumerate(values):
        cleaned = raw.strip()
        if not cleaned:
            raise ValueError(
                f"{field_name}[{index}] must not be empty or whitespace-only."
            )
        if len(cleaned) > max_item_length:
            raise ValueError(
                f"{field_name}[{index}] exceeds maximum length of {max_item_length} characters."
            )
        normalized.append(cleaned)
    return normalized


def _map_confidence_to_state(
    confidence: ConfidenceClassification,
) -> PerformanceFindingConfidence:
    """Map AI confidence classification into Stage 8.3.2 state confidence literal."""
    if confidence == "insufficient-evidence":
        return "low"
    return confidence


class EvidenceReference(CamelCaseModel):
    """Citation linking an AI claim to existing deterministic/collector evidence."""

    ref_id: str = Field(..., min_length=1, max_length=200)
    source_type: EvidenceSourceType
    domain: RecommendationDomain
    observation_summary: str | None = Field(default=None, max_length=300)

    @field_validator("observation_summary")
    @classmethod
    def _reject_blank_summary(cls, value: str | None) -> str | None:
        if value is not None and not value:
            raise ValueError("observationSummary cannot be whitespace-only when set.")
        return value


class AIRecommendation(CamelCaseModel):
    """Grounded debugging or optimization recommendation produced by AI synthesis."""

    priority: IssueSeverity
    title: str = Field(..., min_length=1, max_length=200)
    description: str = Field(..., min_length=1, max_length=1000)
    related_domain: RecommendationDomain
    supporting_evidence_refs: list[EvidenceReference] = Field(
        ..., min_length=1, max_length=15
    )
    suggested_debugging_action: str = Field(..., min_length=1, max_length=1000)
    verification_step: str | None = Field(default=None, max_length=500)
    how_to_verify: str | None = Field(default=None, max_length=600)
    expected_observation: str | None = Field(default=None, max_length=500)

    @field_validator("verification_step", "how_to_verify", "expected_observation")
    @classmethod
    def _reject_blank_verification(cls, value: str | None, info: ValidationInfo) -> str | None:
        if value is not None and not value.strip():
            raise ValueError(f"{info.field_name} cannot be whitespace-only when set.")
        return value.strip() if value is not None else None


class SpecialistAnalysisOutput(CamelCaseModel):
    """Structured output contract for JavaScript, Network, or Performance specialists."""

    domain: SpecialistDomain
    status: SpecialistOutputStatus
    title: str = Field(..., min_length=1, max_length=200)
    explanation: str = Field(..., min_length=1, max_length=2000)
    evidence_refs: list[EvidenceReference] = Field(default_factory=list, max_length=20)
    possible_causes: list[str] = Field(default_factory=list, max_length=10)
    recommended_debugging_actions: list[str] = Field(default_factory=list, max_length=10)
    verification_steps: list[str] = Field(default_factory=list, max_length=10)
    confidence: ConfidenceClassification
    counter_evidence_notes: list[str] = Field(default_factory=list, max_length=10)
    limitations_or_uncertainty: list[str] = Field(default_factory=list, max_length=10)

    @field_validator(
        "possible_causes",
        "recommended_debugging_actions",
        "verification_steps",
        "counter_evidence_notes",
        "limitations_or_uncertainty",
    )
    @classmethod
    def _validate_string_lists(
        cls, value: list[str], info: ValidationInfo
    ) -> list[str]:
        return _normalize_string_items(value, field_name=str(info.field_name))

    @model_validator(mode="after")
    def _validate_evidence_and_uncertainty(self) -> SpecialistAnalysisOutput:
        if self.status == "completed":
            if self.confidence in ("high", "medium") and not self.evidence_refs:
                raise ValueError(
                    "Completed specialist outputs with 'high' or 'medium' confidence must cite at least one evidence reference."
                )
            if not self.evidence_refs and self.confidence != "insufficient-evidence":
                raise ValueError(
                    "Completed specialist outputs without evidence references must set confidence='insufficient-evidence'."
                )
        else:
            if not self.limitations_or_uncertainty:
                raise ValueError(
                    "Specialist outputs with status 'skipped' or 'failed' must document limitationsOrUncertainty."
                )

        if (
            self.confidence == "insufficient-evidence"
            and not self.limitations_or_uncertainty
        ):
            raise ValueError(
                "Outputs with confidence='insufficient-evidence' must document limitationsOrUncertainty."
            )

        return self


class CrossDomainHypothesis(CamelCaseModel):
    """Cross-domain root cause hypothesis backed by explicit telemetry references."""

    title: str = Field(..., min_length=1, max_length=200)
    hypothesis: str = Field(..., min_length=1, max_length=1200)
    involved_domains: list[SpecialistDomain] = Field(..., min_length=1, max_length=3)
    supporting_evidence_refs: list[EvidenceReference] = Field(
        ..., min_length=1, max_length=15
    )
    confidence: ConfidenceClassification
    uncertainty_notes: list[str] = Field(default_factory=list, max_length=5)
    counter_evidence_notes: list[str] = Field(default_factory=list, max_length=10)

    @field_validator("involved_domains")
    @classmethod
    def _deduplicate_domains(cls, value: list[SpecialistDomain]) -> list[SpecialistDomain]:
        seen: set[SpecialistDomain] = set()
        unique: list[SpecialistDomain] = []
        for domain in value:
            if domain not in seen:
                seen.add(domain)
                unique.append(domain)
        return unique

    @field_validator("uncertainty_notes", "counter_evidence_notes")
    @classmethod
    def _validate_uncertainty_notes(cls, value: list[str], info: ValidationInfo) -> list[str]:
        return _normalize_string_items(value, field_name=str(info.field_name))

    @model_validator(mode="after")
    def _validate_hypothesis_uncertainty(self) -> CrossDomainHypothesis:
        if self.confidence == "insufficient-evidence" and not self.uncertainty_notes:
            raise ValueError(
                "Hypotheses with confidence='insufficient-evidence' must preserve uncertaintyNotes."
            )
        return self


class SpecialistFindingRef(CamelCaseModel):
    """Pointer linking Supervisor synthesis to an individual specialist outcome."""

    domain: SpecialistDomain
    status: SpecialistOutputStatus
    title: str = Field(..., min_length=1, max_length=200)
    evidence_ref_ids: list[str] = Field(default_factory=list, max_length=20)

    @field_validator("evidence_ref_ids")
    @classmethod
    def _validate_ref_ids(cls, value: list[str]) -> list[str]:
        return _normalize_string_items(
            value, field_name="evidenceRefIds", max_item_length=200
        )


class SupervisorSynthesisOutput(CamelCaseModel):
    """Correlated multi-domain diagnostic synthesis produced by the Supervisor."""

    overall_diagnosis_summary: str = Field(..., min_length=1, max_length=2500)
    beginner_explanation: str | None = Field(default=None, max_length=2000)
    technical_explanation: str | None = Field(default=None, max_length=3000)
    most_important_issues: list[str] = Field(default_factory=list, max_length=10)
    cross_domain_hypotheses: list[CrossDomainHypothesis] = Field(
        default_factory=list, max_length=10
    )
    supporting_evidence: list[EvidenceReference] = Field(
        default_factory=list, max_length=25
    )
    prioritized_recommendations: list[AIRecommendation] = Field(
        default_factory=list, max_length=15
    )
    related_specialist_findings: list[SpecialistFindingRef] = Field(
        default_factory=list, max_length=10
    )
    confidence: ConfidenceClassification
    counter_evidence_notes: list[str] = Field(default_factory=list, max_length=15)
    unresolved_issues: list[str] = Field(default_factory=list, max_length=10)
    unresolved_questions_and_limitations: list[str] = Field(
        default_factory=list, max_length=15
    )

    @field_validator("confidence", mode="before")
    @classmethod
    def _reject_numeric_confidence_value(cls, value: object) -> object:
        return _reject_numeric_confidence(value)

    @field_validator("beginner_explanation", "technical_explanation")
    @classmethod
    def _validate_optional_explanations(
        cls, value: str | None, info: ValidationInfo
    ) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError(f"{info.field_name} cannot be blank when provided.")
        return cleaned

    @field_validator(
        "most_important_issues",
        "counter_evidence_notes",
        "unresolved_issues",
        "unresolved_questions_and_limitations",
    )
    @classmethod
    def _validate_limitations(cls, value: list[str], info: ValidationInfo) -> list[str]:
        return _normalize_string_items(value, field_name=str(info.field_name))

    @model_validator(mode="after")
    def _validate_synthesis_grounding(self) -> SupervisorSynthesisOutput:
        for text in (
            self.overall_diagnosis_summary,
            self.beginner_explanation,
            self.technical_explanation,
        ):
            if text and _claims_confirmed_root_cause(text):
                raise ValueError(
                    "Supervisor synthesis must separate observed facts from hypotheses and must not claim a confirmed root cause."
                )

        has_evidence = (
            bool(self.supporting_evidence)
            or any(
                len(hyp.supporting_evidence_refs) > 0
                for hyp in self.cross_domain_hypotheses
            )
            or any(
                len(rec.supporting_evidence_refs) > 0
                for rec in self.prioritized_recommendations
            )
            or any(
                len(ref.evidence_ref_ids) > 0
                for ref in self.related_specialist_findings
            )
        )

        if self.confidence in ("high", "medium") and not has_evidence:
            raise ValueError(
                "Supervisor synthesis with 'high' or 'medium' confidence must reference supporting evidence across hypotheses, recommendations, or specialist findings."
            )

        if (
            self.confidence == "insufficient-evidence"
            and not self.unresolved_questions_and_limitations
        ):
            raise ValueError(
                "Supervisor synthesis with confidence='insufficient-evidence' must document unresolvedQuestionsAndLimitations."
            )

        for action in self.prioritized_recommendations:
            combined = (
                f"{action.title} {action.description} {action.suggested_debugging_action}"
            )
            if _DESTRUCTIVE_ACTION_RE.search(combined):
                raise ValueError(
                    "Supervisor recommendations must not propose destructive or automatic code modifications."
                )

        return self


def _format_evidence_facts(refs: list[EvidenceReference]) -> tuple[str, ...]:
    facts: list[str] = []
    for ref in refs:
        if ref.observation_summary:
            facts.append(f"[{ref.ref_id}] {ref.observation_summary}")
        else:
            facts.append(f"[{ref.source_type}] {ref.ref_id}")
    return tuple(facts)


def _resolve_evidence_source(
    ref: EvidenceReference,
    *,
    default_source: HypothesisEvidenceSource = "deterministic-engine",
) -> HypothesisEvidenceSource:
    if ref.source_type in ("issue", "performance-finding", "deterministic-summary"):
        return "deterministic-engine"
    if ref.source_type == "javascript-error":
        return "javascript-analyst"
    if ref.source_type == "network-request":
        return "network-analyst"
    if ref.source_type == "performance-metric":
        return "performance-analyst"
    if ref.domain == "javascript":
        return "javascript-analyst"
    if ref.domain == "network":
        return "network-analyst"
    if ref.domain == "performance":
        return "performance-analyst"
    return default_source


def _build_hypothesis_evidence_items(
    refs: list[EvidenceReference],
    *,
    default_source: HypothesisEvidenceSource = "source-not-specified",
    relationship_note: str = "Cited as supporting observation for this hypothesis.",
) -> list[HypothesisEvidenceItem]:
    items: list[HypothesisEvidenceItem] = []
    for ref in refs[:25]:
        items.append(
            HypothesisEvidenceItem(
                source=_resolve_evidence_source(ref, default_source=default_source),
                source_type=ref.source_type[:60],
                domain=ref.domain[:40],
                observed_finding=(ref.observation_summary or f"Referenced {ref.source_type}: {ref.ref_id}")[:500],
                associated_issue_id=ref.ref_id[:160],
                relationship=relationship_note[:300],
            )
        )
    return items


def build_structured_action_and_verification_items(
    actions: list[AIRecommendation],
    *,
    source_label: str,
    hypotheses_titles: list[str] | None = None,
) -> tuple[list[AIRecommendationItem], list[AIVerificationStepItem]]:
    """Build structured Recommendation and Verification card models without inventing omitted fields."""
    rec_items: list[AIRecommendationItem] = []
    verif_items: list[AIVerificationStepItem] = []
    seen_rec_keys: set[tuple[str, str]] = set()
    default_hyp_title = hypotheses_titles[0][:300] if hypotheses_titles else None

    for idx, rec in enumerate(actions):
        dedupe_key = (
            rec.title.strip().lower(),
            rec.suggested_debugging_action.strip().lower(),
        )
        if dedupe_key in seen_rec_keys:
            continue
        seen_rec_keys.add(dedupe_key)

        rec_id = f"rec-{idx + 1}"
        related_ids = [
            ref.ref_id[:160]
            for ref in rec.supporting_evidence_refs
            if ref.ref_id
        ][:15]
        evidence_items = _build_hypothesis_evidence_items(
            rec.supporting_evidence_refs,
            relationship_note="Evidence reference linked to this recommended action.",
        )[:15]
        rec_items.append(
            AIRecommendationItem(
                id=rec_id,
                title=rec.title[:250],
                explanation=rec.description[:1000] if rec.description else None,
                priority=rec.priority,
                related_domain=rec.related_domain[:40],
                related_issue_ids=related_ids,
                supporting_evidence_refs=evidence_items,
                debugging_action=rec.suggested_debugging_action[:1000],
                verification_step=rec.verification_step[:500] if rec.verification_step else None,
                related_hypothesis_title=default_hyp_title,
                source=source_label[:60],
            )
        )

        if rec.verification_step:
            verif_items.append(
                AIVerificationStepItem(
                    id=f"verif-{len(verif_items) + 1}",
                    what_to_check=rec.verification_step[:500],
                    how_to_check=rec.how_to_verify[:1000] if rec.how_to_verify else None,
                    expected_observation=(
                        rec.expected_observation[:500] if rec.expected_observation else None
                    ),
                    related_hypothesis_title=default_hyp_title,
                    related_recommendation_title=rec.title[:250],
                    source=source_label[:60],
                )
            )

    return rec_items[:20], verif_items[:20]


def _build_specialist_error(
    output: SpecialistAnalysisOutput,
) -> SpecialistExecutionError | None:
    if output.status == "completed":
        return None
    detail = (
        "; ".join(output.limitations_or_uncertainty)
        if output.limitations_or_uncertainty
        else output.explanation
    )
    return {
        "code": f"{output.domain}_{output.status}",
        "message": detail[:500],
        "retryable": output.status == "failed",
    }


def specialist_output_to_javascript_state(
    output: SpecialistAnalysisOutput,
) -> JavaScriptSpecialistResult:
    """Convert a validated JavaScript SpecialistAnalysisOutput into LangGraph state format."""
    if output.domain != "javascript":
        raise ValueError(
            f"Expected specialist domain 'javascript', received {output.domain!r}."
        )

    related_issue_ids = tuple(
        ref.ref_id for ref in output.evidence_refs if ref.source_type == "issue"
    )
    return {
        "status": output.status,
        "summary": f"{output.title}: {output.explanation}",
        "confirmed_facts": _format_evidence_facts(output.evidence_refs),
        "root_cause_hypotheses": tuple(output.possible_causes),
        "debugging_actions": tuple(output.recommended_debugging_actions),
        "verification_steps": tuple(output.verification_steps),
        "related_issue_ids": related_issue_ids,
        "confidence": _map_confidence_to_state(output.confidence),
        "error": _build_specialist_error(output),
        "counter_evidence_notes": tuple(output.counter_evidence_notes),
        "supporting_evidence_items": tuple(
            item.model_dump(mode="json")
            for item in _build_hypothesis_evidence_items(
                output.evidence_refs,
                default_source="javascript-analyst",
                relationship_note="Evidence cited by JavaScript Error Analyst.",
            )
        ),
    }


def specialist_output_to_network_state(
    output: SpecialistAnalysisOutput,
) -> NetworkSpecialistResult:
    """Convert a validated Network SpecialistAnalysisOutput into LangGraph state format."""
    if output.domain != "network":
        raise ValueError(
            f"Expected specialist domain 'network', received {output.domain!r}."
        )

    related_issue_ids = tuple(
        ref.ref_id for ref in output.evidence_refs if ref.source_type == "issue"
    )
    related_request_ids = tuple(
        ref.ref_id
        for ref in output.evidence_refs
        if ref.source_type == "network-request"
    )
    return {
        "status": output.status,
        "summary": f"{output.title}: {output.explanation}",
        "confirmed_facts": _format_evidence_facts(output.evidence_refs),
        "likely_causes": tuple(output.possible_causes),
        "debugging_actions": tuple(output.recommended_debugging_actions),
        "verification_steps": tuple(output.verification_steps),
        "related_issue_ids": related_issue_ids,
        "related_request_ids": related_request_ids,
        "confidence": _map_confidence_to_state(output.confidence),
        "error": _build_specialist_error(output),
        "counter_evidence_notes": tuple(output.counter_evidence_notes),
        "supporting_evidence_items": tuple(
            item.model_dump(mode="json")
            for item in _build_hypothesis_evidence_items(
                output.evidence_refs,
                default_source="network-analyst",
                relationship_note="Evidence cited by Network Diagnosis Analyst.",
            )
        ),
    }


def specialist_output_to_performance_state(
    output: SpecialistAnalysisOutput,
) -> PerformanceSpecialistResult:
    """Convert a validated Performance SpecialistAnalysisOutput into LangGraph state format."""
    if output.domain != "performance":
        raise ValueError(
            f"Expected specialist domain 'performance', received {output.domain!r}."
        )

    related_finding_ids = [
        ref.ref_id
        for ref in output.evidence_refs
        if ref.source_type == "performance-finding"
    ]
    mapped_confidence = _map_confidence_to_state(output.confidence)
    hypotheses: list[RootCauseHypothesis] = []
    if output.possible_causes:
        hypotheses.append(
            RootCauseHypothesis(
                related_finding_ids=related_finding_ids[:15],
                severity="medium",
                confidence=mapped_confidence,
                confidence_label=output.confidence,
                title=output.title[:300],
                domains=["performance"],
                confirmed_facts=list(_format_evidence_facts(output.evidence_refs))[:20],
                possible_causes=output.possible_causes[:15],
                limitations=list(output.limitations_or_uncertainty)[:10],
                counter_evidence_notes=list(output.counter_evidence_notes)[:10],
                supporting_evidence_items=_build_hypothesis_evidence_items(
                    output.evidence_refs,
                    default_source="performance-analyst",
                    relationship_note="Performance telemetry or deterministic finding cited by Performance Analysis Analyst.",
                ),
                recommended_actions=output.recommended_debugging_actions[:15],
                verification_steps=output.verification_steps[:15],
            )
        )

    return {
        "status": output.status,
        "summary": f"{output.title}: {output.explanation}",
        "bottleneck_summary": (output.title,),
        "confirmed_facts": _format_evidence_facts(output.evidence_refs),
        "root_cause_hypotheses": tuple(hypotheses),
        "optimization_actions": tuple(output.recommended_debugging_actions),
        "verification_steps": tuple(output.verification_steps),
        "related_finding_ids": tuple(related_finding_ids),
        "confidence": mapped_confidence,
        "error": _build_specialist_error(output),
        "counter_evidence_notes": tuple(output.counter_evidence_notes),
    }


def supervisor_output_to_state_update(
    output: SupervisorSynthesisOutput,
) -> dict[str, object]:
    """Convert SupervisorSynthesisOutput into a partial DevLensAnalysisState update."""
    correlations: list[CrossDomainCorrelation] = []
    hypotheses: list[RootCauseHypothesis] = []
    mapped_confidence = _map_confidence_to_state(output.confidence)

    for item in output.cross_domain_hypotheses:
        item_confidence = _map_confidence_to_state(item.confidence)
        facts = _format_evidence_facts(item.supporting_evidence_refs)
        correlations.append(
            {
                "title": item.title,
                "domains": tuple(item.involved_domains),
                "explanation": item.hypothesis,
                "confirmed_evidence": facts,
                "confidence": item_confidence,
            }
        )
        finding_ids = [
            ref.ref_id
            for ref in item.supporting_evidence_refs
            if ref.source_type == "performance-finding"
        ]
        hypotheses.append(
            RootCauseHypothesis(
                related_finding_ids=finding_ids[:15],
                severity="medium",
                confidence=item_confidence,
                confidence_label=item.confidence,
                title=item.title[:300],
                domains=[str(d)[:40] for d in item.involved_domains[:6]],
                confirmed_facts=list(facts)[:20],
                possible_causes=[item.hypothesis[:500]],
                limitations=[
                    str(note)[:500]
                    for note in output.unresolved_questions_and_limitations[:10]
                ],
                uncertainty_notes=[str(note)[:500] for note in item.uncertainty_notes[:10]],
                counter_evidence_notes=[
                    str(note)[:500]
                    for note in (item.counter_evidence_notes or output.counter_evidence_notes)[:10]
                ],
                supporting_evidence_items=_build_hypothesis_evidence_items(
                    item.supporting_evidence_refs,
                    relationship_note="Cross-domain observation supporting this root-cause hypothesis.",
                ),
                recommended_actions=[],
                verification_steps=[],
            )
        )

    sorted_recs = sorted(
        output.prioritized_recommendations,
        key=lambda rec: _PRIORITY_SORT_ORDER[rec.priority],
    )
    prioritized: list[PrioritizedRecommendation] = []
    seen_rec_keys: set[tuple[str, str]] = set()
    for rec in sorted_recs:
        dedupe_key = (
            rec.title.strip().lower(),
            rec.suggested_debugging_action.strip().lower(),
        )
        if dedupe_key in seen_rec_keys:
            continue
        seen_rec_keys.add(dedupe_key)
        issue_ids = tuple(
            ref.ref_id
            for ref in rec.supporting_evidence_refs
            if ref.source_type == "issue"
        )
        finding_ids = tuple(
            ref.ref_id
            for ref in rec.supporting_evidence_refs
            if ref.source_type == "performance-finding"
        )
        prioritized.append(
            {
                "rank": len(prioritized) + 1,
                "priority": rec.priority,
                "domain": rec.related_domain,
                "title": rec.title,
                "action": rec.suggested_debugging_action,
                "rationale": rec.description,
                "verification_step": rec.verification_step,
                "how_to_verify": rec.how_to_verify,
                "expected_observation": rec.expected_observation,
                "related_issue_ids": issue_ids,
                "related_finding_ids": finding_ids,
                "supporting_evidence_items": tuple(
                    item.model_dump(mode="json")
                    for item in _build_hypothesis_evidence_items(
                        rec.supporting_evidence_refs,
                        relationship_note="Evidence cited by this prioritized recommendation.",
                    )
                ),
                "source": "supervisor-synthesis",
            }
        )

    conflicts_and_limits: list[str] = []
    for entry in (
        list(output.unresolved_issues)
        + list(output.unresolved_questions_and_limitations)
    ):
        text = entry.strip()
        if text and text not in conflicts_and_limits:
            conflicts_and_limits.append(text)

    synthesis: SupervisorSynthesisResult = {
        "status": "completed",
        "executive_summary": output.overall_diagnosis_summary,
        "correlations": tuple(correlations),
        "root_cause_hypotheses": tuple(hypotheses),
        "resolved_conflicts": tuple(conflicts_and_limits),
        "confidence": mapped_confidence,
        "error": None,
        "beginner_explanation": output.beginner_explanation,
        "technical_explanation": output.technical_explanation,
        "counter_evidence_notes": tuple(output.counter_evidence_notes),
    }

    return {
        "supervisor_synthesis": synthesis,
        "prioritized_recommendations": tuple(prioritized),
        "specialist_statuses": {"supervisor": "completed"},
    }


def collect_known_evidence_ids(state: DevLensAnalysisState) -> set[str]:
    """Collect valid deterministic and sanitized evidence identifiers from state."""
    known: set[str] = set()
    det = state["deterministic_findings"]
    for issue in det["validated_issues"]:
        known.add(issue.id)
        if issue.fingerprint:
            known.add(issue.fingerprint)
    for finding in det["performance_findings"]:
        known.add(finding.id)

    sanitized = state["sanitized_context"]
    for js_item in sanitized["javascript_items"]:
        known.add(js_item["issue_id"])
        if js_item["fingerprint"]:
            known.add(js_item["fingerprint"])
    for net_item in sanitized["network_items"]:
        known.add(net_item["request_id"])
        if net_item["issue_id"]:
            known.add(net_item["issue_id"])
    if sanitized["performance_context"] is not None:
        known.update(
            {
                "cwv:lcp",
                "cwv:inp",
                "cwv:cls",
                "long-task-summary",
                "resource-summary",
            }
        )

    return known


class StructuredRootCauseHypothesis(CamelCaseModel):
    """Evidence-linked root cause hypothesis explicitly separated from confirmed facts."""

    classification: Literal["hypothesis"] = "hypothesis"
    title: str = Field(..., min_length=1, max_length=200)
    hypothesis: str = Field(..., min_length=1, max_length=1200)
    confirmed_facts: list[str] = Field(default_factory=list, max_length=10)
    supporting_evidence_refs: list[EvidenceReference] = Field(
        default_factory=list, max_length=15
    )
    confidence: ConfidenceClassification
    uncertainty_notes: list[str] = Field(default_factory=list, max_length=5)
    counter_evidence_notes: list[str] = Field(default_factory=list, max_length=10)

    @field_validator("confidence", mode="before")
    @classmethod
    def _reject_numeric_confidence_value(cls, value: object) -> object:
        return _reject_numeric_confidence(value)

    @field_validator("confirmed_facts", "uncertainty_notes", "counter_evidence_notes")
    @classmethod
    def _validate_hypothesis_lists(
        cls, value: list[str], info: ValidationInfo
    ) -> list[str]:
        return _normalize_string_items(value, field_name=str(info.field_name))

    @model_validator(mode="after")
    def _validate_hypothesis_grounding(self) -> StructuredRootCauseHypothesis:
        if _claims_confirmed_root_cause(self.hypothesis) or _claims_confirmed_root_cause(
            self.title
        ):
            raise ValueError(
                "Root cause hypotheses must be framed as hypotheses, not confirmed root causes."
            )

        if self.confidence in ("high", "medium"):
            if not self.supporting_evidence_refs:
                raise ValueError(
                    "Hypotheses with 'high' or 'medium' confidence must reference supporting evidence."
                )
            if not self.confirmed_facts:
                raise ValueError(
                    "Hypotheses with 'high' or 'medium' confidence must list confirmedFacts separate from the hypothesis."
                )

        if self.confidence == "insufficient-evidence" and not self.uncertainty_notes:
            raise ValueError(
                "Hypotheses with confidence='insufficient-evidence' must document uncertaintyNotes."
            )

        return self

    def to_root_cause_hypothesis(
        self,
        *,
        severity: IssueSeverity = "medium",
        limitations: list[str] | None = None,
        extra_counter_evidence_notes: list[str] | None = None,
        default_source: HypothesisEvidenceSource = "source-not-specified",
    ) -> RootCauseHypothesis:
        """Convert into existing Stage 6.7 RootCauseHypothesis schema for dashboard/API reuse."""
        related_ids = [ref.ref_id[:120] for ref in self.supporting_evidence_refs][:15]
        facts = list(self.confirmed_facts)[:20] or list(
            _format_evidence_facts(self.supporting_evidence_refs)
        )[:20]
        domains: list[str] = []
        for ref in self.supporting_evidence_refs:
            if ref.domain not in domains and len(domains) < 6:
                domains.append(ref.domain)
        merged_counter: list[str] = []
        for note in list(self.counter_evidence_notes) + list(extra_counter_evidence_notes or []):
            text = str(note).strip()[:500]
            if text and text not in merged_counter and len(merged_counter) < 10:
                merged_counter.append(text)
        return RootCauseHypothesis(
            related_finding_ids=related_ids,
            severity=severity,
            confidence=_map_confidence_to_state(self.confidence),
            confidence_label=self.confidence,
            title=self.title[:300],
            domains=domains,
            confirmed_facts=facts,
            possible_causes=[self.hypothesis[:500]],
            uncertainty_notes=list(self.uncertainty_notes)[:10],
            limitations=[str(item)[:500] for item in (limitations or [])][:10],
            counter_evidence_notes=merged_counter,
            supporting_evidence_items=_build_hypothesis_evidence_items(
                self.supporting_evidence_refs,
                default_source=default_source,
            ),
            recommended_actions=[],
            verification_steps=[],
        )


class StructuredDebuggingExplanation(CamelCaseModel):
    """Structured, evidence-grounded AI debugging response contract (Stage 8.5.3).

    Separates beginner-friendly explanations, developer technical analysis,
    explicitly unconfirmed root-cause hypotheses, grounded evidence references,
    ordered debugging recommendations, bounded qualitative confidence (never a
    statistically calibrated probability), and diagnostic limitations.
    """

    issue_explanation: str = Field(..., min_length=1, max_length=2000)
    beginner_explanation: str = Field(..., min_length=1, max_length=2000)
    technical_explanation: str = Field(..., min_length=1, max_length=3000)
    root_cause_hypotheses: list[StructuredRootCauseHypothesis] = Field(
        ..., min_length=1, max_length=10
    )
    supporting_evidence: list[EvidenceReference] = Field(
        default_factory=list, max_length=25
    )
    recommended_actions: list[AIRecommendation] = Field(
        default_factory=list, max_length=10
    )
    confidence: ConfidenceClassification
    counter_evidence_notes: list[str] = Field(default_factory=list, max_length=15)
    limitations: list[str] = Field(..., min_length=1, max_length=10)

    @field_validator("confidence", mode="before")
    @classmethod
    def _reject_numeric_confidence_value(cls, value: object) -> object:
        return _reject_numeric_confidence(value)

    @field_validator("limitations", "counter_evidence_notes")
    @classmethod
    def _validate_limitations_list(cls, value: list[str], info: ValidationInfo) -> list[str]:
        return _normalize_string_items(value, field_name=str(info.field_name))

    @model_validator(mode="after")
    def _validate_structured_grounding(self) -> StructuredDebuggingExplanation:
        if any(
            _claims_confirmed_root_cause(text)
            for text in (
                self.issue_explanation,
                self.beginner_explanation,
                self.technical_explanation,
            )
        ):
            raise ValueError(
                "Explanations must distinguish observed facts from hypotheses and must not claim a confirmed root cause."
            )

        has_hypothesis_evidence = any(
            len(hyp.supporting_evidence_refs) > 0 for hyp in self.root_cause_hypotheses
        )
        has_action_evidence = any(
            len(rec.supporting_evidence_refs) > 0 for rec in self.recommended_actions
        )
        has_any_evidence = bool(
            self.supporting_evidence or has_hypothesis_evidence or has_action_evidence
        )

        if self.confidence in ("high", "medium") and (
            not self.supporting_evidence or not (has_hypothesis_evidence or has_action_evidence)
        ):
            raise ValueError(
                "Structured explanations with 'high' or 'medium' confidence must supply supportingEvidence and evidence-linked hypotheses or actions."
            )

        if not has_any_evidence and self.confidence != "insufficient-evidence":
            raise ValueError(
                "Structured explanations without supporting evidence must report confidence='insufficient-evidence'."
            )

        for action in self.recommended_actions:
            combined = f"{action.title} {action.description} {action.suggested_debugging_action}"
            if _DESTRUCTIVE_ACTION_RE.search(combined):
                raise ValueError(
                    "Recommended debugging actions must not propose destructive or automatic code modifications."
                )

        return self


# Constraint bounds enforced locally by Pydantic after parsing; stripping them from the
# provider-facing JSON Schema avoids finite-state explosion in Gemini constrained decoding.
_GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS = frozenset(
    {"$defs", "minLength", "maxLength", "minItems", "maxItems"}
)


def _resolve_json_schema_refs(
    node: Any,
    defs: Mapping[str, Any],
    *,
    in_properties: bool = False,
) -> Any:
    if isinstance(node, list):
        return [_resolve_json_schema_refs(item, defs) for item in node]
    if not isinstance(node, Mapping):
        return node

    if not in_properties and "$ref" in node and isinstance(node["$ref"], str):
        ref_path = node["$ref"]
        prefix = "#/$defs/"
        if ref_path.startswith(prefix):
            def_name = ref_path[len(prefix) :]
            if def_name in defs:
                resolved = copy.deepcopy(defs[def_name])
                for key, value in node.items():
                    if (
                        key not in ("$ref", "title")
                        and key not in _GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS
                    ):
                        resolved[key] = _resolve_json_schema_refs(
                            value, defs, in_properties=(key == "properties")
                        )
                return _resolve_json_schema_refs(resolved, defs)

    out: dict[str, Any] = {}
    for key, value in node.items():
        if not in_properties and key in _GEMINI_UNSUPPORTED_SCHEMA_KEYWORDS:
            continue
        # Strip JSON Schema metadata "title" annotations, never actual model fields named "title" inside "properties".
        if not in_properties and key == "title" and isinstance(value, str):
            continue
        out[key] = _resolve_json_schema_refs(
            value, defs, in_properties=(key == "properties")
        )
    return out


def _build_dereferenced_json_schema(model_cls: type[CamelCaseModel]) -> dict[str, Any]:
    raw_schema = model_cls.model_json_schema(by_alias=False)
    defs = raw_schema.get("$defs", {})
    if not isinstance(defs, Mapping):
        defs = {}
    resolved = _resolve_json_schema_refs(raw_schema, defs)
    if not isinstance(resolved, dict):
        raise TypeError(f"{model_cls.__name__} schema must resolve to a dict.")
    return resolved


def build_structured_explanation_json_schema() -> dict[str, Any]:
    """Build a dereferenced JSON Schema dictionary compatible with Gemini response_format."""
    return _build_dereferenced_json_schema(StructuredDebuggingExplanation)


def build_supervisor_synthesis_json_schema() -> dict[str, Any]:
    """Build a dereferenced JSON Schema dictionary for SupervisorSynthesisOutput."""
    return _build_dereferenced_json_schema(SupervisorSynthesisOutput)


def collect_known_evidence_ids_from_sanitized_context(
    sanitized_context: SanitizedAIContext,
) -> dict[str, Any]:
    """Extract verified evidence IDs, domain inventories, and observed statuses from SanitizedAIContext."""
    js_ids: set[str] = set()
    js_issue_ids: set[str] = set()
    network_ids: set[str] = set()
    network_issue_ids: set[str] = set()
    observed_statuses: set[int] = set()
    performance_ids: set[str] = set()
    unavailable_cwv_metrics: set[str] = set()

    for js_item in sanitized_context.get("javascript_items", ()):
        issue_id = js_item.get("issue_id")
        if issue_id:
            js_ids.add(issue_id)
            js_issue_ids.add(issue_id)
        fp = js_item.get("fingerprint")
        if fp:
            js_ids.add(fp)

    for net_item in sanitized_context.get("network_items", ()):
        req_id = net_item.get("request_id")
        if req_id:
            network_ids.add(req_id)
        issue_id = net_item.get("issue_id")
        if issue_id:
            network_ids.add(issue_id)
            network_issue_ids.add(issue_id)
        status_code = net_item.get("status_code")
        if isinstance(status_code, int):
            observed_statuses.add(status_code)

    perf_ctx = sanitized_context.get("performance_context")
    if perf_ctx is not None:
        for finding in perf_ctx.get("redacted_findings", ()):
            finding_id = finding.get("finding_id")
            if finding_id:
                performance_ids.add(finding_id)
        cwv = perf_ctx.get("core_web_vitals")
        if cwv is not None:
            for metric_name, metric_id in (
                ("lcp", "cwv:lcp"),
                ("inp", "cwv:inp"),
                ("cls", "cwv:cls"),
            ):
                performance_ids.add(metric_id)
                obs = getattr(cwv, metric_name, None)
                if obs is not None and getattr(obs, "value", None) is None:
                    unavailable_cwv_metrics.add(metric_id)
        performance_ids.update({"long-task-summary", "resource-summary"})

    summary_ids = {"summary:unified"}
    if perf_ctx is not None:
        summary_ids.update({"long-task-summary", "resource-summary"})
    all_ids = js_ids | network_ids | performance_ids | summary_ids
    return {
        "all": all_ids,
        "javascript": js_ids,
        "js_issues": js_issue_ids,
        "network": network_ids,
        "network_issues": network_issue_ids,
        "performance": performance_ids,
        "summary": summary_ids,
        "observed_statuses": observed_statuses,
        "unavailable_cwv_metrics": unavailable_cwv_metrics,
        "has_javascript": bool(sanitized_context.get("javascript_items")),
        "has_network": bool(sanitized_context.get("network_items")),
        "has_performance": perf_ctx is not None,
    }


def _validate_evidence_ref_grounding(
    ref: EvidenceReference,
    inventory: Mapping[str, Any],
) -> None:
    if ref.ref_id not in inventory["all"]:
        raise ValueError(
            f"Unsupported or fabricated evidence reference id: {ref.ref_id!r}."
        )

    if ref.source_type == "javascript-error":
        if not inventory["has_javascript"] or ref.ref_id not in inventory["javascript"]:
            raise ValueError(
                f"Evidence reference {ref.ref_id!r} claims 'javascript-error' not present in supplied context."
            )
    elif ref.source_type == "network-request":
        if not inventory["has_network"] or ref.ref_id not in inventory["network"]:
            raise ValueError(
                f"Evidence reference {ref.ref_id!r} claims 'network-request' not present in supplied context."
            )
    elif ref.source_type == "issue":
        if (
            ref.ref_id not in inventory["js_issues"]
            and ref.ref_id not in inventory["network_issues"]
        ):
            raise ValueError(
                f"Evidence reference {ref.ref_id!r} does not match any supplied issue id."
            )
    elif ref.source_type in ("performance-finding", "performance-metric"):
        if not inventory["has_performance"] or ref.ref_id not in inventory["performance"]:
            raise ValueError(
                f"Evidence reference {ref.ref_id!r} claims performance telemetry not present in supplied context."
            )
    elif ref.source_type == "deterministic-summary":
        if ref.ref_id not in inventory["summary"]:
            raise ValueError(
                f"Evidence reference {ref.ref_id!r} is not a valid deterministic summary reference."
            )

    if ref.domain == "javascript" and ref.ref_id not in inventory["javascript"]:
        raise ValueError(
            f"JavaScript-domain evidence reference {ref.ref_id!r} is absent from supplied JS telemetry."
        )
    if ref.domain == "network" and ref.ref_id not in inventory["network"]:
        raise ValueError(
            f"Network-domain evidence reference {ref.ref_id!r} is absent from supplied Network telemetry."
        )
    if ref.domain == "performance" and ref.ref_id not in inventory["performance"]:
        raise ValueError(
            f"Performance-domain evidence reference {ref.ref_id!r} is absent from supplied Performance telemetry."
        )

    if ref.observation_summary:
        for match in _CITED_HTTP_STATUS_RE.finditer(ref.observation_summary):
            status = int(match.group(1))
            if status not in inventory["observed_statuses"]:
                raise ValueError(
                    f"Evidence observation cites unobserved HTTP status {status}."
                )
        if (
            ref.ref_id in inventory["unavailable_cwv_metrics"]
            and re.search(r"\b\d+(?:\.\d+)?\s*(?:ms|s)\b", ref.observation_summary, re.I)
        ):
            raise ValueError(
                f"Evidence observation fabricates numeric timing for unavailable metric {ref.ref_id!r}."
            )


def validate_structured_explanation_against_context(
    explanation: StructuredDebuggingExplanation,
    sanitized_context: SanitizedAIContext,
) -> StructuredDebuggingExplanation:
    """Validate that all structured AI evidence and confirmed facts exist in SanitizedAIContext."""
    inventory = collect_known_evidence_ids_from_sanitized_context(sanitized_context)

    for ref in explanation.supporting_evidence:
        _validate_evidence_ref_grounding(ref, inventory)

    for hyp in explanation.root_cause_hypotheses:
        for ref in hyp.supporting_evidence_refs:
            _validate_evidence_ref_grounding(ref, inventory)
        for fact in hyp.confirmed_facts:
            for match in _CITED_HTTP_STATUS_RE.finditer(fact):
                status = int(match.group(1))
                if status not in inventory["observed_statuses"]:
                    raise ValueError(
                        f"Hypothesis confirmedFact cites unobserved HTTP status {status}."
                    )

    for action in explanation.recommended_actions:
        for ref in action.supporting_evidence_refs:
            _validate_evidence_ref_grounding(ref, inventory)

    return explanation


def validate_supervisor_synthesis_against_context(
    synthesis: SupervisorSynthesisOutput,
    sanitized_context: SanitizedAIContext,
) -> SupervisorSynthesisOutput:
    """Verify Supervisor hypotheses, recommendations, and evidence refs match SanitizedAIContext."""
    inventory = collect_known_evidence_ids_from_sanitized_context(sanitized_context)
    active_domains: set[SpecialistDomain] = set()
    if inventory["has_javascript"]:
        active_domains.add("javascript")
    if inventory["has_network"]:
        active_domains.add("network")
    if inventory["has_performance"]:
        active_domains.add("performance")

    for ref in synthesis.supporting_evidence:
        _validate_evidence_ref_grounding(ref, inventory)

    for hyp in synthesis.cross_domain_hypotheses:
        for domain in hyp.involved_domains:
            if domain not in active_domains:
                raise ValueError(
                    f"Cross-domain hypothesis references absent domain {domain!r}."
                )
        for ref in hyp.supporting_evidence_refs:
            _validate_evidence_ref_grounding(ref, inventory)

    for rec in synthesis.prioritized_recommendations:
        for ref in rec.supporting_evidence_refs:
            _validate_evidence_ref_grounding(ref, inventory)

    for finding_ref in synthesis.related_specialist_findings:
        if finding_ref.domain not in active_domains and finding_ref.status == "completed":
            raise ValueError(
                f"Supervisor cites completed specialist finding for absent domain {finding_ref.domain!r}."
            )
        for ref_id in finding_ref.evidence_ref_ids:
            if ref_id not in inventory["all"]:
                raise ValueError(
                    f"Specialist finding reference cites unknown evidence id {ref_id!r}."
                )

    return synthesis


__all__ = [
    "AIRecommendation",
    "ConfidenceClassification",
    "CrossDomainHypothesis",
    "EvidenceReference",
    "EvidenceSourceType",
    "RecommendationDomain",
    "SpecialistAnalysisOutput",
    "SpecialistDomain",
    "SpecialistFindingRef",
    "SpecialistOutputStatus",
    "StructuredDebuggingExplanation",
    "StructuredRootCauseHypothesis",
    "SupervisorSynthesisOutput",
    "VALID_CONFIDENCE_CLASSIFICATIONS",
    "VALID_RECOMMENDATION_DOMAINS",
    "VALID_SPECIALIST_DOMAINS",
    "VALID_SPECIALIST_OUTPUT_STATUSES",
    "build_structured_action_and_verification_items",
    "build_structured_explanation_json_schema",
    "build_supervisor_synthesis_json_schema",
    "collect_known_evidence_ids",
    "collect_known_evidence_ids_from_sanitized_context",
    "specialist_output_to_javascript_state",
    "specialist_output_to_network_state",
    "specialist_output_to_performance_state",
    "supervisor_output_to_state_update",
    "validate_structured_explanation_against_context",
    "validate_supervisor_synthesis_against_context",
]
