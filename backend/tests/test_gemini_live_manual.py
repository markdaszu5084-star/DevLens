"""Stage 8.5.6 manual-only live Google Gemini API smoke verification.

Skipped unconditionally during normal pytest runs to avoid consuming quota or
making external network requests automatically. Set ``DEVLENS_RUN_LIVE_GEMINI=1``
manually in the shell environment to execute against ``backend/.env``.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pytest
from dotenv import dotenv_values

from app.ai import (
    DebuggingExplanationRequest,
    DebuggingExplanationResult,
    GeminiDiagnosticProvider,
    adapt_unified_analysis_to_state,
)
from app.core.config import Settings
from app.schemas.analysis import UnifiedAnalysisRequest
from app.schemas.issues import Issue, JavaScriptIssueMetadata

_ENV_KEYS = (
    "GEMINI_ENABLED",
    "GEMINI_API_KEY",
    "GEMINI_MODEL",
    "GEMINI_TIMEOUT_SECONDS",
    "GEMINI_MAX_RETRIES",
)


def _load_backend_settings_isolated(monkeypatch: pytest.MonkeyPatch) -> Settings:
    """Load backend/.env safely into Settings for this single manual test only."""
    backend_root = Path(__file__).resolve().parents[1]
    env_path = backend_root / ".env"
    parsed_dotenv = dotenv_values(env_path) if env_path.is_file() else {}
    for key in _ENV_KEYS:
        val = parsed_dotenv.get(key)
        if isinstance(val, str) and val.strip():
            monkeypatch.setenv(key, val)
    return Settings.from_env(use_dotenv=False)


def _build_harmless_synthetic_request() -> UnifiedAnalysisRequest:
    """Construct minimal, PII-free synthetic telemetry for a benign Gemini smoke prompt."""
    return UnifiedAnalysisRequest(
        contract_version="1.0.0",
        captured_at=1_700_000_010_000,
        page_url="https://example.invalid/app",
        explanation_mode="developer",
        include_ai=True,
        issues=[
            Issue(
                id="smoke-js-1",
                fingerprint="js:TypeError:app.js:10",
                source="javascript",
                category="runtime-error",
                title="Synthetic TypeError smoke check",
                message="TypeError: Cannot read properties of undefined (reading 'status')",
                severity="low",
                timestamp=1_700_000_010_000,
                first_seen=1_700_000_010_000,
                last_seen=1_700_000_010_000,
                status="open",
                occurrence_count=1,
                metadata=JavaScriptIssueMetadata(
                    kind="javascript",
                    error_type="TypeError",
                    error_source="uncaught-error",
                    filename="https://example.invalid/app.js",
                    line_number=10,
                    column_number=5,
                    first_seen_at=1_700_000_010_000,
                    last_seen_at=1_700_000_010_000,
                ),
            )
        ],
    )


@pytest.mark.skipif(
    os.getenv("DEVLENS_RUN_LIVE_GEMINI") != "1",
    reason="Manual live Gemini check disabled by default; set DEVLENS_RUN_LIVE_GEMINI=1 to run.",
)
def test_manual_live_gemini_smoke(monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify live Gemini connectivity using backend/.env and synthetic PII-free input."""
    settings = _load_backend_settings_isolated(monkeypatch)
    provider = GeminiDiagnosticProvider(config=settings.gemini)
    try:
        readiness = provider.check_readiness()
        assert readiness.ready, readiness.message

        state = adapt_unified_analysis_to_state(_build_harmless_synthetic_request())
        req = DebuggingExplanationRequest(
            sanitized_context=state["sanitized_context"],
            opted_in=True,
            explanation_mode="developer",
            focus="Reply in two short bullet points confirming evidence vs hypothesis.",
        )

        result = asyncio.run(provider.generate_debugging_explanation(req))
        assert isinstance(result, DebuggingExplanationResult)
        assert result.provider == "gemini"
        assert result.model == settings.gemini.model
        assert len(result.explanation_text.strip()) > 0
    finally:
        provider.close()
