"""Stage 8.5.4 unit tests for Gemini timeouts, nuanced error classification, retries, Retry-After, and fallbacks."""

from __future__ import annotations

import asyncio
import json
import logging
from types import SimpleNamespace
from typing import Any

import httpx2
import pytest
from fastapi.testclient import TestClient
from google.genai import errors as genai_errors
from pydantic import SecretStr

from app.ai import (
    AIOptInRequiredError,
    AIProviderAuthenticationError,
    AIProviderConnectionError,
    AIProviderDisabledError,
    AIProviderError,
    AIProviderNotConfiguredError,
    AIProviderQuotaExhaustedError,
    AIProviderRateLimitError,
    AIProviderStructuredOutputError,
    AIProviderTimeoutError,
    AIProviderUnavailableError,
    DebuggingExplanationRequest,
    GeminiDiagnosticProvider,
    ProviderErrorCategory,
    adapt_unified_analysis_to_state,
)
from app.ai import workflow as ai_workflow
from app.core.config import GeminiConfig
from app.main import app
from app.services.analysis import _build_deterministic_baseline
from app.schemas import UnifiedAnalysisRequest
from tests.test_langgraph_pipeline_integration import _unified_payload
from tests.test_langgraph_state import _build_full_unified_request
from tests.test_structured_ai_response import _valid_structured_payload_dict


def _make_config(
    *,
    enabled: bool = True,
    api_key: str | None = "AIzaDummyStage854ReliabilityKey12345",
    model: str = "gemini-4-hydrogen",
    timeout_seconds: float = 10.0,
    max_retries: int = 2,
    retry_base_delay_seconds: float = 0.5,
    retry_max_delay_seconds: float = 4.0,
    max_retry_after_seconds: float = 6.0,
) -> GeminiConfig:
    return GeminiConfig(
        enabled=enabled,
        api_key=SecretStr(api_key) if api_key is not None else None,
        model=model,
        timeout_seconds=timeout_seconds,
        max_retries=max_retries,
        retry_base_delay_seconds=retry_base_delay_seconds,
        retry_max_delay_seconds=retry_max_delay_seconds,
        max_retry_after_seconds=max_retry_after_seconds,
    )


def _make_req(*, opted_in: bool = True) -> DebuggingExplanationRequest:
    state = adapt_unified_analysis_to_state(_build_full_unified_request())
    return DebuggingExplanationRequest(
        sanitized_context=state["sanitized_context"],
        opted_in=opted_in,
    )


def _api_error(
    code: int,
    *,
    status: str,
    message: str,
    headers: dict[str, str] | None = None,
    details: list[dict[str, Any]] | None = None,
) -> genai_errors.APIError:
    err_body: dict[str, Any] = {"code": code, "status": status, "message": message}
    if details is not None:
        err_body["details"] = details
    response = SimpleNamespace(headers=headers or {})
    if code >= 500:
        return genai_errors.ServerError(code, {"error": err_body}, response=response)  # type: ignore[arg-type]
    return genai_errors.ClientError(code, {"error": err_body}, response=response)  # type: ignore[arg-type]


def _fake_success_interaction(text: str = "Confirmed Evidence\n- HTTP 500 occurred.") -> SimpleNamespace:
    return SimpleNamespace(
        id="inter_rel_001",
        status="completed",
        output_text=text,
        errors=None,
        usage=SimpleNamespace(total_input_tokens=100, total_output_tokens=40, total_tokens=140),
    )


def test_timeout_retries_then_raises_controlled_timeout_error() -> None:
    """Timeout errors retry within max_retries bound and classify as TIMEOUT."""
    attempts = 0
    sleeps: list[float] = []

    async def _create(**_: Any) -> Any:
        nonlocal attempts
        attempts += 1
        raise httpx2.ReadTimeout("read timed out")

    async def _fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    client = SimpleNamespace(aio=SimpleNamespace(interactions=SimpleNamespace(create=_create)))
    provider = GeminiDiagnosticProvider(
        config=_make_config(timeout_seconds=10.0, max_retries=2, retry_base_delay_seconds=0.5),
        client_factory=lambda **_: client,
        sleep_fn=_fake_sleep,
        jitter_fn=lambda lo, _hi: lo,
    )

    with pytest.raises(AIProviderTimeoutError) as exc_info:
        asyncio.run(provider.generate_debugging_explanation(_make_req()))

    assert attempts == 3
    assert sleeps == [0.5, 1.0]
    assert exc_info.value.error_category == ProviderErrorCategory.TIMEOUT
    assert exc_info.value.reason_code == "provider-timeout"


def test_network_connection_failure_recovers_with_bounded_retry() -> None:
    """Transient network connection failure retries cleanly and succeeds if connection recovers."""
    attempts = 0
    sleeps: list[float] = []

    async def _create(**_: Any) -> Any:
        nonlocal attempts
        attempts += 1
        if attempts < 2:
            raise httpx2.ConnectError("transient connection reset")
        return _fake_success_interaction()

    async def _fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    client = SimpleNamespace(aio=SimpleNamespace(interactions=SimpleNamespace(create=_create)))
    provider = GeminiDiagnosticProvider(
        config=_make_config(max_retries=2, retry_base_delay_seconds=0.4),
        client_factory=lambda **_: client,
        sleep_fn=_fake_sleep,
        jitter_fn=lambda _lo, hi: hi,  # deterministic max jitter (25%)
    )

    res = asyncio.run(provider.generate_debugging_explanation(_make_req()))
    assert res.explanation_text
    assert attempts == 2
    assert sleeps == pytest.approx([0.5])  # 0.4 + 0.1 jitter

    # Exhausted network failures classify as NETWORK_ERROR
    async def _always_down(**_: Any) -> Any:
        raise httpx2.ConnectError("DNS unreachable")

    down_client = SimpleNamespace(aio=SimpleNamespace(interactions=SimpleNamespace(create=_always_down)))
    down_provider = GeminiDiagnosticProvider(
        config=_make_config(max_retries=1, retry_base_delay_seconds=0.2),
        client_factory=lambda **_: down_client,
        sleep_fn=_fake_sleep,
        jitter_fn=lambda lo, _hi: lo,
    )
    with pytest.raises(AIProviderConnectionError) as down_err:
        asyncio.run(down_provider.generate_debugging_explanation(_make_req()))
    assert down_err.value.error_category == ProviderErrorCategory.NETWORK_ERROR


def test_rate_limiting_vs_permanent_quota_exhaustion_distinction() -> None:
    """HTTP 429 RPM rate limit retries cleanly; daily/monthly quota exhaustion never retries."""
    # 1. Transient 429 rate limit succeeds on 2nd attempt
    rl_attempts = 0

    async def _rate_limited_then_ok(**_: Any) -> Any:
        nonlocal rl_attempts
        rl_attempts += 1
        if rl_attempts == 1:
            raise _api_error(
                429,
                status="RESOURCE_EXHAUSTED",
                message="Rate limit exceeded (requests per minute). Try again shortly.",
            )
        return _fake_success_interaction()

    rl_sleeps: list[float] = []

    async def _sleep(d: float) -> None:
        rl_sleeps.append(d)

    rl_client = SimpleNamespace(
        aio=SimpleNamespace(interactions=SimpleNamespace(create=_rate_limited_then_ok))
    )
    rl_provider = GeminiDiagnosticProvider(
        config=_make_config(max_retries=2, retry_base_delay_seconds=0.25),
        client_factory=lambda **_: rl_client,
        sleep_fn=_sleep,
        jitter_fn=lambda lo, _hi: lo,
    )
    res = asyncio.run(rl_provider.generate_debugging_explanation(_make_req()))
    assert res.provider == "gemini"
    assert rl_attempts == 2
    assert rl_sleeps == [0.25]

    # 2. Permanent 429 daily/billing quota exhaustion -> QUOTA_EXHAUSTED, ZERO retries (1 attempt)
    quota_attempts = 0

    async def _quota_dead(**_: Any) -> Any:
        nonlocal quota_attempts
        quota_attempts += 1
        raise _api_error(
            429,
            status="RESOURCE_EXHAUSTED",
            message="You exceeded your daily quota for free tier billing plan.",
        )

    quota_client = SimpleNamespace(aio=SimpleNamespace(interactions=SimpleNamespace(create=_quota_dead)))
    quota_provider = GeminiDiagnosticProvider(
        config=_make_config(max_retries=3),
        client_factory=lambda **_: quota_client,
        sleep_fn=_sleep,
    )
    with pytest.raises(AIProviderQuotaExhaustedError) as q_exc:
        asyncio.run(quota_provider.generate_debugging_explanation(_make_req()))
    assert quota_attempts == 1
    assert q_exc.value.error_category == ProviderErrorCategory.QUOTA_EXHAUSTED
    assert q_exc.value.retryable is False


def test_nuanced_403_401_400_auth_and_invalid_api_key_no_retry() -> None:
    """Missing key, invalid API key (400/401), and 403 auth vs 403 quota/unavailable classify accurately without retries."""
    # Missing API key -> PROVIDER_NOT_CONFIGURED before SDK client is even built
    missing_provider = GeminiDiagnosticProvider(config=_make_config(api_key=None))
    with pytest.raises(AIProviderNotConfiguredError) as miss_err:
        asyncio.run(missing_provider.generate_debugging_explanation(_make_req()))
    assert miss_err.value.error_category == ProviderErrorCategory.PROVIDER_NOT_CONFIGURED

    # HTTP 400 invalid API key, HTTP 401 unauthenticated, HTTP 403 permission denied -> AUTHENTICATION_ERROR, 1 attempt
    for status_code, status_text, msg, expected_cat, expected_cls in (
        (
            400,
            "INVALID_ARGUMENT",
            "API key not valid. Please pass a valid API key.",
            ProviderErrorCategory.AUTHENTICATION_ERROR,
            AIProviderAuthenticationError,
        ),
        (
            401,
            "UNAUTHENTICATED",
            "Invalid credentials",
            ProviderErrorCategory.AUTHENTICATION_ERROR,
            AIProviderAuthenticationError,
        ),
        (
            403,
            "PERMISSION_DENIED",
            "Caller does not have permission for this API key.",
            ProviderErrorCategory.AUTHENTICATION_ERROR,
            AIProviderAuthenticationError,
        ),
        (
            403,
            "PERMISSION_DENIED",
            "Monthly quota limit exceeded on project billing account.",
            ProviderErrorCategory.QUOTA_EXHAUSTED,
            AIProviderQuotaExhaustedError,
        ),
    ):
        attempts = 0

        async def _fail(
            _c: int = status_code, _s: str = status_text, _m: str = msg, **_: Any
        ) -> Any:
            nonlocal attempts
            attempts += 1
            raise _api_error(_c, status=_s, message=_m)

        client = SimpleNamespace(aio=SimpleNamespace(interactions=SimpleNamespace(create=_fail)))
        provider = GeminiDiagnosticProvider(
            config=_make_config(max_retries=3),
            client_factory=lambda **_: client,
        )
        with pytest.raises(expected_cls) as err:
            asyncio.run(provider.generate_debugging_explanation(_make_req()))
        assert attempts == 1  # Never retry auth / invalid key / permanent quota
        assert err.value.error_category == expected_cat
        assert err.value.retryable is False


@pytest.mark.parametrize("code", [500, 502, 503])
def test_http_5xx_retries_and_maps_to_provider_unavailable(code: int) -> None:
    """HTTP 5xx server failures perform bounded retries and map to PROVIDER_UNAVAILABLE."""
    attempts = 0
    sleeps: list[float] = []

    async def _fail_5xx(**_: Any) -> Any:
        nonlocal attempts
        attempts += 1
        raise _api_error(code, status="UNAVAILABLE", message=f"Upstream HTTP {code}")

    async def _sleep(delay: float) -> None:
        sleeps.append(delay)

    client = SimpleNamespace(aio=SimpleNamespace(interactions=SimpleNamespace(create=_fail_5xx)))
    provider = GeminiDiagnosticProvider(
        config=_make_config(max_retries=2, retry_base_delay_seconds=0.3),
        client_factory=lambda **_: client,
        sleep_fn=_sleep,
        jitter_fn=lambda lo, _hi: lo,
    )

    with pytest.raises(AIProviderUnavailableError) as exc_info:
        asyncio.run(provider.generate_debugging_explanation(_make_req()))

    assert attempts == 3
    assert sleeps == [0.3, 0.6]
    assert exc_info.value.error_category == ProviderErrorCategory.PROVIDER_UNAVAILABLE


def test_malformed_structured_output_fails_without_duplicate_retries() -> None:
    """Malformed JSON/schema outputs classify as INVALID_RESPONSE without wasting duplicate retries."""
    attempts = 0

    async def _bad_json(**_: Any) -> Any:
        nonlocal attempts
        attempts += 1
        return _fake_success_interaction("{invalid-json")

    client = SimpleNamespace(aio=SimpleNamespace(interactions=SimpleNamespace(create=_bad_json)))
    provider = GeminiDiagnosticProvider(
        config=_make_config(max_retries=3),
        client_factory=lambda **_: client,
    )

    with pytest.raises(AIProviderStructuredOutputError) as exc_info:
        asyncio.run(provider.generate_structured_debugging_explanation(_make_req()))

    assert attempts == 1
    assert exc_info.value.error_category == ProviderErrorCategory.INVALID_RESPONSE
    assert exc_info.value.retryable is False

    # Valid JSON on retry works when prior failure was transient 503
    recover_attempts = 0

    async def _503_then_valid_json(**_: Any) -> Any:
        nonlocal recover_attempts
        recover_attempts += 1
        if recover_attempts == 1:
            raise _api_error(503, status="UNAVAILABLE", message="Temporary overload")
        return _fake_success_interaction(json.dumps(_valid_structured_payload_dict()))

    async def _no_sleep(_: float) -> None:
        return None

    rec_client = SimpleNamespace(
        aio=SimpleNamespace(interactions=SimpleNamespace(create=_503_then_valid_json))
    )
    rec_provider = GeminiDiagnosticProvider(
        config=_make_config(max_retries=2),
        client_factory=lambda **_: rec_client,
        sleep_fn=_no_sleep,
        jitter_fn=lambda lo, _hi: lo,
    )
    structured_res = asyncio.run(rec_provider.generate_structured_debugging_explanation(_make_req()))
    assert recover_attempts == 2
    assert structured_res.explanation.confidence == "medium"


def test_retry_after_header_and_retry_info_respected_and_capped() -> None:
    """Provider respects bounded Retry-After delays and fails fast when Retry-After exceeds cap/budget."""
    sleeps: list[float] = []

    async def _sleep(delay: float) -> None:
        sleeps.append(delay)

    # 1. Retry-After header (3 seconds) overrides smaller 0.2s exponential backoff
    calls_header = 0

    async def _rl_header(**_: Any) -> Any:
        nonlocal calls_header
        calls_header += 1
        if calls_header == 1:
            raise _api_error(
                429,
                status="RESOURCE_EXHAUSTED",
                message="Too many requests",
                headers={"Retry-After": "3"},
            )
        return _fake_success_interaction()

    provider_header = GeminiDiagnosticProvider(
        config=_make_config(
            timeout_seconds=15.0,
            max_retries=2,
            retry_base_delay_seconds=0.2,
            max_retry_after_seconds=6.0,
        ),
        client_factory=lambda **_: SimpleNamespace(
            aio=SimpleNamespace(interactions=SimpleNamespace(create=_rl_header))
        ),
        sleep_fn=_sleep,
        jitter_fn=lambda lo, _hi: lo,
    )
    asyncio.run(provider_header.generate_debugging_explanation(_make_req()))
    assert sleeps == [3.0]

    # 2. RetryInfo retryDelay field in Google JSON error details
    sleeps.clear()
    calls_detail = 0

    async def _rl_details(**_: Any) -> Any:
        nonlocal calls_detail
        calls_detail += 1
        if calls_detail == 1:
            raise _api_error(
                429,
                status="RESOURCE_EXHAUSTED",
                message="Rate limit exceeded",
                details=[{"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "2.5s"}],
            )
        return _fake_success_interaction()

    provider_detail = GeminiDiagnosticProvider(
        config=_make_config(
            timeout_seconds=15.0,
            max_retries=2,
            retry_base_delay_seconds=0.2,
            max_retry_after_seconds=6.0,
        ),
        client_factory=lambda **_: SimpleNamespace(
            aio=SimpleNamespace(interactions=SimpleNamespace(create=_rl_details))
        ),
        sleep_fn=_sleep,
        jitter_fn=lambda lo, _hi: lo,
    )
    asyncio.run(provider_detail.generate_debugging_explanation(_make_req()))
    assert sleeps == [2.5]

    # 3. Excessive Retry-After (e.g. 3600s) fails fast with 1 attempt instead of hanging
    sleeps.clear()
    long_calls = 0

    async def _rl_too_long(**_: Any) -> Any:
        nonlocal long_calls
        long_calls += 1
        raise _api_error(
            429,
            status="RESOURCE_EXHAUSTED",
            message="Rate limit exceeded",
            headers={"Retry-After": "3600"},
        )

    provider_long = GeminiDiagnosticProvider(
        config=_make_config(timeout_seconds=15.0, max_retries=2, max_retry_after_seconds=5.0),
        client_factory=lambda **_: SimpleNamespace(
            aio=SimpleNamespace(interactions=SimpleNamespace(create=_rl_too_long))
        ),
        sleep_fn=_sleep,
    )
    with pytest.raises(AIProviderRateLimitError) as rl_err:
        asyncio.run(provider_long.generate_debugging_explanation(_make_req()))
    assert long_calls == 1
    assert sleeps == []
    assert rl_err.value.retry_after_seconds == 3600.0


def test_deterministic_fallback_and_secret_scrubbing_across_error_categories(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Every provider failure preserves deterministic findings without leaking raw exceptions or secrets."""
    secret = "AIzaNeverExposeFallbackSecret000999"
    off_req = UnifiedAnalysisRequest.model_validate(_unified_payload(include_ai=False))
    expected_baseline = _build_deterministic_baseline(off_req)

    error_factories = [
        lambda: AIProviderDisabledError(f"Disabled internally secret={secret}"),
        lambda: AIProviderNotConfiguredError(f"Missing key ?key={secret}"),
        lambda: AIProviderAuthenticationError(f"Auth failure Bearer tok123 key={secret}"),
        lambda: AIProviderRateLimitError(f"429 rate limit key={secret}"),
        lambda: AIProviderQuotaExhaustedError(f"Daily quota exhausted key={secret}"),
        lambda: AIProviderTimeoutError(f"Timed out key={secret}"),
        lambda: AIProviderConnectionError(f"Socket reset key={secret}"),
        lambda: AIProviderStructuredOutputError(f"Malformed JSON key={secret}"),
        lambda: AIProviderUnavailableError(f"503 unavailable key={secret}"),
    ]

    for make_err in error_factories:
        def _raise_err(*_args: object, _err_fn=make_err, **_kwargs: object) -> object:
            raise _err_fn()

        monkeypatch.setattr(ai_workflow, "invoke_devlens_workflow", _raise_err)

        with caplog.at_level(logging.WARNING):
            with TestClient(app) as client:
                resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=True))

        assert resp.status_code == 200
        assert secret not in resp.text
        assert "tok123" not in resp.text
        assert secret not in caplog.text

        body = resp.json()
        assert body["summary"] == expected_baseline.summary.model_dump(by_alias=True)
        assert len(body["validatedIssues"]) == len(expected_baseline.validated_issues)
        assert len(body["deterministicFindings"]) == len(expected_baseline.deterministic_findings)
        assert body["aiEnrichment"]["deterministicStatus"] == "completed"
        assert body["aiEnrichment"]["hypotheses"] == []
        assert body["aiEnrichment"]["executiveSummary"] is None


def test_ai_disabled_never_reaches_gemini_sdk_or_workflow(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """includeAi=false, GEMINI_ENABLED=false, and opted_in=False never initialize Gemini."""
    sdk_calls = 0

    def _forbidden_sdk(**_: Any) -> Any:
        nonlocal sdk_calls
        sdk_calls += 1
        raise AssertionError("Gemini SDK must never be initialized when disabled.")

    # 1. Endpoint with includeAi=False
    with TestClient(app) as client:
        resp = client.post("/api/v1/analyze", json=_unified_payload(include_ai=False))
    assert resp.status_code == 200
    assert resp.json()["aiEnrichment"]["status"] == "disabled"

    # 2. Provider with GEMINI_ENABLED=false
    disabled_provider = GeminiDiagnosticProvider(
        config=_make_config(enabled=False),
        client_factory=_forbidden_sdk,
    )
    with pytest.raises(AIProviderDisabledError) as dis_err:
        asyncio.run(disabled_provider.generate_debugging_explanation(_make_req(opted_in=True)))
    assert dis_err.value.error_category == ProviderErrorCategory.PROVIDER_DISABLED

    # 3. Request with opted_in=False
    with pytest.raises(AIOptInRequiredError) as opt_err:
        DebuggingExplanationRequest(
            sanitized_context=adapt_unified_analysis_to_state(
                _build_full_unified_request()
            )["sanitized_context"],
            opted_in=False,
        )
    assert opt_err.value.error_category == ProviderErrorCategory.PROVIDER_DISABLED
    assert sdk_calls == 0


def test_interactions_sdk_errors_translated_and_logged_safely(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Interactions SDK exceptions map accurately and log category/status without leaking secrets."""
    from google.genai import _interactions_errors as interactions_errors

    secret = "AIzaInteractionsSecretToken99999"
    cfg = _make_config(max_retries=0)
    dummy_request = httpx2.Request("POST", "https://generativelanguage.googleapis.com/v1beta/interactions")

    def _make_interaction_exc(cls: type[Exception], status_code: int, body: dict[str, Any]) -> Exception:
        resp = httpx2.Response(status_code=status_code, request=dummy_request, json=body)
        return cls(
            f"Error code: {status_code} - {body} key={secret}",
            response=resp,
            body=body,
        )

    cases: list[tuple[Exception, type[Exception], ProviderErrorCategory, int | None]] = [
        (
            _make_interaction_exc(
                interactions_errors.NotFoundError,
                404,
                {"error": {"message": "Model not found: models/gemini-bad", "code": "not_found"}},
            ),
            AIProviderNotConfiguredError,
            ProviderErrorCategory.PROVIDER_NOT_CONFIGURED,
            404,
        ),
        (
            _make_interaction_exc(
                interactions_errors.BadRequestError,
                400,
                {"error": {"message": "Invalid schema in response_format.text.schema", "code": "invalid_argument"}},
            ),
            AIProviderError,
            ProviderErrorCategory.INVALID_RESPONSE,
            400,
        ),
        (
            _make_interaction_exc(
                interactions_errors.BadRequestError,
                400,
                {"error": {"message": "API_KEY_INVALID: API key not valid", "code": "invalid_argument"}},
            ),
            AIProviderAuthenticationError,
            ProviderErrorCategory.AUTHENTICATION_ERROR,
            400,
        ),
        (
            _make_interaction_exc(
                interactions_errors.AuthenticationError,
                401,
                {"error": {"message": "Unauthorized", "code": "unauthenticated"}},
            ),
            AIProviderAuthenticationError,
            ProviderErrorCategory.AUTHENTICATION_ERROR,
            401,
        ),
        (
            _make_interaction_exc(
                interactions_errors.RateLimitError,
                429,
                {"error": {"message": "Rate limit exceeded", "code": "resource_exhausted"}},
            ),
            AIProviderRateLimitError,
            ProviderErrorCategory.RATE_LIMITED,
            429,
        ),
        (
            interactions_errors.APITimeoutError(request=dummy_request),
            AIProviderTimeoutError,
            ProviderErrorCategory.TIMEOUT,
            408,
        ),
    ]

    for raised_exc, expected_exc_cls, expected_category, expected_status in cases:
        async def _fail(*, _exc: Exception = raised_exc, **_: Any) -> Any:
            raise _exc

        client = SimpleNamespace(aio=SimpleNamespace(interactions=SimpleNamespace(create=_fail)))
        provider = GeminiDiagnosticProvider(config=cfg, client_factory=lambda **_: client)

        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="devlens.ai.provider"):
            with pytest.raises(expected_exc_cls) as exc_info:
                asyncio.run(provider.generate_debugging_explanation(_make_req()))

        assert exc_info.value.error_category == expected_category
        assert secret not in str(exc_info.value)
        assert secret not in caplog.text
        assert f"category={expected_category.value}" in caplog.text
        assert f"http_status={expected_status}" in caplog.text
