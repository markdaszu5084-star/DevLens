"""DevLensAnalysisState LangGraph workflow with Stage 8.6.1 JavaScript Error Analyst.

Builds the typed ``StateGraph(DevLensAnalysisState)`` pipeline preserving all
deterministic findings untouched. AI enrichment executes strictly under
explicit opt-in (``include_ai=True``) on sanitized, bounded context.
"""

from __future__ import annotations

from collections.abc import Mapping
from functools import partial
from typing import TYPE_CHECKING, Any

from langgraph.graph import END, START, StateGraph

from app.ai.adapter import adapt_unified_analysis_to_state
from app.ai.state import (
    DevLensAnalysisState,
    is_valid_ai_enrichment_status,
    is_valid_specialist_status,
)
from app.schemas.analysis import UnifiedAnalysisRequest
from app.services.events import now_epoch_ms

if TYPE_CHECKING:
    from app.ai.provider import DiagnosticAIProvider

_REQUIRED_STATE_KEYS: tuple[str, ...] = (
    "input_context",
    "deterministic_findings",
    "sanitized_context",
    "specialist_statuses",
    "ai_enrichment_status",
    "execution_metadata",
)


def validate_devlens_graph_state(state: Mapping[str, Any]) -> None:
    """Validate that an incoming mapping satisfies DevLensAnalysisState invariants."""
    if not isinstance(state, Mapping):
        raise TypeError("state must be a mapping matching DevLensAnalysisState.")

    for key in _REQUIRED_STATE_KEYS:
        if key not in state or state[key] is None:
            raise ValueError(
                f"Input state is missing required DevLensAnalysisState key: {key!r}."
            )

    input_ctx = state["input_context"]
    if not isinstance(input_ctx, Mapping):
        raise ValueError("input_context must be a mapping.")
    if not isinstance(input_ctx.get("request"), UnifiedAnalysisRequest):
        raise TypeError(
            "input_context['request'] must be a validated UnifiedAnalysisRequest instance."
        )

    sanitized_ctx = state["sanitized_context"]
    if not isinstance(sanitized_ctx, Mapping) or "summary" not in sanitized_ctx:
        raise ValueError("sanitized_context must include a validated 'summary'.")

    det_findings = state["deterministic_findings"]
    if not isinstance(det_findings, Mapping) or "summary" not in det_findings:
        raise ValueError("deterministic_findings must include a validated 'summary'.")

    statuses = state["specialist_statuses"]
    if not isinstance(statuses, Mapping):
        raise ValueError("specialist_statuses must be a mapping.")
    for role in ("javascript", "network", "performance", "supervisor"):
        status_val = statuses.get(role)
        if not is_valid_specialist_status(status_val):
            raise ValueError(
                f"Unsupported specialist status for {role!r}: {status_val!r}."
            )

    enrichment_status = state["ai_enrichment_status"]
    if not is_valid_ai_enrichment_status(enrichment_status):
        raise ValueError(
            f"Unsupported ai_enrichment_status: {enrichment_status!r}."
        )


def finalize_baseline_node(state: DevLensAnalysisState) -> dict[str, Any]:
    """Validate state and record deterministic execution metadata without altering findings."""
    validate_devlens_graph_state(state)

    existing_meta = state["execution_metadata"]
    started_at_ms = existing_meta.get("started_at_ms")
    completed_at_ms = now_epoch_ms()
    if started_at_ms is not None:
        completed_at_ms = max(started_at_ms, completed_at_ms)
        duration_ms: int | None = completed_at_ms - started_at_ms
    else:
        duration_ms = None

    return {
        "ai_enrichment_status": state["ai_enrichment_status"],
        "execution_metadata": {
            "started_at_ms": started_at_ms,
            "completed_at_ms": completed_at_ms,
            "processing_duration_ms": duration_ms,
            "model_provider": existing_meta.get("model_provider"),
            "model_name": existing_meta.get("model_name"),
            "specialist_timings": dict(existing_meta.get("specialist_timings", {})),
        },
    }


def _route_after_baseline(state: DevLensAnalysisState) -> str:
    """Route pre-populated specialist results to Supervisor or single-domain requests to specialists."""
    request = state["input_context"]["request"]
    if not request.include_ai:
        return "end"

    if (
        any(
            state.get(key) is not None
            for key in ("javascript_result", "network_result", "performance_result")
        )
        and state["specialist_statuses"].get("supervisor") == "pending"
    ):
        return "supervisor"

    sanitized = state["sanitized_context"]
    has_js = bool(sanitized.get("javascript_items"))
    has_network = bool(sanitized.get("network_items"))
    has_perf = sanitized.get("performance_context") is not None
    if has_js and not has_network and not has_perf:
        return "javascript_analyst"
    if has_network and not has_js and not has_perf:
        return "network_analyst"
    if has_perf and not has_js and not has_network:
        return "performance_analyst"
    return "end"


def _run_javascript_analyst_node(
    state: DevLensAnalysisState,
    *,
    provider: DiagnosticAIProvider | None = None,
) -> dict[str, Any]:
    from app.ai.javascript_analyst import javascript_analyst_node

    return javascript_analyst_node(state, provider=provider)


def _run_network_analyst_node(
    state: DevLensAnalysisState,
    *,
    provider: DiagnosticAIProvider | None = None,
) -> dict[str, Any]:
    from app.ai.network_analyst import network_analyst_node

    return network_analyst_node(state, provider=provider)


def _run_performance_analyst_node(
    state: DevLensAnalysisState,
    *,
    provider: DiagnosticAIProvider | None = None,
) -> dict[str, Any]:
    from app.ai.performance_analyst import performance_analyst_node

    return performance_analyst_node(state, provider=provider)


def _run_supervisor_node(
    state: DevLensAnalysisState,
    *,
    provider: DiagnosticAIProvider | None = None,
) -> dict[str, Any]:
    from app.ai.supervisor import supervisor_node

    return supervisor_node(state, provider=provider)


def _route_multi_agent_after_baseline(state: DevLensAnalysisState) -> list[str] | str:
    """Route opted-in telemetry to all applicable pending specialists in parallel, then Supervisor."""
    request = state["input_context"]["request"]
    if not request.include_ai:
        return "end"

    statuses = state["specialist_statuses"]
    if (
        statuses.get("supervisor") in ("completed", "failed")
        and state.get("supervisor_synthesis") is not None
    ):
        return "end"

    sanitized = state["sanitized_context"]
    has_js = bool(sanitized.get("javascript_items"))
    has_network = bool(sanitized.get("network_items"))
    has_perf = sanitized.get("performance_context") is not None

    targets: list[str] = []
    if has_js and state.get("javascript_result") is None and statuses.get("javascript") == "pending":
        targets.append("javascript_analyst")
    if has_network and state.get("network_result") is None and statuses.get("network") == "pending":
        targets.append("network_analyst")
    if has_perf and state.get("performance_result") is None and statuses.get("performance") == "pending":
        targets.append("performance_analyst")

    if targets:
        return targets

    has_any_telemetry = has_js or has_network or has_perf
    has_any_specialist = any(
        state.get(key) is not None
        for key in ("javascript_result", "network_result", "performance_result")
    )
    if has_any_telemetry or has_any_specialist:
        return "supervisor"
    return "end"


def build_devlens_graph():
    """Construct and compile the DevLensAnalysisState LangGraph workflow."""
    builder = StateGraph(DevLensAnalysisState)
    builder.add_node("finalize_baseline", finalize_baseline_node)
    builder.add_node("javascript_analyst", _run_javascript_analyst_node)
    builder.add_node("network_analyst", _run_network_analyst_node)
    builder.add_node("performance_analyst", _run_performance_analyst_node)
    builder.add_node("supervisor", _run_supervisor_node)
    builder.add_edge(START, "finalize_baseline")
    builder.add_conditional_edges(
        "finalize_baseline",
        _route_after_baseline,
        {
            "javascript_analyst": "javascript_analyst",
            "network_analyst": "network_analyst",
            "performance_analyst": "performance_analyst",
            "supervisor": "supervisor",
            "end": END,
        },
    )
    builder.add_edge("javascript_analyst", END)
    builder.add_edge("network_analyst", END)
    builder.add_edge("performance_analyst", END)
    builder.add_edge("supervisor", END)
    return builder.compile()


def _build_single_specialist_workflow(
    node_name: str,
    runner: Any,
    *,
    provider: DiagnosticAIProvider | None = None,
):
    """Compile a dedicated single-specialist LangGraph workflow."""
    builder = StateGraph(DevLensAnalysisState)
    builder.add_node("finalize_baseline", finalize_baseline_node)
    if provider is None:
        builder.add_node(node_name, runner)
    else:
        builder.add_node(node_name, partial(runner, provider=provider))
    builder.add_edge(START, "finalize_baseline")
    builder.add_edge("finalize_baseline", node_name)
    builder.add_edge(node_name, END)
    return builder.compile()


def _invoke_compiled_workflow(
    compiled: Any,
    payload: UnifiedAnalysisRequest | Mapping[str, Any],
) -> DevLensAnalysisState:
    if isinstance(payload, UnifiedAnalysisRequest):
        initial_state = adapt_unified_analysis_to_state(payload)
        return compiled.invoke(initial_state)

    if isinstance(payload, Mapping):
        validate_devlens_graph_state(payload)
        return compiled.invoke(payload)  # type: ignore[arg-type]

    raise TypeError(
        "payload must be a UnifiedAnalysisRequest or DevLensAnalysisState mapping."
    )


def build_javascript_analyst_workflow(
    *,
    provider: DiagnosticAIProvider | None = None,
):
    """Compile a dedicated Stage 8.6.1 LangGraph workflow running the JS Error Analyst."""
    return _build_single_specialist_workflow(
        "javascript_analyst",
        _run_javascript_analyst_node,
        provider=provider,
    )


def build_network_analyst_workflow(
    *,
    provider: DiagnosticAIProvider | None = None,
):
    """Compile a dedicated Stage 8.6.2 LangGraph workflow running the Network Diagnosis Analyst."""
    return _build_single_specialist_workflow(
        "network_analyst",
        _run_network_analyst_node,
        provider=provider,
    )


def build_performance_analyst_workflow(
    *,
    provider: DiagnosticAIProvider | None = None,
):
    """Compile a dedicated Stage 8.6.3 LangGraph workflow running the Performance Analyst."""
    return _build_single_specialist_workflow(
        "performance_analyst",
        _run_performance_analyst_node,
        provider=provider,
    )


def build_supervisor_workflow(
    *,
    provider: DiagnosticAIProvider | None = None,
):
    """Compile a dedicated Stage 8.6.4 LangGraph workflow running the Supervisor Agent."""
    return _build_single_specialist_workflow(
        "supervisor",
        _run_supervisor_node,
        provider=provider,
    )


def build_multi_agent_workflow(
    *,
    provider: DiagnosticAIProvider | None = None,
):
    """Compile the unified Stage 8.6.5 multi-agent LangGraph workflow.

    Flow:
        START -> finalize_baseline
        finalize_baseline -> parallel conditional fan-out across applicable pending specialists
            (javascript_analyst, network_analyst, performance_analyst) OR supervisor OR END
        [active specialists] -> join into supervisor -> END
    """
    builder = StateGraph(DevLensAnalysisState)
    builder.add_node("finalize_baseline", finalize_baseline_node)
    for node_name, runner in (
        ("javascript_analyst", _run_javascript_analyst_node),
        ("network_analyst", _run_network_analyst_node),
        ("performance_analyst", _run_performance_analyst_node),
        ("supervisor", _run_supervisor_node),
    ):
        if provider is None:
            builder.add_node(node_name, runner)
        else:
            builder.add_node(node_name, partial(runner, provider=provider))

    builder.add_edge(START, "finalize_baseline")
    builder.add_conditional_edges(
        "finalize_baseline",
        _route_multi_agent_after_baseline,
        {
            "javascript_analyst": "javascript_analyst",
            "network_analyst": "network_analyst",
            "performance_analyst": "performance_analyst",
            "supervisor": "supervisor",
            "end": END,
        },
    )
    builder.add_edge("javascript_analyst", "supervisor")
    builder.add_edge("network_analyst", "supervisor")
    builder.add_edge("performance_analyst", "supervisor")
    builder.add_edge("supervisor", END)
    return builder.compile()


devlens_graph = build_devlens_graph()
multi_agent_graph = build_multi_agent_workflow()


def invoke_devlens_workflow(
    payload: UnifiedAnalysisRequest | Mapping[str, Any],
) -> DevLensAnalysisState:
    """Execute the compiled DevLens LangGraph workflow from a request or initialized state."""
    return _invoke_compiled_workflow(devlens_graph, payload)


def invoke_javascript_analyst_workflow(
    payload: UnifiedAnalysisRequest | Mapping[str, Any],
    *,
    provider: DiagnosticAIProvider | None = None,
) -> DevLensAnalysisState:
    """Execute the Stage 8.6.1 JavaScript Error Analyst LangGraph workflow."""
    compiled = build_javascript_analyst_workflow(provider=provider)
    return _invoke_compiled_workflow(compiled, payload)


def invoke_network_analyst_workflow(
    payload: UnifiedAnalysisRequest | Mapping[str, Any],
    *,
    provider: DiagnosticAIProvider | None = None,
) -> DevLensAnalysisState:
    """Execute the Stage 8.6.2 Network Diagnosis Analyst LangGraph workflow."""
    compiled = build_network_analyst_workflow(provider=provider)
    return _invoke_compiled_workflow(compiled, payload)


def invoke_performance_analyst_workflow(
    payload: UnifiedAnalysisRequest | Mapping[str, Any],
    *,
    provider: DiagnosticAIProvider | None = None,
) -> DevLensAnalysisState:
    """Execute the Stage 8.6.3 Performance Analysis Analyst LangGraph workflow."""
    compiled = build_performance_analyst_workflow(provider=provider)
    return _invoke_compiled_workflow(compiled, payload)


def invoke_supervisor_workflow(
    payload: UnifiedAnalysisRequest | Mapping[str, Any],
    *,
    provider: DiagnosticAIProvider | None = None,
) -> DevLensAnalysisState:
    """Execute the Stage 8.6.4 Supervisor Agent LangGraph workflow."""
    compiled = build_supervisor_workflow(provider=provider)
    return _invoke_compiled_workflow(compiled, payload)


def invoke_multi_agent_workflow(
    payload: UnifiedAnalysisRequest | Mapping[str, Any],
    *,
    provider: DiagnosticAIProvider | None = None,
) -> DevLensAnalysisState:
    """Execute the unified Stage 8.6.5 conditional/parallel multi-agent LangGraph workflow."""
    compiled = (
        multi_agent_graph
        if provider is None
        else build_multi_agent_workflow(provider=provider)
    )
    return _invoke_compiled_workflow(compiled, payload)


__all__ = [
    "build_devlens_graph",
    "build_javascript_analyst_workflow",
    "build_multi_agent_workflow",
    "build_network_analyst_workflow",
    "build_performance_analyst_workflow",
    "build_supervisor_workflow",
    "devlens_graph",
    "finalize_baseline_node",
    "invoke_devlens_workflow",
    "invoke_javascript_analyst_workflow",
    "invoke_multi_agent_workflow",
    "invoke_network_analyst_workflow",
    "invoke_performance_analyst_workflow",
    "invoke_supervisor_workflow",
    "multi_agent_graph",
    "validate_devlens_graph_state",
]
