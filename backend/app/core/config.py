"""Environment-based application configuration for the DevLens backend."""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv
from pydantic import BaseModel, Field, SecretStr, model_validator

DEFAULT_CORS_ORIGIN_REGEX = (
    r"^(chrome-extension://[a-z]{32}|https?://(localhost|127\.0\.0\.1)(:\d+)?)$"
)
DEFAULT_AI_EXECUTION_TIMEOUT_SECONDS = 8.0
MIN_AI_EXECUTION_TIMEOUT_SECONDS = 0.1
MAX_AI_EXECUTION_TIMEOUT_SECONDS = 240.0
DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen"
DEFAULT_GEMINI_TIMEOUT_SECONDS = 15.0
MIN_GEMINI_TIMEOUT_SECONDS = 1.0
MAX_GEMINI_TIMEOUT_SECONDS = 120.0
DEFAULT_GEMINI_MAX_RETRIES = 2
MAX_ALLOWED_GEMINI_RETRIES = 3
DEFAULT_GEMINI_RETRY_BASE_SECONDS = 0.5
DEFAULT_GEMINI_RETRY_MAX_SECONDS = 8.0
DEFAULT_GEMINI_MAX_RETRY_AFTER_SECONDS = 10.0

_BACKEND_ROOT = Path(__file__).resolve().parents[2]
_PLACEHOLDER_KEYS = frozenset(
    {
        "",
        "your-api-key",
        "your_api_key",
        "changeme",
        "replace-me",
        "none",
        "null",
        "placeholder",
    }
)


def _parse_csv(raw_value: str | None) -> tuple[str, ...]:
    if not raw_value:
        return ()
    return tuple(item.strip() for item in raw_value.split(",") if item.strip())


def _parse_port(raw_value: str | None, default: int = 8000) -> int:
    if raw_value is None or not raw_value.strip():
        return default
    try:
        parsed = int(raw_value)
    except ValueError:
        return default
    if 1 <= parsed <= 65535:
        return parsed
    return default


def _parse_positive_float(
    raw_value: str | None,
    default: float = 8.0,
    minimum: float = 0.1,
    maximum: float = 60.0,
) -> float:
    if raw_value is None or not raw_value.strip():
        return default
    try:
        parsed = float(raw_value)
    except ValueError:
        return default
    if minimum <= parsed <= maximum:
        return parsed
    return default


def _parse_gemini_enabled(raw_value: str | None) -> tuple[bool, str | None]:
    if raw_value is None or not raw_value.strip():
        return False, None
    normalized = raw_value.strip().lower()
    if normalized in ("true", "1", "yes", "on"):
        return True, None
    if normalized in ("false", "0", "no", "off"):
        return False, None
    return False, "GEMINI_ENABLED must be a boolean ('true' or 'false')."


def _parse_gemini_timeout(raw_value: str | None) -> tuple[float, bool, str | None]:
    if raw_value is None or not raw_value.strip():
        return DEFAULT_GEMINI_TIMEOUT_SECONDS, True, None
    try:
        parsed = float(raw_value.strip())
    except ValueError:
        return (
            DEFAULT_GEMINI_TIMEOUT_SECONDS,
            False,
            "GEMINI_TIMEOUT_SECONDS must be a valid number.",
        )
    if (
        not (MIN_GEMINI_TIMEOUT_SECONDS <= parsed <= MAX_GEMINI_TIMEOUT_SECONDS)
    ):
        return (
            DEFAULT_GEMINI_TIMEOUT_SECONDS,
            False,
            f"GEMINI_TIMEOUT_SECONDS must be between {MIN_GEMINI_TIMEOUT_SECONDS} and {MAX_GEMINI_TIMEOUT_SECONDS} seconds.",
        )
    return parsed, True, None


def _parse_gemini_max_retries(raw_value: str | None) -> tuple[int, str | None]:
    if raw_value is None or not raw_value.strip():
        return DEFAULT_GEMINI_MAX_RETRIES, None
    try:
        parsed = int(raw_value.strip())
    except ValueError:
        return (
            DEFAULT_GEMINI_MAX_RETRIES,
            "GEMINI_MAX_RETRIES must be a non-negative integer.",
        )
    if not (0 <= parsed <= MAX_ALLOWED_GEMINI_RETRIES):
        return (
            DEFAULT_GEMINI_MAX_RETRIES,
            f"GEMINI_MAX_RETRIES must be between 0 and {MAX_ALLOWED_GEMINI_RETRIES}.",
        )
    return parsed, None


class GeminiConfig(BaseModel):
    """Backend-only Gemini provider configuration using SecretStr to prevent secret leaks."""

    enabled: bool = False
    api_key: SecretStr | None = Field(default=None, repr=False)
    model: str = Field(default=DEFAULT_GEMINI_MODEL)
    timeout_seconds: float = Field(
        default=DEFAULT_GEMINI_TIMEOUT_SECONDS,
        ge=MIN_GEMINI_TIMEOUT_SECONDS,
        le=MAX_GEMINI_TIMEOUT_SECONDS,
    )
    max_retries: int = Field(
        default=DEFAULT_GEMINI_MAX_RETRIES,
        ge=0,
        le=MAX_ALLOWED_GEMINI_RETRIES,
    )
    retry_base_delay_seconds: float = Field(
        default=DEFAULT_GEMINI_RETRY_BASE_SECONDS,
        ge=0.0,
        le=5.0,
    )
    retry_max_delay_seconds: float = Field(
        default=DEFAULT_GEMINI_RETRY_MAX_SECONDS,
        ge=0.0,
        le=30.0,
    )
    max_retry_after_seconds: float = Field(
        default=DEFAULT_GEMINI_MAX_RETRY_AFTER_SECONDS,
        ge=0.0,
        le=30.0,
    )
    is_timeout_valid: bool = True
    config_errors: tuple[str, ...] = Field(default=())

    def has_api_key(self) -> bool:
        """Return True when a non-placeholder backend API key is present."""
        if self.api_key is None:
            return False
        raw = self.api_key.get_secret_value().strip()
        return bool(raw) and raw.lower() not in _PLACEHOLDER_KEYS

    def __repr__(self) -> str:
        return (
            f"GeminiConfig(enabled={self.enabled!r}, "
            f"has_api_key={self.has_api_key()!r}, "
            f"model={self.model!r}, "
            f"timeout_seconds={self.timeout_seconds!r}, "
            f"is_timeout_valid={self.is_timeout_valid!r})"
        )


class Settings(BaseModel):
    """Runtime settings loaded from environment variables or a local .env file."""

    app_name: str = Field(default="DevLens Backend API", min_length=1)
    api_version: str = Field(default="0.1.0", min_length=1)
    app_env: str = Field(default="development", min_length=1)
    host: str = Field(default="127.0.0.1", min_length=1)
    port: int = Field(default=8000, ge=1, le=65535)
    log_level: str = Field(default="info", min_length=1)
    cors_allow_origins: tuple[str, ...] = Field(default=())
    cors_allow_origin_regex: str = Field(default=DEFAULT_CORS_ORIGIN_REGEX)
    ai_execution_timeout_seconds: float = Field(
        default=DEFAULT_AI_EXECUTION_TIMEOUT_SECONDS,
        ge=MIN_AI_EXECUTION_TIMEOUT_SECONDS,
        le=MAX_AI_EXECUTION_TIMEOUT_SECONDS,
    )
    gemini: GeminiConfig = Field(default_factory=GeminiConfig)

    @model_validator(mode="after")
    def _ensure_outer_ai_timeout_exceeds_provider(self) -> Settings:
        """Keep outer LangGraph wall-clock timeout strictly greater than Gemini provider timeout."""
        if (
            self.gemini.enabled
            and self.ai_execution_timeout_seconds <= self.gemini.timeout_seconds
        ):
            self.ai_execution_timeout_seconds = min(
                MAX_AI_EXECUTION_TIMEOUT_SECONDS,
                self.gemini.timeout_seconds + 10.0,
            )
        return self

    @classmethod
    def from_env(
        cls,
        env_file: Path | None = None,
        *,
        use_dotenv: bool = True,
    ) -> Settings:
        """Load settings from environment variables and optional .env without exposing secrets."""
        if use_dotenv:
            target_env = env_file if env_file is not None else _BACKEND_ROOT / ".env"
            if target_env.is_file():
                load_dotenv(dotenv_path=target_env, override=False)

        explicit_origins = tuple(
            origin
            for origin in _parse_csv(os.getenv("CORS_ALLOW_ORIGINS"))
            if "*" not in origin
        )
        origin_regex = os.getenv(
            "CORS_ALLOW_ORIGIN_REGEX",
            DEFAULT_CORS_ORIGIN_REGEX,
        ).strip()

        gemini_errors: list[str] = []
        gemini_enabled, enabled_err = _parse_gemini_enabled(os.getenv("GEMINI_ENABLED"))
        if enabled_err:
            gemini_errors.append(enabled_err)

        raw_key = (os.getenv("GEMINI_API_KEY") or "").strip()
        parsed_key: SecretStr | None = None
        if raw_key and raw_key.lower() not in _PLACEHOLDER_KEYS:
            parsed_key = SecretStr(raw_key)

        raw_model = os.getenv("GEMINI_MODEL")
        if raw_model is None:
            gemini_model = DEFAULT_GEMINI_MODEL
        else:
            gemini_model = raw_model.strip()
            if not gemini_model:
                gemini_errors.append("GEMINI_MODEL must not be empty when set.")

        gemini_timeout, is_timeout_valid, timeout_err = _parse_gemini_timeout(
            os.getenv("GEMINI_TIMEOUT_SECONDS")
        )
        if timeout_err:
            gemini_errors.append(timeout_err)

        gemini_max_retries, retries_err = _parse_gemini_max_retries(
            os.getenv("GEMINI_MAX_RETRIES")
        )
        if retries_err:
            gemini_errors.append(retries_err)

        gemini_cfg = GeminiConfig(
            enabled=gemini_enabled,
            api_key=parsed_key,
            model=gemini_model,
            timeout_seconds=gemini_timeout,
            max_retries=gemini_max_retries,
            is_timeout_valid=is_timeout_valid,
            config_errors=tuple(gemini_errors),
        )

        return cls(
            app_name=os.getenv("APP_NAME", "DevLens Backend API").strip()
            or "DevLens Backend API",
            api_version=os.getenv("API_VERSION", "0.1.0").strip() or "0.1.0",
            app_env=os.getenv("APP_ENV", "development").strip() or "development",
            host=os.getenv("HOST", "127.0.0.1").strip() or "127.0.0.1",
            port=_parse_port(os.getenv("PORT")),
            log_level=os.getenv("LOG_LEVEL", "info").strip() or "info",
            cors_allow_origins=explicit_origins,
            cors_allow_origin_regex=origin_regex or DEFAULT_CORS_ORIGIN_REGEX,
            ai_execution_timeout_seconds=_parse_positive_float(
                os.getenv("AI_EXECUTION_TIMEOUT_SECONDS"),
                default=DEFAULT_AI_EXECUTION_TIMEOUT_SECONDS,
                minimum=MIN_AI_EXECUTION_TIMEOUT_SECONDS,
                maximum=MAX_AI_EXECUTION_TIMEOUT_SECONDS,
            ),
            gemini=gemini_cfg,
        )


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached runtime settings for dependency injection."""
    return Settings.from_env()
