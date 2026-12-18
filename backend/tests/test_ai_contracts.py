"""Unit tests for Stage 8.3.3 structured AI output contracts and validation rules."""

from __future__ import annotations

import pytest
from langgraph.graph import END, START, StateGraph
from pydantic import ValidationError

from app.ai import (
    VALID_CONFIDENCE_CLASSIFICATIONS,
    VALID_RECOMMENDATION_DOMAINS,
    VALID_SPECIALIST_DOMAINS,
    VALID_SPECIALIST_OUTPUT_STATUSES,
    AIRecommendation,
    CrossDomainHypothesis,
    DevLensAnalysisState,
    EvidenceReference,
    SpecialistAnalysisOutput,
    SpecialistFindingRef,
    SupervisorSynthesisOutput,
    collect_known_evidence_ids,
    create_initial_analysis_state,
    specialist_output_to_javascript_state,
    specialist_output_to_network_state,
    specialist_output_to_performance_state,
    supervisor_output_to_state_update,
)
from tests.test_langgraph_state import _build_full_unified_request


def _js_ref() -> EvidenceReference:
    return EvidenceReference(
        ref_id="issue-js-1",
        source_type="issue",
        domain="javascript",
        observation_summary="TypeError in checkout.js line 42",
    )


def _net_ref() -> EvidenceReference:
    return EvidenceReference(
        ref_id="net-3",
        source_type="network-request",
        domain="network",
        observation_summary="POST /orders returned HTTP 500",
    )


def _perf_ref() -> EvidenceReference:
    return EvidenceReference(
        ref_id="cwv-lcp-needs-improvement",
        source_type="performance-finding",
        domain="performance",
        observation_summary="LCP observed at 3.20 s",
    )


@pytest.mark.parametrize("domain", VALID_SPECIALIST_DOMAINS)
def test_valid_specialist_outputs_across_supported_domains(domain: str) -> None:
    """SpecialistAnalysisOutput accepts javascript, network, and performance outputs."""
    ref = _js_ref() if domain == "javascript" else (_net_ref() if domain == "network" else _perf_ref())
    output = SpecialistAnalysisOutput(
        domain=domain,  # type: ignore[arg-type]
        status="completed",
        title=f"{domain.capitalize()} root cause summary",
        explanation=f"Explains observed {domain} behavior based on deterministic evidence.",
        evidence_refs=[ref],
        possible_causes=["Likely downstream failure triggered this symptom."],
        recommended_debugging_actions=["Inspect telemetry around the cited reference ID."],
        verification_steps=["Re-run the flow and check DevLens output."],
        confidence="high",
    )

    assert output.domain == domain
    assert output.status == "completed"
    assert output.limitations_or_uncertainty == []


@pytest.mark.parametrize("status", ["skipped", "failed"])
def test_skipped_and_failed_specialist_outputs_require_uncertainty_notes(
    status: str,
) -> None:
    """Skipped or failed specialist results are valid only when limitations are documented."""
    valid = SpecialistAnalysisOutput(
        domain="performance",
        status=status,  # type: ignore[arg-type]
        title=f"Performance specialist {status}",
        explanation="Specialist could not produce a full diagnosis.",
        confidence="insufficient-evidence",
        limitations_or_uncertainty=["INP telemetry was unavailable (null)."],
    )
    assert valid.status == status
    assert valid.evidence_refs == []

    with pytest.raises(ValidationError, match="limitationsOrUncertainty"):
        SpecialistAnalysisOutput(
            domain="performance",
            status=status,  # type: ignore[arg-type]
            title=f"Performance specialist {status}",
            explanation="Missing uncertainty note.",
            confidence="low",
            limitations_or_uncertainty=[],
        )


def test_valid_supervisor_synthesis_and_camel_case_roundtrip() -> None:
    """SupervisorSynthesisOutput validates, serializes to camelCase, and round-trips."""
    rec_low = AIRecommendation(
        priority="medium",
        title="Split non-critical checkout scripts",
        description="Large bundle coincided with elevated LCP.",
        related_domain="performance",
        supporting_evidence_refs=[_perf_ref()],
        suggested_debugging_action="Defer non-critical checkout script modules.",
        verification_step=None,
    )
    rec_high = AIRecommendation(
        priority="critical",
        title="Resolve /orders HTTP 500 error",
        description="Order submission failure precedes frontend TypeError.",
        related_domain="cross-domain",
        supporting_evidence_refs=[_net_ref(), _js_ref()],
        suggested_debugging_action="Check backend /orders logs and add client null guard.",
        verification_step="Submit a test checkout and confirm HTTP 2xx with zero JS errors.",
    )

    synthesis = SupervisorSynthesisOutput(
        overall_diagnosis_summary=(
            "Checkout failure stems from a server 500 on /orders coupled with unguarded null cart handling."
        ),
        cross_domain_hypotheses=[
            CrossDomainHypothesis(
                title="Failed /orders response leaves checkout state null",
                hypothesis="POST /orders HTTP 500 may omit expected total fields consumed by checkout.js.",
                involved_domains=["network", "javascript", "network"],
                supporting_evidence_refs=[_net_ref(), _js_ref()],
                confidence="medium",
            )
        ],
        prioritized_recommendations=[rec_low, rec_high],
        related_specialist_findings=[
            SpecialistFindingRef(
                domain="javascript",
                status="completed",
                title="Null dereference in checkout.js",
                evidence_ref_ids=["issue-js-1"],
            ),
            SpecialistFindingRef(
                domain="network",
                status="completed",
                title="Server error on POST /orders",
                evidence_ref_ids=["net-3"],
            ),
        ],
        confidence="high",
        unresolved_questions_and_limitations=[
            "Server application stack trace was not collected by browser extension."
        ],
    )

    # involved_domains deduplicates cleanly preserving order
    assert synthesis.cross_domain_hypotheses[0].involved_domains == [
        "network",
        "javascript",
    ]

    dumped = synthesis.model_dump(by_alias=True, mode="json")
    assert "overallDiagnosisSummary" in dumped
    assert "crossDomainHypotheses" in dumped
    assert "prioritizedRecommendations" in dumped
    assert dumped["prioritizedRecommendations"][0]["verificationStep"] is None

    rehydrated = SupervisorSynthesisOutput.model_validate_json(
        synthesis.model_dump_json(by_alias=True)
    )
    assert rehydrated == synthesis


@pytest.mark.parametrize(
    "bad_domain", ["security", "cross-domain", "all", "", 123]
)
def test_rejects_unsupported_specialist_domain(bad_domain: object) -> None:
    """Unsupported specialist domains are rejected."""
    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain=bad_domain,  # type: ignore[arg-type]
            status="completed",
            title="Test",
            explanation="Test explanation",
            evidence_refs=[_js_ref()],
            confidence="medium",
        )


@pytest.mark.parametrize("bad_status", ["pending", "running", "partial", ""])
def test_rejects_unsupported_specialist_status(bad_status: object) -> None:
    """Only completed, skipped, and failed specialist statuses are permitted."""
    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="javascript",
            status=bad_status,  # type: ignore[arg-type]
            title="Test",
            explanation="Test explanation",
            evidence_refs=[_js_ref()],
            confidence="medium",
        )


@pytest.mark.parametrize("bad_priority", ["urgent", "High", "p0", 1, None])
def test_rejects_unsupported_recommendation_priority(bad_priority: object) -> None:
    """Unsupported recommendation priority values fail validation."""
    with pytest.raises(ValidationError):
        AIRecommendation(
            priority=bad_priority,  # type: ignore[arg-type]
            title="Valid title",
            description="Valid description",
            related_domain="javascript",
            supporting_evidence_refs=[_js_ref()],
            suggested_debugging_action="Valid debugging action",
        )


@pytest.mark.parametrize("bad_confidence", [0.85, 90, 1.0, "0.85", "90%", "certain", None])
def test_rejects_numeric_probabilities_and_invalid_confidence_values(
    bad_confidence: object,
) -> None:
    """Confidence must be a controlled classification, never a numerical probability."""
    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="network",
            status="completed",
            title="HTTP 500 failure",
            explanation="Detected failed request.",
            evidence_refs=[_net_ref()],
            confidence=bad_confidence,  # type: ignore[arg-type]
        )


@pytest.mark.parametrize("confidence", VALID_CONFIDENCE_CLASSIFICATIONS)
def test_accepts_all_valid_confidence_classifications_with_proper_backing(
    confidence: str,
) -> None:
    """All supported confidence classifications succeed when grounding requirements hold."""
    limitations = (
        ["Insufficient longitudinal samples collected."]
        if confidence == "insufficient-evidence"
        else []
    )
    refs = [] if confidence == "insufficient-evidence" else [_js_ref()]
    model = SpecialistAnalysisOutput(
        domain="javascript",
        status="completed",
        title="Confidence check",
        explanation="Checks controlled classification handling.",
        evidence_refs=refs,
        confidence=confidence,  # type: ignore[arg-type]
        limitations_or_uncertainty=limitations,
    )
    assert model.confidence == confidence


def test_preserves_uncertainty_and_rejects_ungrounded_claims() -> None:
    """Completed claims cannot omit evidence at high/medium confidence or hide uncertainty."""
    with pytest.raises(ValidationError, match="cite at least one evidence reference"):
        SpecialistAnalysisOutput(
            domain="javascript",
            status="completed",
            title="Ungrounded high confidence",
            explanation="Attempts high confidence without citations.",
            evidence_refs=[],
            confidence="high",
        )

    with pytest.raises(ValidationError, match="insufficient-evidence"):
        SpecialistAnalysisOutput(
            domain="network",
            status="completed",
            title="Low confidence without evidence",
            explanation="Attempts low confidence without citations.",
            evidence_refs=[],
            confidence="low",
        )

    with pytest.raises(ValidationError, match="limitationsOrUncertainty"):
        SpecialistAnalysisOutput(
            domain="network",
            status="completed",
            title="Insufficient evidence missing notes",
            explanation="Evidence is missing but limitations are omitted.",
            evidence_refs=[],
            confidence="insufficient-evidence",
            limitations_or_uncertainty=[],
        )

    with pytest.raises(ValidationError, match="unresolvedQuestionsAndLimitations"):
        SupervisorSynthesisOutput(
            overall_diagnosis_summary="Evidence too sparse to conclude.",
            confidence="insufficient-evidence",
            unresolved_questions_and_limitations=[],
        )

    with pytest.raises(ValidationError, match="supporting evidence"):
        SupervisorSynthesisOutput(
            overall_diagnosis_summary="High confidence without any evidence.",
            confidence="high",
        )


def test_rejects_missing_required_fields_and_empty_strings() -> None:
    """Missing required fields or whitespace-only titles/explanations/items fail."""
    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput.model_validate(
            {
                "domain": "javascript",
                "status": "completed",
                "title": "   ",
                "explanation": "Non-empty explanation",
                "evidenceRefs": [_js_ref().model_dump(by_alias=True)],
                "confidence": "medium",
            }
        )

    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="javascript",
            status="completed",
            title="Valid title",
            explanation="  ",
            evidence_refs=[_js_ref()],
            confidence="medium",
        )

    with pytest.raises(ValidationError, match="whitespace-only"):
        SpecialistAnalysisOutput(
            domain="javascript",
            status="completed",
            title="Valid title",
            explanation="Valid explanation",
            evidence_refs=[_js_ref()],
            possible_causes=["   "],
            confidence="medium",
        )

    with pytest.raises(ValidationError):
        AIRecommendation(
            priority="high",
            title="Valid title",
            description="Valid description",
            related_domain="javascript",
            supporting_evidence_refs=[],
            suggested_debugging_action="Check logs.",
        )


def test_enforces_size_limits_and_blocks_invented_telemetry_fields() -> None:
    """Bounds string lengths, list sizes, and rejects extra invented metric fields."""
    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="javascript",
            status="completed",
            title="x" * 201,
            explanation="Valid explanation",
            evidence_refs=[_js_ref()],
            confidence="medium",
        )

    with pytest.raises(ValidationError):
        SpecialistAnalysisOutput(
            domain="network",
            status="completed",
            title="Too many causes",
            explanation="Exceeds max_length=10 list bound.",
            evidence_refs=[_net_ref()],
            possible_causes=[f"Cause {i}" for i in range(11)],
            confidence="medium",
        )

    # Extra invented telemetry fields (statusCode, performanceScore, lcp, etc.) are forbidden
    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        SpecialistAnalysisOutput.model_validate(
            {
                "domain": "network",
                "status": "completed",
                "title": "Network issue",
                "explanation": "Server error observed.",
                "evidenceRefs": [_net_ref().model_dump(by_alias=True)],
                "confidence": "medium",
                "statusCode": 503,
            }
        )

    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        SupervisorSynthesisOutput.model_validate(
            {
                "overallDiagnosisSummary": "Performance score degraded.",
                "confidence": "low",
                "performanceScore": 42,
            }
        )


def test_contracts_integrate_cleanly_with_stage_8_3_2_langgraph_state() -> None:
    """Validated AI outputs convert into DevLensAnalysisState and preserve deterministic findings."""
    request = _build_full_unified_request()
    initial_state = create_initial_analysis_state(request)
    known_ids = collect_known_evidence_ids(initial_state)
    assert {"issue-js-1", "net-3", "cwv-lcp-needs-improvement", "cwv:lcp"}.issubset(
        known_ids
    )

    js_output = SpecialistAnalysisOutput(
        domain="javascript",
        status="completed",
        title="Null dereference in checkout.js",
        explanation="TypeError repeats when cart total is read from null object.",
        evidence_refs=[_js_ref()],
        possible_causes=["Cart payload omitted or null after failed API request."],
        recommended_debugging_actions=["Guard cart.total access before formatting."],
        verification_steps=["Test checkout rendering with null API payload."],
        confidence="high",
    )
    net_output = SpecialistAnalysisOutput(
        domain="network",
        status="completed",
        title="POST /orders returned HTTP 500",
        explanation="Order creation endpoint failed during checkout.",
        evidence_refs=[
            _net_ref(),
            EvidenceReference(
                ref_id="issue-net-500",
                source_type="issue",
                domain="network",
            ),
        ],
        possible_causes=["Unhandled server exception in /orders handler."],
        recommended_debugging_actions=["Inspect server logs for /orders request failures."],
        verification_steps=["Replay POST /orders and verify HTTP 2xx."],
        confidence="high",
    )
    perf_output = SpecialistAnalysisOutput(
        domain="performance",
        status="completed",
        title="LCP needs improvement while INP is unavailable",
        explanation="Render-blocking script bundle slowed LCP; INP was not captured.",
        evidence_refs=[_perf_ref()],
        possible_causes=["Large JS bundle delayed initial contentful paint."],
        recommended_debugging_actions=["Defer non-critical bundle execution."],
        verification_steps=["Re-measure LCP; confirm INP stays null until interaction."],
        confidence="insufficient-evidence",
        limitations_or_uncertainty=["INP has value=null (unsupported in session)."],
    )
    supervisor_output = SupervisorSynthesisOutput(
        overall_diagnosis_summary="POST /orders 500 and checkout JS TypeError correlate.",
        cross_domain_hypotheses=[
            CrossDomainHypothesis(
                title="Failed /orders triggers checkout TypeError",
                hypothesis="Client reads null response payload after HTTP 500.",
                involved_domains=["network", "javascript"],
                supporting_evidence_refs=[_net_ref(), _js_ref()],
                confidence="high",
            )
        ],
        prioritized_recommendations=[
            AIRecommendation(
                priority="medium",
                title="Defer non-critical bundle",
                description="Reduces LCP delay.",
                related_domain="performance",
                supporting_evidence_refs=[_perf_ref()],
                suggested_debugging_action="Code-split checkout bundle.",
            ),
            AIRecommendation(
                priority="critical",
                title="Fix POST /orders server failure",
                description="Primary blocker preventing order completion.",
                related_domain="cross-domain",
                supporting_evidence_refs=[_net_ref(), _js_ref()],
                suggested_debugging_action="Fix /orders 500 and guard null payload.",
                verification_step="Confirm HTTP 200 and zero console errors.",
            ),
        ],
        related_specialist_findings=[
            SpecialistFindingRef(
                domain="javascript",
                status="completed",
                title=js_output.title,
                evidence_ref_ids=["issue-js-1"],
            ),
            SpecialistFindingRef(
                domain="network",
                status="completed",
                title=net_output.title,
                evidence_ref_ids=["net-3"],
            ),
            SpecialistFindingRef(
                domain="performance",
                status="completed",
                title=perf_output.title,
                evidence_ref_ids=["cwv-lcp-needs-improvement"],
            ),
        ],
        confidence="high",
        unresolved_questions_and_limitations=["INP remains unavailable."],
    )

    def js_node(_state: DevLensAnalysisState) -> dict[str, object]:
        return {
            "javascript_result": specialist_output_to_javascript_state(js_output),
            "specialist_statuses": {"javascript": js_output.status},
        }

    def net_node(_state: DevLensAnalysisState) -> dict[str, object]:
        return {
            "network_result": specialist_output_to_network_state(net_output),
            "specialist_statuses": {"network": net_output.status},
        }

    def perf_node(_state: DevLensAnalysisState) -> dict[str, object]:
        return {
            "performance_result": specialist_output_to_performance_state(perf_output),
            "specialist_statuses": {"performance": perf_output.status},
        }

    def supervisor_node(_state: DevLensAnalysisState) -> dict[str, object]:
        update = supervisor_output_to_state_update(supervisor_output)
        update["ai_enrichment_status"] = "completed"
        return update

    builder = StateGraph(DevLensAnalysisState)
    builder.add_node("js", js_node)
    builder.add_node("net", net_node)
    builder.add_node("perf", perf_node)
    builder.add_node("supervisor", supervisor_node)
    builder.add_edge(START, "js")
    builder.add_edge(START, "net")
    builder.add_edge(START, "perf")
    builder.add_edge(["js", "net", "perf"], "supervisor")
    builder.add_edge("supervisor", END)

    final_state = builder.compile().invoke(initial_state)

    assert final_state["javascript_result"] is not None
    assert final_state["javascript_result"]["related_issue_ids"] == ("issue-js-1",)
    assert final_state["network_result"] is not None
    assert final_state["network_result"]["related_request_ids"] == ("net-3",)
    assert final_state["performance_result"] is not None
    # insufficient-evidence conservatively maps to "low" in DevLensAnalysisState
    assert final_state["performance_result"]["confidence"] == "low"
    assert final_state["supervisor_synthesis"] is not None
    # Prioritized recommendations sorted critical -> medium
    assert [r["priority"] for r in final_state["prioritized_recommendations"]] == [
        "critical",
        "medium",
    ]
    assert [r["rank"] for r in final_state["prioritized_recommendations"]] == [1, 2]
    # Deterministic evidence remains intact
    assert final_state["deterministic_findings"] == initial_state["deterministic_findings"]
    # Enum constants sanity check
    assert set(VALID_SPECIALIST_OUTPUT_STATUSES) == {"completed", "skipped", "failed"}
    assert set(VALID_RECOMMENDATION_DOMAINS) == {
        "javascript",
        "network",
        "performance",
        "cross-domain",
    }


def test_supervisor_and_structured_hypotheses_populate_stage_872_evidence_fields() -> None:
    """Verify Stage 8.7.2 hypothesis domains, confidence_label, and evidence attribution fields."""
    from app.ai.contracts import StructuredRootCauseHypothesis

    sup_output = SupervisorSynthesisOutput(
        overall_diagnosis_summary="Cross-domain synthesis completed.",
        cross_domain_hypotheses=[
            CrossDomainHypothesis(
                title="Upstream HTTP 500 leads to client TypeError",
                hypothesis="Client handler may read null body when HTTP 500 omits JSON.",
                involved_domains=["network", "javascript"],
                supporting_evidence_refs=[_net_ref(), _js_ref()],
                confidence="medium",
            )
        ],
        prioritized_recommendations=[],
        related_specialist_findings=[
            SpecialistFindingRef(
                domain="network",
                status="completed",
                title="HTTP 500 observed",
                evidence_ref_ids=["net-3"],
            ),
            SpecialistFindingRef(
                domain="javascript",
                status="completed",
                title="TypeError observed",
                evidence_ref_ids=["issue-js-1"],
            ),
        ],
        confidence="medium",
        unresolved_issues=[
            "Network Analyst suspected server fault while JS Analyst noted missing null guard."
        ],
        unresolved_questions_and_limitations=[
            "Server exception trace was unavailable to client telemetry."
        ],
    )

    update = supervisor_output_to_state_update(sup_output)
    sup_state = update["supervisor_synthesis"]
    hyps = sup_state["root_cause_hypotheses"]
    assert len(hyps) == 1
    hyp = hyps[0]
    assert hyp.domains == ["network", "javascript"]
    assert hyp.confidence == "medium"
    assert hyp.confidence_label == "medium"
    assert hyp.limitations == [
        "Server exception trace was unavailable to client telemetry."
    ]
    assert [item.source for item in hyp.supporting_evidence_items] == [
        "network-analyst",
        "deterministic-engine",
    ]
    assert hyp.supporting_evidence_items[0].associated_issue_id == "net-3"
    assert hyp.supporting_evidence_items[1].associated_issue_id == "issue-js-1"
    assert len(sup_state["resolved_conflicts"]) == 2

    structured = StructuredRootCauseHypothesis(
        title="Insufficient evidence for script blocking cause",
        hypothesis="Script bundle may delay hydration if network waterfalls stall.",
        confirmed_facts=[],
        supporting_evidence_refs=[
            EvidenceReference(
                ref_id="cwv:lcp",
                source_type="performance-metric",
                domain="performance",
                observation_summary="LCP measured at 4200ms",
            )
        ],
        confidence="insufficient-evidence",
        uncertainty_notes=["INP interaction sample was not captured in session."],
    )
    bridged = structured.to_root_cause_hypothesis(
        severity="medium",
        limitations=["Long task attribution was unavailable."],
    )
    assert bridged.confidence == "low"
    assert bridged.confidence_label == "insufficient-evidence"
    assert bridged.domains == ["performance"]
    assert bridged.uncertainty_notes == [
        "INP interaction sample was not captured in session."
    ]
    assert bridged.limitations == ["Long task attribution was unavailable."]
    assert bridged.supporting_evidence_items[0].source == "performance-analyst"
    assert bridged.supporting_evidence_items[0].associated_issue_id == "cwv:lcp"


def test_stage_873_counter_evidence_and_verification_contract_validation() -> None:
    """Verify counter_evidence_notes and verification fields reject blank values and accept empty defaults."""
    from app.ai.contracts import StructuredRootCauseHypothesis

    with pytest.raises(ValidationError):
        AIRecommendation(
            priority="high",
            title="Inspect endpoint",
            description="Check upstream logs.",
            related_domain="network",
            supporting_evidence_refs=[_net_ref()],
            suggested_debugging_action="Replay POST /orders.",
            how_to_verify="   ",
        )

    with pytest.raises(ValidationError):
        StructuredRootCauseHypothesis(
            title="Possible null response handling bug",
            hypothesis="checkout.js may dereference null after 500.",
            confirmed_facts=["TypeError logged at checkout.js:42"],
            supporting_evidence_refs=[_js_ref()],
            confidence="medium",
            counter_evidence_notes=["   "],
        )

    valid_hyp = StructuredRootCauseHypothesis(
        title="Possible null response handling bug",
        hypothesis="checkout.js may dereference null after 500.",
        confirmed_facts=["TypeError logged at checkout.js:42"],
        supporting_evidence_refs=[_js_ref()],
        confidence="medium",
        counter_evidence_notes=["Sibling checkout helper handled empty body cleanly."],
    )
    bridged = valid_hyp.to_root_cause_hypothesis(default_source="javascript-analyst")
    assert bridged.counter_evidence_notes == [
        "Sibling checkout helper handled empty body cleanly."
    ]
    assert bridged.supporting_evidence_items[0].source == "deterministic-engine"

    # Backward compatibility: counter_evidence_notes omitted defaults to []
    minimal_sup = SupervisorSynthesisOutput(
        overall_diagnosis_summary="Insufficient data for definitive synthesis.",
        confidence="insufficient-evidence",
        unresolved_questions_and_limitations=["Missing stack trace."],
    )
    assert minimal_sup.counter_evidence_notes == []


def test_extract_specialist_statuses_summary_preserves_available_roles() -> None:
    """Verify Stage 8.7.4 specialist_statuses helper propagates real roles and returns None when empty."""
    from app.ai.service import _extract_specialist_statuses_summary

    assert _extract_specialist_statuses_summary({}) is None
    assert _extract_specialist_statuses_summary({"specialist_statuses": {}}) is None

    summary = _extract_specialist_statuses_summary(
        {
            "specialist_statuses": {
                "javascript": "completed",
                "network": "failed",
                "performance": "skipped",
                "supervisor": "completed",
            }
        }
    )
    assert summary is not None
    assert summary.javascript == "completed"
    assert summary.network == "failed"
    assert summary.performance == "skipped"
    assert summary.supervisor == "completed"


def test_gemini_json_schema_preserves_required_title_fields() -> None:
    """Inlined Gemini response schemas must keep model 'title' properties wherever 'title' is required."""
    from app.ai.contracts import (
        build_structured_explanation_json_schema,
        build_supervisor_synthesis_json_schema,
    )

    def _collect_missing_required(node: object, path: str = "root") -> list[tuple[str, list[str]]]:
        problems: list[tuple[str, list[str]]] = []
        if isinstance(node, dict):
            props = node.get("properties")
            req = node.get("required")
            if isinstance(req, list) and isinstance(props, dict):
                missing = [field for field in req if field not in props]
                if missing:
                    problems.append((path, missing))
            for key, value in node.items():
                problems.extend(_collect_missing_required(value, f"{path}.{key}"))
        elif isinstance(node, list):
            for idx, item in enumerate(node):
                problems.extend(_collect_missing_required(item, f"{path}[{idx}]"))
        return problems

    for schema_name, schema in (
        ("structured_explanation", build_structured_explanation_json_schema()),
        ("supervisor_synthesis", build_supervisor_synthesis_json_schema()),
    ):
        assert "$defs" not in schema
        assert _collect_missing_required(schema, schema_name) == []

    exp_props = build_structured_explanation_json_schema()["properties"]
    assert "title" in exp_props["root_cause_hypotheses"]["items"]["properties"]
    assert "title" in exp_props["recommended_actions"]["items"]["properties"]

    sup_props = build_supervisor_synthesis_json_schema()["properties"]
    assert "title" in sup_props["cross_domain_hypotheses"]["items"]["properties"]
    assert "title" in sup_props["prioritized_recommendations"]["items"]["properties"]
    assert "title" in sup_props["related_specialist_findings"]["items"]["properties"]


def test_deterministic_summary_source_type_accepts_perf_summary_refs_when_present() -> None:
    """resource-summary and long-task-summary must be accepted when source_type is deterministic-summary."""
    request = _build_full_unified_request()
    initial_state = create_initial_analysis_state(request)
    explanation = StructuredDebuggingExplanation(
        issue_explanation="Slow hero asset and repeated long tasks observed.",
        beginner_explanation="A slow resource and script work delayed page readiness.",
        technical_explanation="LCP 4160ms coincides with 2720ms resource load and 120ms long task.",
        supporting_evidence=[
            EvidenceReference(
                ref_id="resource-summary",
                source_type="deterministic-summary",
                domain="performance",
                observation_summary="Observed resource summary timing.",
            ),
            EvidenceReference(
                ref_id="long-task-summary",
                source_type="deterministic-summary",
                domain="performance",
                observation_summary="Long task max duration 120ms.",
            ),
        ],
        recommended_actions=[
            AIRecommendation(
                priority="high",
                title="Defer non-critical asset",
                description="Optimize hero image and bundle loading.",
                related_domain="performance",
                supporting_evidence_refs=[
                    EvidenceReference(
                        ref_id="resource-summary",
                        source_type="deterministic-summary",
                        domain="performance",
                    )
                ],
                suggested_debugging_action="Inspect slow image delivery.",
            )
        ],
        confidence="medium",
    )
    validate_structured_explanation_against_context(explanation, initial_state["sanitized_context"])
