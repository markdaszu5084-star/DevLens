"""Unified local-first diagnostic payload validation and controlled AI opt-in coordination."""

from __future__ import annotations

import logging

from pydantic import ValidationError

from app.schemas.analysis import (
    AIEnrichmentResult,
    SeverityCounts,
    UnifiedAnalysisAIStatus,
    UnifiedAnalysisRequest,
    UnifiedAnalysisResponse,
    UnifiedAnalysisSummary,
)
from app.schemas.issues import Issue
from app.services.events import (
    collect_unavailable_cwv_metrics,
    generate_request_id,
    is_failed_network_request,
    now_epoch_ms,
)
from app.services.sanitization import sanitize_url

logger = logging.getLogger("devlens.analysis")

_SEVERITY_ORDER = {"critical": 0, "high": 1, "medium": 2, "low": 3}


def _sort_issues_deterministically(issues: list[Issue]) -> list[Issue]:
    return sorted(
        issues,
        key=lambda item: (
            _SEVERITY_ORDER.get(item.severity, 99),
            -(item.last_seen if item.last_seen is not None else item.timestamp),
            item.id,
        ),
    )


def _count_issue_severities(issues: list[Issue]) -> SeverityCounts:
    counts = {"critical": 0, "high": 0, "medium": 0, "low": 0}
    for issue in issues:
        if issue.severity in counts:
            counts[issue.severity] += 1
    return SeverityCounts(**counts)


def _build_deterministic_baseline(
    payload: UnifiedAnalysisRequest,
) -> UnifiedAnalysisResponse:
    """Execute deterministic validation, sorting, and rule preservation only."""
    sorted_issues = _sort_issues_deterministically(payload.issues)
    failed_network_count = sum(
        1 for req in payload.network_requests if is_failed_network_request(req)
    )

    warnings: list[str] = []
    if not payload.include_ai:
        warnings.append(
            "AI enrichment is disabled (includeAi=false); local deterministic issues and findings are returned verbatim."
        )

    deterministic_findings = []
    overall_performance = None
    if payload.performance is not None:
        deterministic_findings = list(payload.performance.deterministic_findings)
        overall_performance = payload.performance.measurements.overall_assessment
        unavailable = collect_unavailable_cwv_metrics(payload.performance)
        if unavailable:
            joined = ", ".join(m.upper() for m in unavailable)
            warnings.append(
                f"Unavailable Core Web Vitals metrics preserved as null: {joined}."
            )

    return UnifiedAnalysisResponse(
        request_id=generate_request_id("anl"),
        generated_at=now_epoch_ms(),
        ai_enrichment_status="not-configured",
        ai_enrichment=AIEnrichmentResult(
            deterministic_status="completed",
            status="disabled",
            reason_code="disabled",
            opted_in=False,
            provider_configured=False,
            sanitized_context_applied=False,
            retryable=False,
            message=(
                "AI enrichment is disabled (includeAi=false); returning local deterministic analysis only."
            ),
        ),
        page_url=sanitize_url(payload.page_url) or payload.page_url,
        explanation_mode=payload.explanation_mode,
        summary=UnifiedAnalysisSummary(
            issue_count=len(sorted_issues),
            javascript_error_count=len(payload.javascript_errors),
            network_request_count=len(payload.network_requests),
            failed_network_count=failed_network_count,
            performance_finding_count=len(deterministic_findings),
            issue_severity_counts=_count_issue_severities(sorted_issues),
            overall_performance_assessment=overall_performance,
        ),
        validated_issues=sorted_issues,
        deterministic_findings=deterministic_findings,
        warnings=warnings,
    )


def _run_controlled_ai_opt_in(
    payload: UnifiedAnalysisRequest,
    baseline: UnifiedAnalysisResponse,
) -> tuple[UnifiedAnalysisAIStatus, AIEnrichmentResult, list[str]]:
    """Delegate opt-in enrichment to the Stage 8.4.4 AI service layer."""
    from app.ai.service import run_langgraph_enrichment

    return run_langgraph_enrichment(payload, baseline)


def process_unified_analysis(
    payload: UnifiedAnalysisRequest,
) -> UnifiedAnalysisResponse:
    """Validate and coordinate deterministic telemetry with bounded AI fallback handling."""
    from app.ai.service import DevLensAIError, ProviderErrorCategory

    baseline = _build_deterministic_baseline(payload)

    # AI execution is strictly opt-in: never invoke LangGraph or Gemini when include_ai is False.
    if not payload.include_ai:
        return baseline

    try:
        ai_status, ai_result, ai_warnings = _run_controlled_ai_opt_in(payload, baseline)
        combined_warnings = (list(baseline.warnings) + ai_warnings)[:15]
        return baseline.model_copy(
            update={
                "ai_enrichment_status": ai_status,
                "ai_enrichment": ai_result,
                "warnings": combined_warnings,
            }
        )
    except DevLensAIError as exc:
        logger.warning(
            "Controlled AI opt-in fallback (%s, category=%s, reason=%s); preserving deterministic results.",
            type(exc).__name__,
            exc.error_category.value,
            exc.reason_code,
        )
        is_configured = exc.error_category not in (
            ProviderErrorCategory.PROVIDER_DISABLED,
            ProviderErrorCategory.PROVIDER_NOT_CONFIGURED,
        )
        combined_warnings = (list(baseline.warnings) + [exc.public_message])[:15]
        return baseline.model_copy(
            update={
                "ai_enrichment_status": exc.status,
                "ai_enrichment": AIEnrichmentResult(
                    deterministic_status="completed",
                    status=exc.status,
                    reason_code=exc.reason_code,
                    opted_in=True,
                    provider_configured=is_configured,
                    sanitized_context_applied=False,
                    retryable=exc.retryable,
                    message=exc.public_message,
                    warnings=[exc.public_message],
                ),
                "warnings": combined_warnings,
            }
        )
    except ValidationError as exc:
        logger.warning(
            "AI validation error (%s); preserving deterministic results.",
            type(exc).__name__,
        )
        val_warning = (
            "AI payload validation failed cleanly; local deterministic results remain intact."
        )
        combined_warnings = (list(baseline.warnings) + [val_warning])[:15]
        return baseline.model_copy(
            update={
                "ai_enrichment_status": "failed",
                "ai_enrichment": AIEnrichmentResult(
                    deterministic_status="completed",
                    status="failed",
                    reason_code="validation-error",
                    opted_in=True,
                    provider_configured=False,
                    sanitized_context_applied=False,
                    retryable=False,
                    message=val_warning,
                    warnings=[val_warning],
                ),
                "warnings": combined_warnings,
            }
        )
    except Exception as exc:
        logger.warning(
            "Controlled AI opt-in pipeline failed cleanly (%s); preserving deterministic results.",
            type(exc).__name__,
        )
        fail_warning = (
            "AI enrichment could not complete; local deterministic results remain intact."
        )
        combined_warnings = (list(baseline.warnings) + [fail_warning])[:15]
        return baseline.model_copy(
            update={
                "ai_enrichment_status": "failed",
                "ai_enrichment": AIEnrichmentResult(
                    deterministic_status="completed",
                    status="failed",
                    reason_code="graph-execution-failed",
                    opted_in=True,
                    provider_configured=False,
                    sanitized_context_applied=False,
                    retryable=True,
                    message=fail_warning,
                    warnings=[fail_warning],
                ),
                "warnings": combined_warnings,
            }
        )
