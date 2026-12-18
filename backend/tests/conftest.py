"""Pytest configuration ensuring automated tests never read local .env secrets or call live APIs."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest

from app.core.config import get_settings


@pytest.fixture(autouse=True)
def _isolate_local_dotenv_and_settings(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> Iterator[None]:
    """Isolate Settings cache and redirect default .env lookup away from developer secrets."""
    get_settings.cache_clear()
    monkeypatch.setattr("app.core.config._BACKEND_ROOT", tmp_path)
    for key in (
        "GEMINI_ENABLED",
        "GEMINI_API_KEY",
        "GEMINI_MODEL",
        "GEMINI_TIMEOUT_SECONDS",
        "GEMINI_MAX_RETRIES",
    ):
        monkeypatch.delenv(key, raising=False)
    yield
    get_settings.cache_clear()
