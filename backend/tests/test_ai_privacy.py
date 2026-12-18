"""Unit tests for Stage 8.4.2 backend privacy redaction and bounded AI context."""

from __future__ import annotations

import copy
import json

import pytest

from app.ai import (
    AIContextLimits,
    adapt_unified_analysis_to_state,
    build_sanitized_ai_context,
    extract_deterministic_findings,
    measure_serialized_context_bytes,
    sanitize_stack_trace_for_ai,
    sanitize_text_for_ai,
    sanitize_url_for_ai,
)
from app.ai.privacy import _json_default
from app.schemas import (
    CoreWebVitalsBundle,
    CorrelatedIssuesSummary,
    DebuggingRecommendation,
    Issue,
    JavaScriptErrorRecord,
    JavaScriptIssueMetadata,
    LongTaskSummary,
    NetworkIssueMetadata,
    NetworkRequest,
    PerformanceAnalysisRequest,
    PerformanceApiSupportFlags,
    PerformanceFinding,
    PerformanceMeasurements,
    PerformanceMetricObservation,
    PerformanceNavigationTimingSample,
    PerformancePageContext,
    PerformanceResourceRecord,
    PerformanceResourceSummary,
    ResourceCategorySummary,
    UnifiedAnalysisRequest,
)


def _make_sensitive_unified_request(
    *,
    extra_js_count: int = 0,
    extra_net_count: int = 0,
    extra_resources_count: int = 0,
    extra_evidence_count: int = 0,
    extra_findings_count: int = 0,
    long_stack_lines: int = 0,
) -> UnifiedAnalysisRequest:
    long_stack = (
        "TypeError: Cannot read properties of null\n"
        "    at submitOrder (file:///C:/Users/AliceSecret/DevLens/src/checkout.ts:42:11)\n"
        "    at onClick (https://app.example.com/assets/checkout-bundle.js:10:5)"
    )
    if long_stack_lines > 0:
        extra_frames = "\n".join(
            f"    at frame{i} (https://app.example.com/assets/chunk-{i}.js:{i}:1)"
            for i in range(long_stack_lines)
        )
        long_stack = f"{long_stack}\n{extra_frames}"

    js_issue = Issue(
        id="issue-js-nested",
        fingerprint="js:TypeError:checkout.ts:alice@secret-corp.example",
        source="javascript",
        category="runtime-error",
        title='TypeError for "password": "multi word secret" at /home/alice_home/app.js',
        message=(
            "Auth failed for alice@secret-corp.example with Bearer tok_live_bearer_999, "
            "Basic dXNlcjpzZWNyZXQ=, AIzaSySecretGoogleKey1234567890, "
            "cookie=sess_abc_private_987, and JWT "
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhYmMxMjMifQ.sigSecretXYZ"
        ),
        severity="high",
        timestamp=1700000001000,
        first_seen=1700000001000,
        last_seen=1700000005000,
        status="open",
        occurrence_count=3,
        recommendation="Reset x-api-key=secretHeaderVal for /Users/BobUser/project/env.ts",
        debugging_recommendation=DebuggingRecommendation(
            fingerprint="js:TypeError:checkout.ts:42",
            issue_id="issue-js-nested",
            source="javascript",
            category="runtime-error",
            severity="high",
            problem_description="Failed in checkout.",
            possible_causes=["Null object."],
            potential_impact="Checkout fails.",
            debugging_actions=["Guard access."],
            verification_steps=["Replay."],
            summary='Inspect token="inline quoted secret" in C:\\Users\\AliceSecret\\app.ts',
        ),
        metadata=JavaScriptIssueMetadata(
            kind="javascript",
            error_type="TypeError",
            error_source="uncaught-error",
            filename="https://app.example.com/users/550e8400-e29b-41d4-a716-446655440000/checkout.js",
            line_number=42,
            column_number=11,
            stack=long_stack,
            first_seen_at=1700000001000,
            last_seen_at=1700000005000,
        ),
    )

    net_issue = Issue(
        id="issue-net-nested",
        fingerprint="net:POST:/orders:500",
        source="network",
        category="server-error",
        title="POST /orders failed",
        message="HTTP 500 returned for POST /orders",
        severity="high",
        timestamp=1700000002000,
        first_seen=1700000002000,
        last_seen=1700000002000,
        status="open",
        occurrence_count=1,
        metadata=NetworkIssueMetadata(
            kind="network",
            request_id="net-nested-1",
            url="https://api.example.com/reset-password/superSecretResetToken1234567/alice@secret-corp.example",
            method="POST",
            status_code=500,
            status_text="Server Error session_id=privSession44",
            resource_type="fetch",
            duration=190,
            error_reason="set-cookie=privCookie77",
        ),
    )

    issues: list[Issue] = [js_issue, net_issue]
    js_records: list[JavaScriptErrorRecord] = []
    for i in range(extra_js_count):
        js_records.append(
            JavaScriptErrorRecord(
                id=f"err-extra-{i}",
                fingerprint=f"js:Error:extra-{i}",
                message=f"Extra JS error {i} for user{i}@example.com",
                error_type="Error",
                source="uncaught-error",
                filename="https://app.example.com/assets/extra.js",
                line_number=10 + i,
                column_number=1,
                timestamp=1700000001000 + i,
                last_seen_at=1700000001000 + i,
                occurrence_count=1,
                severity="Low",
                status="Pending",
            )
        )

    net_requests: list[NetworkRequest] = []
    for i in range(extra_net_count):
        net_requests.append(
            NetworkRequest(
                id=f"net-extra-{i}",
                url=f"https://api.example.com/v1/items/{i}",
                method="GET",
                status_code=502,
                status_text="Bad Gateway",
                resource_type="fetch",
                duration=95 + i,
                timestamp=1700000002000 + i,
                success=False,
                has_status_code=True,
                confirmed_failure=True,
            )
        )

    resources = [
        PerformanceResourceRecord(
            id=f"res-{i}",
            navigation_id="nav-1",
            url=f"https://cdn.example.com/verify/opaqueResourceToken123456789/{i}/bundle.js",
            category="script",
            raw_initiator_type="script",
            start_time_ms=50 + i,
            duration_ms=500 + i,
            transfer_size=120_000,
            has_detailed_timing=True,
            timestamp=1700000001500 + i,
        )
        for i in range(1 + extra_resources_count)
    ]

    navs = [
        PerformanceNavigationTimingSample(
            id=f"nav-{i}",
            session_id="sess-1",
            url="https://app.example.com/users/alice@secret-corp.example/dashboard",
            timestamp=1700000000000 + i,
            ttfb_ms=210,
            dom_interactive_ms=800,
            dom_content_loaded_ms=1100,
            load_event_ms=2200,
            fcp_ms=700,
        )
        for i in range(1 + min(extra_resources_count, 5))
    ]

    evidence = [
        f"Evidence item {i} for alice@secret-corp.example with sk_live_secret1234567890"
        for i in range(1 + extra_evidence_count)
    ]

    findings = [
        PerformanceFinding(
            id=f"cwv-finding-{i}",
            category="core-web-vitals",
            severity="medium",
            priority_group="improvement",
            metric_or_resource="https://cdn.example.com/invite/secretInviteTok123456/hero.png",
            observed_value="3.20 s",
            title=f"LCP slow for /home/alice_home/hero_{i}.png",
            simple_explanation="Observed slow LCP with cookie=perfCookieSecret.",
            why_it_matters="Delays render.",
            possible_causes=["Large asset."],
            suggested_next_steps=["Optimize asset."],
            verification_steps=["Re-run."],
            supporting_evidence=evidence if i == 0 else [f"Sample evidence {i}"],
            confidence="high",
        )
        for i in range(1 + extra_findings_count)
    ]

    perf = PerformanceAnalysisRequest(
        captured_at=1700000010000,
        page_context=PerformancePageContext(
            page_url="https://app.example.com/magic-link/magicTokenSecret12345/checkout",
            navigation_id="nav-0",
            time_range="session",
            explanation_mode="developer",
            supported_apis=PerformanceApiSupportFlags(
                lcp=True, inp=False, cls=True, longtask=True, resource=True, navigation=True, paint=True
            ),
        ),
        measurements=PerformanceMeasurements(
            overall_assessment="needs-attention",
            core_web_vitals=CoreWebVitalsBundle(
                lcp=PerformanceMetricObservation(
                    value=3200.0,
                    rating="needs-improvement",
                    supported=True,
                    is_finalized=True,
                    sample_count=1,
                    timestamp=1700000004000,
                ),
                inp=PerformanceMetricObservation(
                    value=None,
                    rating="unavailable",
                    supported=False,
                    is_finalized=False,
                    sample_count=0,
                    timestamp=None,
                ),
                cls=PerformanceMetricObservation(
                    value=0.05,
                    rating="good",
                    supported=True,
                    is_finalized=True,
                    sample_count=1,
                    timestamp=1700000005000,
                ),
            ),
            long_task_summary=LongTaskSummary(
                count=1,
                total_blocking_time_ms=60,
                max_duration_ms=110,
                is_repeated=False,
                rating="needs-improvement",
            ),
            navigations=navs,
            slowest_resources=resources,
            long_tasks=[],
            resource_summary=PerformanceResourceSummary(
                total_resources_observed=12,
                avg_resource_duration_ms=150,
                detailed_timing_resource_count=12,
                by_category=[
                    ResourceCategorySummary(
                        category="script",
                        label="JavaScript",
                        count=4,
                        percentage=33,
                        avg_duration_ms=200,
                        max_duration_ms=500,
                        total_transfer_bytes=200_000,
                    )
                ],
            ),
        ),
        deterministic_findings=findings,
        correlated_issues_summary=CorrelatedIssuesSummary(
            js_error_count=1,
            http_4xx_count=0,
            http_5xx_count=1,
            network_failure_count=0,
        ),
    )

    return UnifiedAnalysisRequest(
        captured_at=1700000015000,
        page_url="https://app.example.com/magic-link/magicTokenSecret12345/checkout",
        explanation_mode="developer",
        issues=issues,
        javascript_errors=js_records,
        network_requests=net_requests,
        performance=perf,
    )


def test_email_token_api_key_and_credential_redaction() -> None:
    """Redacts emails, bearer/basic auth, JWTs, prefixed API keys, quoted secrets, and cookies."""
    raw = (
        'Error for dev@company.org: Bearer secret_bearer_tok, Basic YWJjOjEyMw==, '
        'password="my multi word pass", x-api-key: hdrKey99, ghp_secretGitHubToken1234567890, '
        'session_token=sessPrivate88, eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJhIjoxfQ.sig123'
    )
    outcome = sanitize_text_for_ai(raw)

    assert outcome.was_redacted is True
    for leaked in (
        "dev@company.org",
        "secret_bearer_tok",
        "YWJjOjEyMw==",
        "my multi word pass",
        "hdrKey99",
        "ghp_secretGitHubToken1234567890",
        "sessPrivate88",
        "sig123",
    ):
        assert leaked not in outcome.text

    assert "[REDACTED_EMAIL]" in outcome.text
    assert "Bearer [REDACTED]" in outcome.text
    assert "Basic [REDACTED]" in outcome.text
    assert "[REDACTED_API_KEY]" in outcome.text
    assert "[REDACTED_JWT]" in outcome.text
    assert "email" in outcome.categories
    assert "jwt" in outcome.categories
    assert "api-key" in outcome.categories


def test_url_sanitisation_preserves_safe_routes_and_strips_sensitive_segments() -> None:
    """Strips URL credentials, query/hash, emails, UUIDs, and sensitive path segments while preserving safe routes."""
    unsafe = sanitize_url_for_ai(
        "https://alice_creds:secretPass99@api.example.com:8443/reset-password/resetTok999/alice@example.com?code=123#frag"
    )
    assert unsafe.was_redacted is True
    assert "alice_creds" not in unsafe.text
    assert "secretPass99" not in unsafe.text
    assert "resetTok999" not in unsafe.text
    assert "alice@example.com" not in unsafe.text
    assert "code=123" not in unsafe.text
    assert "#frag" not in unsafe.text
    assert unsafe.text.startswith("https://api.example.com:8443/reset-password/[REDACTED_TOKEN]/")

    safe = sanitize_url_for_ai("https://cdn.example.com/assets/checkout-bundle.js")
    assert safe.was_redacted is False
    assert safe.text == "https://cdn.example.com/assets/checkout-bundle.js"


def test_local_path_and_stack_trace_sanitisation_preserves_safe_frames() -> None:
    """Redacts Windows/Unix user paths and embedded query strings while keeping frame lines and line numbers."""
    raw_stack = (
        "TypeError: Failed for user alice@example.com\n"
        "    at submitOrder (file:///C:/Users/AliceLocal/DevLens/src/checkout.ts:42:11)\n"
        "    at verify (/home/bob_dev/repo/api/client.ts:18:5)\n"
        "    at render (https://app.example.com/assets/app.js?token=secretQuery123:99:7)\n"
        + "\n".join(f"    at extra{i} (https://app.example.com/chunk.js:{i}:1)" for i in range(40))
    )
    outcome = sanitize_stack_trace_for_ai(raw_stack, max_length=260)

    assert outcome.was_redacted is True
    assert outcome.was_truncated is True
    assert len(outcome.text) <= 260
    assert "AliceLocal" not in outcome.text
    assert "bob_dev" not in outcome.text
    assert "alice@example.com" not in outcome.text
    assert "secretQuery123" not in outcome.text
    assert "[REDACTED_USER_PATH]" in outcome.text
    assert ":42:11" in outcome.text
    assert ":99:7" in outcome.text
    assert "... [truncated]" in outcome.text


def test_nested_objects_leak_zero_secrets_and_preserve_original_immutability() -> None:
    """No sensitive value leaks via nested telemetry fields, and raw input + deterministic findings stay untouched."""
    request = _make_sensitive_unified_request()
    original_snapshot = copy.deepcopy(request.model_dump())

    state = adapt_unified_analysis_to_state(request)
    sanitized = state["sanitized_context"]
    serialized_ai = json.dumps(sanitized, default=_json_default)

    forbidden_secrets = (
        "AliceSecret",
        "alice_home",
        "BobUser",
        "alice@secret-corp.example",
        "multi word secret",
        "tok_live_bearer_999",
        "dXNlcjpzZWNyZXQ=",
        "AIzaSySecretGoogleKey1234567890",
        "sess_abc_private_987",
        "sigSecretXYZ",
        "secretHeaderVal",
        "inline quoted secret",
        "550e8400-e29b-41d4-a716-446655440000",
        "superSecretResetToken1234567",
        "privSession44",
        "privCookie77",
        "opaqueResourceToken123456789",
        "sk_live_secret1234567890",
        "secretInviteTok123456",
        "perfCookieSecret",
        "magicTokenSecret12345",
    )
    for secret in forbidden_secrets:
        assert secret not in serialized_ai, f"Secret leaked in sanitized AI context: {secret}"

    # Redaction metadata contains only safe category labels and integer counts, zero leaked secrets
    assert sanitized["redaction_applied"] is True
    assert sanitized["redacted_fields_count"] > 0
    assert len(sanitized["redaction_categories"]) >= 3
    metadata_blob = json.dumps(
        {
            "categories": sanitized["redaction_categories"],
            "truncation": sanitized["truncation_metadata"],
        }
    )
    for secret in forbidden_secrets:
        assert secret not in metadata_blob

    # Safe debugging signals remain preserved
    assert sanitized["javascript_items"][0]["error_type"] == "TypeError"
    assert ":42:11" in (sanitized["javascript_items"][0]["redacted_location"] or "")
    assert sanitized["network_items"][0]["method"] == "POST"
    assert sanitized["network_items"][0]["status_code"] == 500
    assert "api.example.com" in sanitized["network_items"][0]["redacted_url"]
    assert sanitized["performance_context"] is not None
    assert sanitized["performance_context"]["core_web_vitals"].lcp.value == 3200.0
    assert sanitized["performance_context"]["core_web_vitals"].inp.value is None

    # Original input and deterministic findings remain completely unmodified
    assert request.model_dump() == original_snapshot
    assert "tok_live_bearer_999" in state["input_context"]["request"].issues[0].message
    assert "tok_live_bearer_999" in state["deterministic_findings"]["validated_issues"][0].message


def test_configurable_limits_and_total_byte_budget_truncate_safely() -> None:
    """Text, stack, issue, evidence, resource, and total-byte caps truncate deterministically with metadata."""
    request = _make_sensitive_unified_request(
        extra_js_count=6,
        extra_net_count=6,
        extra_resources_count=8,
        extra_evidence_count=8,
        extra_findings_count=5,
        long_stack_lines=25,
    )
    deterministic = extract_deterministic_findings(request)

    strict_limits = AIContextLimits(
        max_text_length=90,
        max_issue_count=4,
        max_stack_trace_length=120,
        max_evidence_items=2,
        max_resource_records=2,
        max_total_context_bytes=6000,
    )
    bounded = build_sanitized_ai_context(
        request, deterministic, limits=strict_limits
    )

    tmeta = bounded["truncation_metadata"]
    assert tmeta["was_truncated"] is True
    assert tmeta["text_fields_truncated"] >= 1
    assert tmeta["stack_traces_truncated"] >= 1
    assert tmeta["issues_truncated"] >= 1
    assert tmeta["evidence_items_truncated"] >= 1
    assert tmeta["resource_records_truncated"] >= 1
    assert len(bounded["javascript_items"]) + len(bounded["network_items"]) <= 4
    assert bounded["performance_context"] is not None
    assert len(bounded["performance_context"]["redacted_slowest_resource_summaries"]) <= 2
    assert len(bounded["performance_context"]["redacted_findings"]) <= 2
    assert tmeta["serialized_size_bytes"] <= 6000
    assert measure_serialized_context_bytes(bounded) <= 6000

    # Even tighter total byte budget triggers progressive shedding cleanly
    tiny_budget = AIContextLimits(
        max_text_length=120,
        max_issue_count=10,
        max_stack_trace_length=300,
        max_evidence_items=5,
        max_resource_records=5,
        max_total_context_bytes=2200,
    )
    shed = build_sanitized_ai_context(request, deterministic, limits=tiny_budget)
    assert shed["truncation_metadata"]["truncated_for_total_size"] is True
    assert shed["truncation_metadata"]["serialized_size_bytes"] <= 2200
    assert shed["performance_context"] is not None
    assert shed["performance_context"]["redacted_slowest_resource_summaries"] == ()
    assert shed["performance_context"]["redacted_navigation_highlights"] == ()
    assert len(shed["javascript_items"]) + len(shed["network_items"]) < (
        len(bounded["javascript_items"]) + len(bounded["network_items"])
    ) or shed["truncation_metadata"]["resource_records_truncated"] >= 1
    # Deterministic summary and CWV numeric metrics still intact (never rewritten)
    assert shed["summary"] == deterministic["summary"]


def test_ai_context_limits_validation() -> None:
    """Rejects unsafe or invalid AIContextLimits values explicitly."""
    with pytest.raises(ValueError, match="max_text_length"):
        AIContextLimits(max_text_length=10)
    with pytest.raises(ValueError, match="max_issue_count"):
        AIContextLimits(max_issue_count=0)
    with pytest.raises(ValueError, match="max_stack_trace_length"):
        AIContextLimits(max_stack_trace_length=16)
    with pytest.raises(ValueError, match="max_evidence_items"):
        AIContextLimits(max_evidence_items=0)
    with pytest.raises(ValueError, match="max_resource_records"):
        AIContextLimits(max_resource_records=-1)
    with pytest.raises(ValueError, match="max_total_context_bytes"):
        AIContextLimits(max_total_context_bytes=100)
