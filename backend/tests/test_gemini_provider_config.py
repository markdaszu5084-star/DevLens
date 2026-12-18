"""Stage 8.5.1 tests for Gemini provider architecture, config validation, and secret isolation."""

from __future__ import annotations

from pathlib import Path

import pytest
from pydantic import SecretStr, ValidationError

from app.ai import (
    AIProviderUnavailableError,
    DevLensAIError,
    DiagnosticAIProvider,
    GeminiDiagnosticProvider,
    SpecialistProviderRequest,
    SupervisorProviderRequest,
    adapt_unified_analysis_to_state,
    assess_gemini_readiness,
    is_deprecated_gemini_model,
    is_google_genai_installed,
    redact_provider_error_text,
    resolve_ai_provider,
)
from app.core.config import DEFAULT_GEMINI_MODEL, GeminiConfig, Settings
from tests.test_langgraph_state import _build_full_unified_request


def test_default_env_disables_gemini_with_safe_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Missing GEMINI_* environment variables load disabled with safe non-deprecated defaults."""
    for key in (
        "GEMINI_ENABLED",
        "GEMINI_API_KEY",
        "GEMINI_MODEL",
        "GEMINI_TIMEOUT_SECONDS",
    ):
        monkeypatch.delenv(key, raising=False)

    settings = Settings.from_env(use_dotenv=False)
    assert settings.gemini.enabled is False
    assert settings.gemini.has_api_key() is False
    assert settings.gemini.api_key is None
    assert settings.gemini.model == DEFAULT_GEMINI_MODEL
    assert settings.gemini.timeout_seconds == 15.0
    assert settings.gemini.is_timeout_valid is True

    readiness = assess_gemini_readiness(settings.gemini)
    assert readiness.ready is False
    assert readiness.enabled is False
    assert readiness.reason_code == "provider-not-configured"


def test_env_loading_from_isolated_dotenv_file_preserves_isolation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Custom .env files load cleanly into isolated Settings instances without leaking secrets."""
    for key in (
        "GEMINI_ENABLED",
        "GEMINI_API_KEY",
        "GEMINI_MODEL",
        "GEMINI_TIMEOUT_SECONDS",
    ):
        monkeypatch.delenv(key, raising=False)

    env_file = tmp_path / ".env.test"
    env_file.write_text(
        "\n".join(
            [
                "GEMINI_ENABLED=true",
                "GEMINI_MODEL=gemini-4-neon",
                "GEMINI_TIMEOUT_SECONDS=22.5",
                "GEMINI_API_KEY=AIzaDummyIsolationSecret1234567890",
            ]
        ),
        encoding="utf-8",
    )

    loaded = Settings.from_env(env_file=env_file)
    try:
        assert loaded.gemini.enabled is True
        assert loaded.gemini.model == "gemini-4-neon"
        assert loaded.gemini.timeout_seconds == 22.5
        assert loaded.gemini.has_api_key() is True
        # Secret value is never exposed in repr/str
        assert "AIzaDummyIsolationSecret1234567890" not in repr(loaded)
        assert "AIzaDummyIsolationSecret1234567890" not in repr(loaded.gemini)
        assert "AIzaDummyIsolationSecret1234567890" not in str(loaded.gemini)
    finally:
        # Clean monkeypatched process env modifications from load_dotenv
        for key in (
            "GEMINI_ENABLED",
            "GEMINI_API_KEY",
            "GEMINI_MODEL",
            "GEMINI_TIMEOUT_SECONDS",
        ):
            monkeypatch.delenv(key, raising=False)


@pytest.mark.parametrize(
    "missing_key",
    ["", "   ", "your-api-key", "changeme", "replace-me", "placeholder"],
)
def test_missing_or_placeholder_api_key_is_rejected(
    monkeypatch: pytest.MonkeyPatch,
    missing_key: str,
) -> None:
    """Empty or placeholder API keys fail readiness without breaking startup."""
    monkeypatch.setenv("GEMINI_ENABLED", "true")
    monkeypatch.setenv("GEMINI_MODEL", "gemini-4-hydrogen")
    monkeypatch.setenv("GEMINI_TIMEOUT_SECONDS", "15")
    monkeypatch.setenv("GEMINI_API_KEY", missing_key)

    settings = Settings.from_env(use_dotenv=False)
    readiness = assess_gemini_readiness(settings.gemini)

    assert readiness.ready is False
    assert readiness.has_api_key is False
    assert readiness.reason_code == "provider-not-configured"


def test_missing_or_deprecated_model_rejected_safely(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Empty model strings and deprecated legacy Gemini models fail readiness safely."""
    monkeypatch.setenv("GEMINI_ENABLED", "true")
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaDummyKeyForValidationOnly12345")
    monkeypatch.setenv("GEMINI_TIMEOUT_SECONDS", "15")

    monkeypatch.setenv("GEMINI_MODEL", "   ")
    empty_model_settings = Settings.from_env(use_dotenv=False)
    empty_readiness = assess_gemini_readiness(empty_model_settings.gemini)
    assert empty_readiness.ready is False
    assert empty_readiness.reason_code == "provider-not-configured"

    for deprecated in ("gemini-2.5-flash", "gemini-2.0-pro", "gemini-1.5-pro"):
        assert is_deprecated_gemini_model(deprecated) is True
        monkeypatch.setenv("GEMINI_MODEL", deprecated)
        dep_settings = Settings.from_env(use_dotenv=False)
        dep_readiness = assess_gemini_readiness(dep_settings.gemini)
        assert dep_readiness.ready is False
        assert dep_readiness.reason_code == "provider-not-configured"


@pytest.mark.parametrize("bad_timeout", ["0", "-5", "abc", "121", "999"])
def test_invalid_timeout_configuration_handled_safely(
    monkeypatch: pytest.MonkeyPatch,
    bad_timeout: str,
) -> None:
    """Invalid GEMINI_TIMEOUT_SECONDS flags invalid config without crashing startup."""
    monkeypatch.setenv("GEMINI_ENABLED", "true")
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaDummyKeyForValidationOnly12345")
    monkeypatch.setenv("GEMINI_MODEL", "gemini-4-hydrogen")
    monkeypatch.setenv("GEMINI_TIMEOUT_SECONDS", bad_timeout)

    settings = Settings.from_env(use_dotenv=False)
    readiness = assess_gemini_readiness(settings.gemini)
    assert settings.gemini.is_timeout_valid is False
    assert readiness.ready is False
    assert readiness.reason_code == "provider-not-configured"

    # Direct GeminiConfig construction enforces strict numeric bounds
    with pytest.raises(ValidationError):
        GeminiConfig(timeout_seconds=-1.0)
    with pytest.raises(ValidationError):
        GeminiConfig(timeout_seconds=150.0)


def test_disabled_provider_blocks_client_creation_and_calls() -> None:
    """When GEMINI_ENABLED=false, provider reports unavailable and blocks client initialization."""
    cfg = GeminiConfig(
        enabled=False,
        api_key=SecretStr("AIzaDummySecretValue1234567890"),
        model="gemini-4-hydrogen",
        timeout_seconds=10.0,
    )
    provider = GeminiDiagnosticProvider(config=cfg)
    readiness = provider.check_readiness()

    assert isinstance(provider, DiagnosticAIProvider)
    assert readiness.ready is False
    assert readiness.reason_code == "provider-not-configured"
    assert "AIzaDummySecretValue1234567890" not in readiness.message

    with pytest.raises(AIProviderUnavailableError):
        provider.build_client()


def test_provider_accepts_only_sanitized_context_and_supports_sdk_without_external_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Provider rejects unredacted input, builds offline genai.Client when ready, and defers API calls."""
    assert is_google_genai_installed() is True

    state = adapt_unified_analysis_to_state(
        _build_full_unified_request(include_sensitive_text=True)
    )
    sanitized_ctx = state["sanitized_context"]

    # Unredacted context is rejected at the provider contract boundary
    tampered_ctx = {**sanitized_ctx, "redaction_applied": False}
    with pytest.raises(DevLensAIError, match="unredacted"):
        SpecialistProviderRequest(
            domain="javascript",
            sanitized_context=tampered_ctx,  # type: ignore[arg-type]
        )

    valid_specialist_req = SpecialistProviderRequest(
        domain="javascript",
        sanitized_context=sanitized_ctx,
    )
    valid_supervisor_req = SupervisorProviderRequest(
        sanitized_context=sanitized_ctx,
    )

    ready_cfg = GeminiConfig(
        enabled=True,
        api_key=SecretStr("AIzaDummyOfflineTestKey1234567890"),
        model="gemini-4-hydrogen",
        timeout_seconds=12.0,
    )
    provider = GeminiDiagnosticProvider(config=ready_cfg)
    assert isinstance(provider, DiagnosticAIProvider)
    readiness = provider.check_readiness()
    assert readiness.ready is True
    assert readiness.sdk_installed is True
    assert readiness.reason_code is None

    # Client construction succeeds offline with configured timeout & key
    client = provider.build_client()
    assert client is not None

    # Stage 8.5.1 never executes outbound Gemini calls
    with pytest.raises(AIProviderUnavailableError, match="deferred"):
        provider.generate_specialist_explanation(valid_specialist_req)
    with pytest.raises(AIProviderUnavailableError, match="deferred"):
        provider.generate_supervisor_synthesis(valid_supervisor_req)

    # Also verify missing SDK degrades gracefully
    monkeypatch.setattr("app.ai.provider.is_google_genai_installed", lambda: False)
    missing_sdk = assess_gemini_readiness(ready_cfg)
    assert missing_sdk.ready is False
    assert missing_sdk.reason_code == "provider-unavailable"


def test_secret_redaction_in_provider_errors_and_env_examples() -> None:
    """Provider error scrubber removes API keys and no VITE_ secrets exist in extension config."""
    secret = "AIzaVerySecretKeyValueForTesting99999"
    custom_secret = "custom-gemini-test-secret-0001"
    cfg = GeminiConfig(enabled=True, api_key=SecretStr(secret))
    redacted_url = redact_provider_error_text(
        f"Request failed for https://generativelanguage.googleapis.com?key={secret} with Bearer tok123",
        config=cfg,
    )
    assert secret not in redacted_url
    assert "tok123" not in redacted_url
    assert "[REDACTED" in redacted_url

    custom_cfg = GeminiConfig(enabled=True, api_key=SecretStr(custom_secret))
    redacted_custom = redact_provider_error_text(
        f"Client authentication rejected configured token {custom_secret}",
        config=custom_cfg,
    )
    assert custom_secret not in redacted_custom
    assert "[REDACTED_API_KEY]" in redacted_custom

    repo_root = Path(__file__).resolve().parents[2]
    ext_env_example = (repo_root / "extension" / ".env.example").read_text(
        encoding="utf-8"
    )
    assert "GEMINI_API_KEY" not in ext_env_example
    assert "VITE_GEMINI" not in ext_env_example

    backend_env_example = (repo_root / "backend" / ".env.example").read_text(
        encoding="utf-8"
    )
    assert "GEMINI_API_KEY=" in backend_env_example
    assert "GEMINI_ENABLED=false" in backend_env_example
    assert "GEMINI_MODEL=gemini-4-hydrogen" in backend_env_example
    assert "GEMINI_TIMEOUT_SECONDS=15" in backend_env_example

    default_provider = resolve_ai_provider(
        GeminiConfig(enabled=False, api_key=None)
    )
    assert default_provider.check_readiness().ready is False


def test_ai_execution_timeout_auto_exceeds_enabled_gemini_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When Gemini is enabled, outer LangGraph timeout automatically exceeds provider timeout unless already higher."""
    from app.ai import service as ai_service
    from app.services.analysis import _build_deterministic_baseline

    # Disabled Gemini leaves default 8.0s outer timeout intact
    monkeypatch.setenv("GEMINI_ENABLED", "false")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("AI_EXECUTION_TIMEOUT_SECONDS", raising=False)
    disabled_settings = Settings.from_env()
    assert disabled_settings.ai_execution_timeout_seconds == 8.0

    # Enabled Gemini with 30s timeout and default 8s outer timeout bumps outer timeout to 40s
    monkeypatch.setenv("GEMINI_ENABLED", "true")
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaDummyTestKeyForSettingsTimeoutCheck123")
    monkeypatch.setenv("GEMINI_TIMEOUT_SECONDS", "30")
    enabled_settings = Settings.from_env()
    assert enabled_settings.gemini.timeout_seconds == 30.0
    assert enabled_settings.ai_execution_timeout_seconds == 40.0

    # Explicit AI_EXECUTION_TIMEOUT_SECONDS higher than Gemini timeout is preserved up to 240s
    monkeypatch.setenv("AI_EXECUTION_TIMEOUT_SECONDS", "120")
    explicit_settings = Settings.from_env()
    assert explicit_settings.ai_execution_timeout_seconds == 120.0

    # Direct model validation rejects >240s; from_env safely falls back to bounded default + provider guard
    with pytest.raises(ValidationError):
        Settings(ai_execution_timeout_seconds=300)
    monkeypatch.setenv("AI_EXECUTION_TIMEOUT_SECONDS", "300")
    fallback_settings = Settings.from_env()
    assert fallback_settings.ai_execution_timeout_seconds == 40.0

    # run_langgraph_enrichment also guards injected settings whose outer timeout <= provider timeout
    monkeypatch.setenv("AI_EXECUTION_TIMEOUT_SECONDS", "10")
    fake_settings = Settings.model_construct(
        gemini=GeminiConfig(
            enabled=True,
            api_key=SecretStr("AIzaDummyTestKeyForSettingsTimeoutCheck123"),
            timeout_seconds=30.0,
        ),
        ai_execution_timeout_seconds=8.0,
    )
    captured: dict[str, float] = {}

    def _fake_invoke_with_timeout(
        state: object,
        *,
        timeout_seconds: float,
        use_multi_agent: bool = False,
    ) -> dict[str, object]:
        captured["timeout_seconds"] = timeout_seconds
        return dict(state)  # type: ignore[arg-type]

    monkeypatch.setattr(ai_service, "get_settings", lambda: fake_settings)
    monkeypatch.setattr(ai_service, "_invoke_workflow_with_timeout", _fake_invoke_with_timeout)

    req = _build_full_unified_request()
    baseline = _build_deterministic_baseline(req)
    ai_service.run_langgraph_enrichment(req, baseline)
    assert captured["timeout_seconds"] == 40.0
