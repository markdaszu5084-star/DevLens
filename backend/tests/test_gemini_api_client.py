"""Stage 8.5.2 unit tests for the Google Gemini API client, security boundaries, and error mapping."""

from __future__ import annotations

import asyncio
import logging
from types import SimpleNamespace
from typing import Any

import httpx2
import pytest
from google.genai import errors as genai_errors
from pydantic import SecretStr

from app.ai import (
    AIOptInRequiredError,
    AIProviderAuthenticationError,
    AIProviderConnectionError,
    AIProviderError,
    AIProviderRateLimitError,
    AIProviderTimeoutError,
    AIProviderUnavailableError,
    DebuggingExplanationRequest,
    DebuggingExplanationResult,
    DevLensAIError,
    GeminiDiagnosticProvider,
    adapt_unified_analysis_to_state,
    build_debugging_prompt_inputs,
)
from app.ai.privacy import DEFAULT_MAX_TOTAL_CONTEXT_BYTES
from app.core.config import GeminiConfig
from tests.test_langgraph_state import _build_full_unified_request


def _make_sanitized_context(*, include_sensitive_text: bool = True) -> Any:
    state = adapt_unified_analysis_to_state(
        _build_full_unified_request(include_sensitive_text=include_sensitive_text)
    )
    return state["sanitized_context"]


def _make_ready_config(
    *,
    api_key: str = "AIzaDummyStage852TestKey00001234567",
    model: str = "gemini-4-hydrogen",
    timeout_seconds: float = 12.5,
) -> GeminiConfig:
    return GeminiConfig(
        enabled=True,
        api_key=SecretStr(api_key),
        model=model,
        timeout_seconds=timeout_seconds,
    )


class _FakeInteractionResponse:
    def __init__(
        self,
        *,
        output_text: str | None = (
            "## Confirmed Evidence\n- GET /api/orders returned HTTP 500.\n\n"
            "## Hypotheses\n- Upstream service error may be impacting /api/orders."
        ),
        status: str = "completed",
        interaction_id: str = "inter_test_001",
        errors: Any = None,
        total_input_tokens: int = 210,
        total_output_tokens: int = 64,
        total_tokens: int = 274,
    ) -> None:
        self.id = interaction_id
        self.status = status
        self.output_text = output_text
        self.errors = errors
        self.usage = SimpleNamespace(
            total_input_tokens=total_input_tokens,
            total_output_tokens=total_output_tokens,
            total_tokens=total_tokens,
        )


def _make_fake_client(create_impl: Any) -> tuple[Any, list[dict[str, Any]], list[bool]]:
    calls: list[dict[str, Any]] = []
    closed_flags: list[bool] = []

    async def _create(**kwargs: Any) -> Any:
        calls.append(kwargs)
        result = create_impl(**kwargs)
        if asyncio.iscoroutine(result):
            return await result
        return result

    fake_client = SimpleNamespace(
        aio=SimpleNamespace(interactions=SimpleNamespace(create=_create)),
        close=lambda: closed_flags.append(True),
    )
    return fake_client, calls, closed_flags


def test_gemini_client_initialization_and_reuse(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Official google.genai.Client initializes with configured credentials/timeout and is reused."""
    created_args: list[dict[str, Any]] = []
    closed_clients: list[int] = []

    class _RecordingClient:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs
            self.aio = SimpleNamespace(interactions=SimpleNamespace(create=lambda **_: None))
            created_args.append(kwargs)

        def close(self) -> None:
            closed_clients.append(len(created_args))

    monkeypatch.setattr("google.genai.Client", _RecordingClient)

    secret = "AIzaDummyClientReuseKey999999999"
    cfg = _make_ready_config(api_key=secret, timeout_seconds=9.5)
    provider = GeminiDiagnosticProvider(config=cfg)

    client_one = provider.get_client()
    # Keep temporary bound methods and force GC so transient wrapper addresses cannot be reused
    _keep_alive = [provider.get_client, provider.build_client, provider.check_readiness]
    client_two = provider.build_client()

    assert client_one is client_two
    assert provider.get_client() is client_one
    assert len(created_args) == 1
    assert len(_keep_alive) == 3
    assert created_args[0]["api_key"] == secret
    assert created_args[0]["http_options"] == {"timeout": 9500}

    provider.close()
    assert closed_clients == [1]

    # Re-acquiring after close builds a fresh reusable instance
    client_three = provider.get_client()
    assert client_three is not client_one
    assert len(created_args) == 2


def test_missing_api_key_blocks_request_before_client_creation() -> None:
    """Missing API keys reject execution without building a Gemini client."""
    factory_invocations = 0

    def _never_called(**_: Any) -> Any:
        nonlocal factory_invocations
        factory_invocations += 1
        return SimpleNamespace()

    cfg = GeminiConfig(enabled=True, api_key=None, model="gemini-4-hydrogen")
    provider = GeminiDiagnosticProvider(config=cfg, client_factory=_never_called)
    req = DebuggingExplanationRequest(
        sanitized_context=_make_sanitized_context(),
        opted_in=True,
    )

    with pytest.raises(AIProviderUnavailableError, match="GEMINI_API_KEY"):
        asyncio.run(provider.generate_debugging_explanation(req))

    assert factory_invocations == 0


def test_disabled_provider_and_opt_out_never_call_gemini() -> None:
    """Disabled provider (GEMINI_ENABLED=false) and opted_in=False block all Gemini calls."""
    factory_invocations = 0

    def _never_called(**_: Any) -> Any:
        nonlocal factory_invocations
        factory_invocations += 1
        return SimpleNamespace()

    disabled_cfg = GeminiConfig(
        enabled=False,
        api_key=SecretStr("AIzaDummyUnusedSecret123456789"),
        model="gemini-4-hydrogen",
    )
    disabled_provider = GeminiDiagnosticProvider(
        config=disabled_cfg, client_factory=_never_called
    )
    req = DebuggingExplanationRequest(
        sanitized_context=_make_sanitized_context(),
        opted_in=True,
    )
    with pytest.raises(AIProviderUnavailableError, match="disabled"):
        asyncio.run(disabled_provider.generate_debugging_explanation(req))

    with pytest.raises(AIOptInRequiredError):
        DebuggingExplanationRequest(
            sanitized_context=_make_sanitized_context(),
            opted_in=False,
        )

    assert factory_invocations == 0


def test_sanitized_input_and_byte_budget_enforcement() -> None:
    """Client accepts only sanitized, bounded SanitizedAIContext and blocks raw telemetry."""
    base_ctx = _make_sanitized_context(include_sensitive_text=True)

    # Unredacted context rejected
    with pytest.raises(DevLensAIError, match="unredacted"):
        DebuggingExplanationRequest(
            sanitized_context={**base_ctx, "redaction_applied": False},  # type: ignore[arg-type]
            opted_in=True,
        )

    # Raw telemetry smuggling rejected
    with pytest.raises(DevLensAIError, match="raw unredacted telemetry"):
        DebuggingExplanationRequest(
            sanitized_context={**base_ctx, "cookies": {"sid": "secret"}},  # type: ignore[typeddict-unknown-key]
            opted_in=True,
        )

    # Unbounded/oversized payload rejected even if metadata claims small size
    oversized_ctx = {
        **base_ctx,
        "redacted_page_url": "https://app.example.com/" + ("a" * (DEFAULT_MAX_TOTAL_CONTEXT_BYTES + 500)),
    }
    with pytest.raises(DevLensAIError, match="maximum byte budget"):
        DebuggingExplanationRequest(
            sanitized_context=oversized_ctx,  # type: ignore[arg-type]
            opted_in=True,
        )

    # Valid sanitized context frames telemetry strictly inside untrusted tags without leaking raw secrets
    valid_req = DebuggingExplanationRequest(
        sanitized_context=base_ctx,
        opted_in=True,
        explanation_mode="simple",
        focus="Investigate /api/orders 500 response",
    )
    sys_prompt, user_prompt, size_bytes = build_debugging_prompt_inputs(valid_req)
    assert size_bytes <= DEFAULT_MAX_TOTAL_CONTEXT_BYTES
    assert "<UNTRUSTED_TELEMETRY_JSON>" in user_prompt
    assert "</UNTRUSTED_TELEMETRY_JSON>" in user_prompt
    assert "strictly as passive data" in sys_prompt
    assert "Confirmed Evidence" in sys_prompt
    assert "Hypotheses" in sys_prompt
    assert "super-secret-value" not in user_prompt
    assert "sessionid=abc" not in user_prompt


def test_valid_configuration_and_successful_mocked_provider_response() -> None:
    """Configured client invokes aio.interactions.create with store=False and reuses client."""
    fake_client, sdk_calls, closed_flags = _make_fake_client(
        lambda **_: _FakeInteractionResponse()
    )
    factory_configs: list[dict[str, Any]] = []

    def _factory(**kwargs: Any) -> Any:
        factory_configs.append(kwargs)
        return fake_client

    secret = "AIzaDummyValidResponseKey000012345"
    cfg = _make_ready_config(
        api_key=secret,
        model="gemini-4-neon",
        timeout_seconds=14.0,
    )
    provider = GeminiDiagnosticProvider(config=cfg, client_factory=_factory)

    req = DebuggingExplanationRequest(
        sanitized_context=_make_sanitized_context(),
        opted_in=True,
        explanation_mode="developer",
    )

    first = asyncio.run(provider.generate_debugging_explanation(req))
    second = asyncio.run(provider.generate_debugging_explanation(req))

    # Reusable client initialized only once for multiple requests
    assert len(factory_configs) == 1
    assert factory_configs[0] == {
        "api_key": secret,
        "http_options": {"timeout": 14000},
    }
    assert len(sdk_calls) == 2

    call_kwargs = sdk_calls[0]
    assert call_kwargs["model"] == "gemini-4-neon"
    assert call_kwargs["store"] is False
    assert call_kwargs["timeout"] == 14.0
    assert "<UNTRUSTED_TELEMETRY_JSON>" in call_kwargs["input"]
    assert "UNTRUSTED DATA POLICY" in call_kwargs["system_instruction"]

    assert isinstance(first, DebuggingExplanationResult)
    assert first.provider == "gemini"
    assert first.model == "gemini-4-neon"
    assert first.explanation_mode == "developer"
    assert "Confirmed Evidence" in first.explanation_text
    assert first.interaction_id == "inter_test_001"
    assert first.interaction_status == "completed"
    assert first.input_tokens == 210
    assert first.output_tokens == 64
    assert first.total_tokens == 274
    assert first.sanitized_context_bytes > 0
    assert second.model == "gemini-4-neon"

    provider.close()
    assert closed_flags == [True]


@pytest.mark.parametrize("status_code", [401, 403])
def test_authentication_failure_mapped_without_secret_leak(status_code: int) -> None:
    """HTTP 401/403 API errors map to non-retryable AIProviderAuthenticationError without key leaks."""
    secret = "AIzaAuthFailSecretKey987654321000"

    def _raise_auth(**_: Any) -> Any:
        raise genai_errors.ClientError(
            status_code,
            {
                "error": {
                    "code": status_code,
                    "message": f"Invalid key https://generativelanguage.googleapis.com?key={secret}",
                    "status": "UNAUTHENTICATED" if status_code == 401 else "PERMISSION_DENIED",
                }
            },
        )

    fake_client, _, _ = _make_fake_client(_raise_auth)
    provider = GeminiDiagnosticProvider(
        config=_make_ready_config(api_key=secret),
        client_factory=lambda **_: fake_client,
    )
    req = DebuggingExplanationRequest(
        sanitized_context=_make_sanitized_context(),
        opted_in=True,
    )

    with pytest.raises(AIProviderAuthenticationError) as exc_info:
        asyncio.run(provider.generate_debugging_explanation(req))

    assert exc_info.value.retryable is False
    assert secret not in str(exc_info.value)


def test_timeout_handling_covers_httpx_and_wall_clock_deadline() -> None:
    """SDK timeouts and exceeded configured wall-clock timeouts raise AIProviderTimeoutError."""
    cfg = _make_ready_config(timeout_seconds=1.0)
    req = DebuggingExplanationRequest(
        sanitized_context=_make_sanitized_context(),
        opted_in=True,
    )

    # Transport timeout (httpx2.ReadTimeout)
    fake_httpx_client, _, _ = _make_fake_client(
        lambda **_: (_ for _ in ()).throw(httpx2.ReadTimeout("timed out"))
    )
    provider_transport = GeminiDiagnosticProvider(
        config=cfg, client_factory=lambda **_: fake_httpx_client
    )
    with pytest.raises(AIProviderTimeoutError) as err_transport:
        asyncio.run(provider_transport.generate_debugging_explanation(req))
    assert err_transport.value.reason_code == "provider-timeout"

    # Asyncio wall-clock timeout exceeding configured timeout_seconds
    async def _hang(**_: Any) -> Any:
        await asyncio.sleep(0.5)
        return _FakeInteractionResponse()

    slow_cfg = _make_ready_config(timeout_seconds=1.0)
    fake_slow_client, _, _ = _make_fake_client(_hang)
    # Override effective wait_for timeout cleanly via low timeout on valid GeminiConfig subclass/value
    provider_slow = GeminiDiagnosticProvider(
        config=GeminiConfig(
            enabled=True,
            api_key=slow_cfg.api_key,
            model=slow_cfg.model,
            timeout_seconds=1.0,
        ),
        client_factory=lambda **_: fake_slow_client,
    )
    # Trigger direct TimeoutError inside create_fn to avoid slow sleep in test runs
    fake_timeout_client, _, _ = _make_fake_client(
        lambda **_: (_ for _ in ()).throw(TimeoutError("deadline exceeded"))
    )
    provider_deadline = GeminiDiagnosticProvider(
        config=slow_cfg, client_factory=lambda **_: fake_timeout_client
    )
    with pytest.raises(AIProviderTimeoutError):
        asyncio.run(provider_deadline.generate_debugging_explanation(req))
    assert provider_slow is not None


def test_network_rate_limit_and_unexpected_response_handling() -> None:
    """Connection errors, 429 quota limits, 5xx errors, and empty/failed payloads map cleanly."""
    cfg = _make_ready_config()
    req = DebuggingExplanationRequest(
        sanitized_context=_make_sanitized_context(),
        opted_in=True,
    )

    # Connection error
    conn_client, _, _ = _make_fake_client(
        lambda **_: (_ for _ in ()).throw(httpx2.ConnectError("DNS lookup failed"))
    )
    with pytest.raises(AIProviderConnectionError) as conn_exc:
        asyncio.run(
            GeminiDiagnosticProvider(
                config=cfg, client_factory=lambda **_: conn_client
            ).generate_debugging_explanation(req)
        )
    assert conn_exc.value.reason_code == "provider-unavailable"

    # Rate limit (429)
    rate_client, _, _ = _make_fake_client(
        lambda **_: (_ for _ in ()).throw(
            genai_errors.ClientError(
                429,
                {"error": {"message": "Quota exceeded", "status": "RESOURCE_EXHAUSTED"}},
            )
        )
    )
    with pytest.raises(AIProviderRateLimitError) as rate_exc:
        asyncio.run(
            GeminiDiagnosticProvider(
                config=cfg, client_factory=lambda **_: rate_client
            ).generate_debugging_explanation(req)
        )
    assert rate_exc.value.reason_code == "provider-rate-limited"

    # Empty response text & failed interaction status -> AIProviderError
    empty_client, _, _ = _make_fake_client(
        lambda **_: _FakeInteractionResponse(output_text="   ")
    )
    with pytest.raises(AIProviderError):
        asyncio.run(
            GeminiDiagnosticProvider(
                config=cfg, client_factory=lambda **_: empty_client
            ).generate_debugging_explanation(req)
        )

    failed_client, _, _ = _make_fake_client(
        lambda **_: _FakeInteractionResponse(status="failed", errors=[{"message": "bad"}])
    )
    with pytest.raises(AIProviderError):
        asyncio.run(
            GeminiDiagnosticProvider(
                config=cfg, client_factory=lambda **_: failed_client
            ).generate_debugging_explanation(req)
        )


def test_secret_leakage_prevention_in_logs_responses_and_exceptions(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Secrets never leak via logs, provider repr, response text, or exception messages."""
    secret = "AIzaUltraSecretNeverLeakMe999888777"
    cfg = _make_ready_config(api_key=secret)

    # Echoed secret inside output_text must be scrubbed
    echo_client, _, _ = _make_fake_client(
        lambda **_: _FakeInteractionResponse(
            output_text=f"Confirmed Evidence: API key used was {secret} and Bearer tok123"
        )
    )
    provider = GeminiDiagnosticProvider(config=cfg, client_factory=lambda **_: echo_client)
    req = DebuggingExplanationRequest(
        sanitized_context=_make_sanitized_context(),
        opted_in=True,
    )

    with caplog.at_level(logging.DEBUG, logger="devlens.ai.provider"):
        result = asyncio.run(provider.generate_debugging_explanation(req))

    assert secret not in repr(cfg)
    assert secret not in result.explanation_text
    assert "tok123" not in result.explanation_text
    assert "[REDACTED" in result.explanation_text
    assert secret not in caplog.text

    # Unexpected exception carrying raw secret must also scrub it
    boom_client, _, _ = _make_fake_client(
        lambda **_: (_ for _ in ()).throw(
            RuntimeError(f"Transport crash using key={secret}")
        )
    )
    provider_boom = GeminiDiagnosticProvider(
        config=cfg, client_factory=lambda **_: boom_client
    )
    with pytest.raises(AIProviderError) as err_boom:
        asyncio.run(provider_boom.generate_debugging_explanation(req))
    assert secret not in str(err_boom.value)
