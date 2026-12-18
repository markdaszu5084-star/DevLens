"""Stage 8.5.3 tests for structured Gemini response schemas, SDK usage, and grounding validation."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from types import SimpleNamespace
from typing import Any

import httpx2
import pytest
from google.genai import errors as genai_errors
from google.genai._gaos.types.interactions import TextResponseFormat
from pydantic import SecretStr, ValidationError

from app.ai import (
    AIProviderAuthenticationError,
    AIProviderConnectionError,
    AIProviderError,
    AIProviderRateLimitError,
    AIProviderStructuredOutputError,
    AIProviderTimeoutError,
    DebuggingExplanationRequest,
    GeminiDiagnosticProvider,
    StructuredDebuggingExplanation,
    StructuredDebuggingExplanationResult,
    StructuredRootCauseHypothesis,
    adapt_unified_analysis_to_state,
    build_structured_explanation_json_schema,
    validate_structured_explanation_against_context,
)
from app.core.config import GeminiConfig
from app.schemas.performance import RootCauseHypothesis
from app.services.analysis import process_unified_analysis
from tests.test_langgraph_state import _build_full_unified_request


def _make_ready_config(
    *,
    api_key: str = "AIzaDummyStage853TestKey00001234567",
    model: str = "gemini-4-hydrogen",
    timeout_seconds: float = 12.0,
) -> GeminiConfig:
    return GeminiConfig(
        enabled=True,
        api_key=SecretStr(api_key),
        model=model,
        timeout_seconds=timeout_seconds,
    )


def _valid_structured_payload_dict() -> dict[str, Any]:
    """Synthetic valid payload strictly referencing IDs from _build_full_unified_request()."""
    return {
        "issue_explanation": (
            "The page experienced a TypeError in checkout.js alongside a failing POST /orders "
            "request (HTTP 500) and a slow LCP metric (4.16 s)."
        ),
        "beginner_explanation": (
            "A script error happened on the page and the server returned an error when trying "
            "to load order data, which may also relate to the main content taking longer to appear."
        ),
        "technical_explanation": (
            "Observed facts include TypeError in checkout.js (issue-js-1), HTTP 500 from "
            "POST https://api.example.com/orders (net-3), and LCP of 4160 ms (cwv:lcp). "
            "INP has zero samples and remains unavailable."
        ),
        "root_cause_hypotheses": [
            {
                "classification": "hypothesis",
                "title": "Failed order API response or missing payload field may trigger TypeError",
                "hypothesis": (
                    "Client script code in checkout.js might assume a populated order object from "
                    "/orders and throw when the endpoint returns HTTP 500."
                ),
                "confirmed_facts": [
                    "POST https://api.example.com/orders returned HTTP 500.",
                    "TypeError was recorded in checkout.js.",
                ],
                "supporting_evidence_refs": [
                    {
                        "ref_id": "net-3",
                        "source_type": "network-request",
                        "domain": "network",
                        "observation_summary": "POST /orders returned HTTP 500 in 240 ms.",
                    },
                    {
                        "ref_id": "issue-js-1",
                        "source_type": "issue",
                        "domain": "javascript",
                        "observation_summary": "TypeError recorded in checkout.js (3 occurrences).",
                    },
                ],
                "confidence": "medium",
                "uncertainty_notes": [
                    "Server logs and full response body are unavailable in client telemetry."
                ],
            }
        ],
        "supporting_evidence": [
            {
                "ref_id": "issue-js-1",
                "source_type": "issue",
                "domain": "javascript",
                "observation_summary": "TypeError observed in checkout.js.",
            },
            {
                "ref_id": "net-3",
                "source_type": "network-request",
                "domain": "network",
                "observation_summary": "HTTP 500 from POST /orders.",
            },
            {
                "ref_id": "cwv:lcp",
                "source_type": "performance-finding",
                "domain": "performance",
                "observation_summary": "Observed LCP reached 4.16 s (4160 ms).",
            },
        ],
        "recommended_actions": [
            {
                "priority": "high",
                "title": "Inspect /orders server handler and response guards",
                "description": (
                    "Review backend logs for POST /orders HTTP 500 responses and verify "
                    "null/error-response handling before reading properties in checkout.js."
                ),
                "related_domain": "cross-domain",
                "supporting_evidence_refs": [
                    {
                        "ref_id": "net-3",
                        "source_type": "network-request",
                        "domain": "network",
                        "observation_summary": "HTTP 500 from POST /orders.",
                    },
                    {
                        "ref_id": "issue-js-1",
                        "source_type": "issue",
                        "domain": "javascript",
                        "observation_summary": "TypeError observed in checkout.js.",
                    },
                ],
                "suggested_debugging_action": (
                    "Reproduce POST /orders in DevTools Network panel and inspect the error guard in checkout.js."
                ),
                "verification_step": (
                    "Confirm /orders returns HTTP 2xx or a handled fallback without throwing TypeError."
                ),
            }
        ],
        "confidence": "medium",
        "limitations": [
            "Single browser session telemetry without backend application logs or INP user-interaction samples."
        ],
    }


def _make_fake_client(output_text: str | None, *, status: str = "completed") -> tuple[Any, list[dict[str, Any]]]:
    calls: list[dict[str, Any]] = []

    async def _create(**kwargs: Any) -> Any:
        calls.append(kwargs)
        return SimpleNamespace(
            id="inter_struct_001",
            status=status,
            output_text=output_text,
            errors=None,
            usage=SimpleNamespace(
                total_input_tokens=310,
                total_output_tokens=185,
                total_tokens=495,
            ),
        )

    client = SimpleNamespace(
        aio=SimpleNamespace(interactions=SimpleNamespace(create=_create)),
        close=lambda: None,
    )
    return client, calls


def test_valid_structured_gemini_response_and_sdk_schema_binding() -> None:
    """Valid structured JSON conforms to schema, uses official SDK response_format, and bridges to RootCauseHypothesis."""
    schema = build_structured_explanation_json_schema()
    TextResponseFormat.model_validate(
        {"type": "text", "mime_type": "application/json", "schema": schema}
    )

    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    req = DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"],
        opted_in=True,
        explanation_mode="beginner",
    )

    payload_json = json.dumps(_valid_structured_payload_dict())
    fake_client, sdk_calls = _make_fake_client(payload_json)
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(model="gemini-4-hydrogen"),
        client_factory=lambda **_: fake_client,
    )

    result = asyncio.run(provider.generate_structured_debugging_explanation(req))

    assert isinstance(result, StructuredDebuggingExplanationResult)
    assert result.provider == "gemini"
    assert result.model == "gemini-4-hydrogen"
    assert result.total_tokens == 495

    exp = result.explanation
    assert isinstance(exp, StructuredDebuggingExplanation)
    assert exp.confidence == "medium"
    assert len(exp.root_cause_hypotheses) == 1
    assert exp.root_cause_hypotheses[0].classification == "hypothesis"
    assert len(exp.supporting_evidence) == 3
    assert len(exp.recommended_actions) == 1
    assert len(exp.limitations) == 1

    # Verify compatibility bridge to existing Stage 6.7 RootCauseHypothesis model
    bridged = exp.root_cause_hypotheses[0].to_root_cause_hypothesis(severity="high")
    assert isinstance(bridged, RootCauseHypothesis)
    assert bridged.severity == "high"
    assert bridged.confidence == "medium"
    assert "net-3" in bridged.related_finding_ids

    # Verify official SDK structured output request parameters
    assert len(sdk_calls) == 1
    call_kwargs = sdk_calls[0]
    assert call_kwargs["store"] is False
    assert call_kwargs["response_format"]["type"] == "text"
    assert call_kwargs["response_format"]["mime_type"] == "application/json"
    assert call_kwargs["response_format"]["schema"] == schema


@pytest.mark.parametrize(
    "bad_json",
    [
        "{not valid json",
        '{"issue_explanation": "truncated"',
        "[]",
        '"just a plain string"',
    ],
)
def test_invalid_or_non_object_json_rejected(bad_json: str) -> None:
    """Malformed or non-object JSON cannot bypass validation."""
    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    req = DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"], opted_in=True
    )
    fake_client, _ = _make_fake_client(bad_json)
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(), client_factory=lambda **_: fake_client
    )

    with pytest.raises(AIProviderStructuredOutputError):
        asyncio.run(provider.generate_structured_debugging_explanation(req))


@pytest.mark.parametrize(
    "missing_key",
    [
        "issue_explanation",
        "beginner_explanation",
        "technical_explanation",
        "root_cause_hypotheses",
        "confidence",
        "limitations",
    ],
)
def test_missing_required_fields_rejected(missing_key: str) -> None:
    """Responses omitting any required structured field are rejected strictly."""
    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    req = DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"], opted_in=True
    )
    broken = _valid_structured_payload_dict()
    broken.pop(missing_key)

    fake_client, _ = _make_fake_client(json.dumps(broken))
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(), client_factory=lambda **_: fake_client
    )

    with pytest.raises(AIProviderStructuredOutputError):
        asyncio.run(provider.generate_structured_debugging_explanation(req))


def test_unexpected_fields_rejected() -> None:
    """Unexpected top-level and nested keys are rejected via extra='forbid'."""
    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    req = DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"], opted_in=True
    )

    extra_top = _valid_structured_payload_dict()
    extra_top["inventedSeverityOverride"] = "low"
    fake_client, _ = _make_fake_client(json.dumps(extra_top))
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(), client_factory=lambda **_: fake_client
    )
    with pytest.raises(AIProviderStructuredOutputError):
        asyncio.run(provider.generate_structured_debugging_explanation(req))

    extra_nested = _valid_structured_payload_dict()
    extra_nested["root_cause_hypotheses"][0]["probabilityScore"] = 0.92
    with pytest.raises(ValidationError):
        StructuredDebuggingExplanation.model_validate(extra_nested)


@pytest.mark.parametrize(
    "bad_confidence",
    [0.85, 90, 1.0, True, "0.9", "95%", "certain", "", None],
)
def test_invalid_or_numeric_confidence_rejected(bad_confidence: Any) -> None:
    """Numeric probabilities, booleans, percentages, and unknown labels are rejected."""
    payload = _valid_structured_payload_dict()
    payload["confidence"] = bad_confidence
    with pytest.raises(ValidationError):
        StructuredDebuggingExplanation.model_validate(payload)

    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    req = DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"], opted_in=True
    )
    fake_client, _ = _make_fake_client(json.dumps(payload))
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(), client_factory=lambda **_: fake_client
    )
    with pytest.raises(AIProviderStructuredOutputError):
        asyncio.run(provider.generate_structured_debugging_explanation(req))


@pytest.mark.parametrize("empty_text", [None, "", "   ", "{}"])
def test_empty_ai_response_rejected(empty_text: str | None) -> None:
    """Empty text or empty JSON objects raise controlled AI provider errors."""
    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    req = DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"], opted_in=True
    )
    fake_client, _ = _make_fake_client(empty_text)
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(), client_factory=lambda **_: fake_client
    )

    with pytest.raises(AIProviderError):
        asyncio.run(provider.generate_structured_debugging_explanation(req))


def test_unsupported_or_fabricated_evidence_and_destructive_actions_rejected() -> None:
    """Fabricated ref_ids, unobserved HTTP statuses, unavailable CWV timings, and destructive actions fail."""
    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    sanitized_ctx = state["sanitized_context"]
    req = DebuggingExplanationRequest(sanitized_context=sanitized_ctx, opted_in=True)

    # 1. Fabricated reference ID not in supplied context
    bad_ref = _valid_structured_payload_dict()
    bad_ref["supporting_evidence"].append(
        {
            "ref_id": "fabricated-issue-999",
            "source_type": "issue",
            "domain": "javascript",
            "observation_summary": "Invented error.",
        }
    )
    model_bad_ref = StructuredDebuggingExplanation.model_validate(bad_ref)
    with pytest.raises(ValueError, match="fabricated evidence reference id"):
        validate_structured_explanation_against_context(model_bad_ref, sanitized_ctx)

    # Also fails through provider end-to-end
    fake_client, _ = _make_fake_client(json.dumps(bad_ref))
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(), client_factory=lambda **_: fake_client
    )
    with pytest.raises(AIProviderStructuredOutputError):
        asyncio.run(provider.generate_structured_debugging_explanation(req))

    # 2. Fabricated HTTP status code (503 when only HTTP 500 was observed)
    bad_status = _valid_structured_payload_dict()
    bad_status["supporting_evidence"][1]["observation_summary"] = "Observed HTTP 503 outage."
    model_bad_status = StructuredDebuggingExplanation.model_validate(bad_status)
    with pytest.raises(ValueError, match="unobserved HTTP status 503"):
        validate_structured_explanation_against_context(model_bad_status, sanitized_ctx)

    # 3. Fabricated latency timing for unavailable INP metric (inp.value is None)
    bad_inp = _valid_structured_payload_dict()
    bad_inp["supporting_evidence"].append(
        {
            "ref_id": "cwv:inp",
            "source_type": "performance-metric",
            "domain": "performance",
            "observation_summary": "INP measured 420 ms.",
        }
    )
    model_bad_inp = StructuredDebuggingExplanation.model_validate(bad_inp)
    with pytest.raises(ValueError, match="unavailable metric"):
        validate_structured_explanation_against_context(model_bad_inp, sanitized_ctx)

    # 4. Destructive automatic code change recommendation rejected
    destructive = _valid_structured_payload_dict()
    destructive["recommended_actions"][0]["suggested_debugging_action"] = (
        "Automatically modify user code and overwrite source files."
    )
    with pytest.raises(ValidationError, match="destructive or automatic"):
        StructuredDebuggingExplanation.model_validate(destructive)


def test_hypotheses_must_remain_distinct_from_confirmed_facts() -> None:
    """Hypotheses cannot claim confirmed root cause status and must separate confirmedFacts."""
    confirmed_claim = _valid_structured_payload_dict()
    confirmed_claim["root_cause_hypotheses"][0]["hypothesis"] = (
        "This database bug is the confirmed root cause of the failure."
    )
    with pytest.raises(ValidationError, match="not confirmed root causes"):
        StructuredDebuggingExplanation.model_validate(confirmed_claim)

    wrong_class = _valid_structured_payload_dict()
    wrong_class["root_cause_hypotheses"][0]["classification"] = "confirmed-fact"
    with pytest.raises(ValidationError):
        StructuredDebuggingExplanation.model_validate(wrong_class)

    missing_facts = _valid_structured_payload_dict()
    missing_facts["root_cause_hypotheses"][0]["confirmed_facts"] = []
    with pytest.raises(ValidationError, match="confirmedFacts"):
        StructuredRootCauseHypothesis.model_validate(missing_facts["root_cause_hypotheses"][0])

    # Explicitly hedging ("not a confirmed root cause") remains permitted
    hedged = _valid_structured_payload_dict()
    hedged["root_cause_hypotheses"][0]["hypothesis"] = (
        "This server error is one hypothesis, not a confirmed root cause."
    )
    validated_hedged = StructuredDebuggingExplanation.model_validate(hedged)
    assert validated_hedged.root_cause_hypotheses[0].classification == "hypothesis"


def test_deterministic_findings_remain_unchanged_when_structured_ai_runs() -> None:
    """Structured AI generation never alters deterministic issues, severity counts, or performance findings."""
    request = _build_full_unified_request()
    baseline = process_unified_analysis(request)
    baseline_snapshot = copy.deepcopy(baseline.model_dump())

    state = adapt_unified_analysis_to_state(request, deterministic_response=baseline)
    sanitized_snapshot = copy.deepcopy(state["sanitized_context"])

    fake_client, _ = _make_fake_client(json.dumps(_valid_structured_payload_dict()))
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(), client_factory=lambda **_: fake_client
    )
    req = DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"], opted_in=True
    )
    result = asyncio.run(provider.generate_structured_debugging_explanation(req))

    assert result.explanation.issue_explanation
    assert baseline.model_dump() == baseline_snapshot
    assert state["sanitized_context"] == sanitized_snapshot
    assert baseline.summary.issue_severity_counts.critical == 0
    assert baseline.summary.issue_severity_counts.high == 2


def test_provider_failures_and_secret_scrubbing_in_structured_output(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Provider auth/timeout/network failures and echoed secrets never leak into output or logs."""
    secret = "AIzaStructuredNeverLeakSecret000111222"
    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    req = DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"], opted_in=True
    )

    # 1. Echoed secret inside structured JSON is scrubbed prior to validation output
    leaky_payload = _valid_structured_payload_dict()
    leaky_payload["technical_explanation"] = (
        f"Failure observed on POST /v1/orders with leaked Bearer tok999 and {secret}"
    )
    leaky_client, _ = _make_fake_client(json.dumps(leaky_payload))
    provider_leaky = GeminiDiagnosticProvider(
        config=_make_ready_config(api_key=secret),
        client_factory=lambda **_: leaky_client,
    )
    with caplog.at_level(logging.DEBUG, logger="devlens.ai.provider"):
        res = asyncio.run(provider_leaky.generate_structured_debugging_explanation(req))
    assert secret not in res.explanation.technical_explanation
    assert "tok999" not in res.explanation.technical_explanation
    assert "[REDACTED" in res.explanation.technical_explanation
    assert secret not in caplog.text

    # 2. HTTP 401 auth failure -> AIProviderAuthenticationError without key leakage
    async def _auth_fail(**_: Any) -> Any:
        raise genai_errors.ClientError(
            401,
            {"error": {"message": f"Invalid ?key={secret}", "status": "UNAUTHENTICATED"}},
        )

    auth_client = SimpleNamespace(
        aio=SimpleNamespace(interactions=SimpleNamespace(create=_auth_fail))
    )
    with pytest.raises(AIProviderAuthenticationError) as auth_err:
        asyncio.run(
            GeminiDiagnosticProvider(
                config=_make_ready_config(api_key=secret),
                client_factory=lambda **_: auth_client,
            ).generate_structured_debugging_explanation(req)
        )
    assert secret not in str(auth_err.value)

    # 3. Timeout, rate limit, connection failure
    for raw_exc, expected_exc in (
        (httpx2.ReadTimeout("timeout"), AIProviderTimeoutError),
        (httpx2.ConnectError("dns fail"), AIProviderConnectionError),
        (
            genai_errors.ClientError(429, {"error": {"status": "RESOURCE_EXHAUSTED"}}),
            AIProviderRateLimitError,
        ),
    ):
        async def _raise_exc(_err: BaseException = raw_exc, **_: Any) -> Any:
            raise _err

        err_client = SimpleNamespace(
            aio=SimpleNamespace(interactions=SimpleNamespace(create=_raise_exc))
        )
        with pytest.raises(expected_exc):
            asyncio.run(
                GeminiDiagnosticProvider(
                    config=_make_ready_config(),
                    client_factory=lambda **_: err_client,
                ).generate_structured_debugging_explanation(req)
            )
