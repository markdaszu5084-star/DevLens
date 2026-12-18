"""Tests for FastAPI startup, /health endpoint, configuration, CORS, and error handling."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import app, create_app


def test_app_startup_and_health_endpoint() -> None:
    """App starts cleanly through lifespan and GET /health returns expected metadata."""
    with TestClient(app) as client:
        response = client.get("/health")

    assert response.status_code == 200
    payload = response.json()
    assert payload == {
        "status": "ok",
        "application": "DevLens Backend API",
        "version": "0.1.0",
        "environment": "development",
    }


def test_health_reflects_custom_settings() -> None:
    """Custom Settings injected into create_app override defaults cleanly."""
    custom_settings = Settings(
        app_name="DevLens Test Service",
        api_version="0.9.9",
        app_env="testing",
    )
    custom_app = create_app(settings=custom_settings)

    with TestClient(custom_app) as client:
        response = client.get("/health")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "application": "DevLens Test Service",
        "version": "0.9.9",
        "environment": "testing",
    }


def test_cors_allows_extension_and_localhost_only() -> None:
    """CORS allows Chrome extension IDs and localhost while rejecting arbitrary origins."""
    with TestClient(app) as client:
        ext_resp = client.get(
            "/health",
            headers={"Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop"},
        )
        local_resp = client.get(
            "/health",
            headers={"Origin": "http://localhost:5173"},
        )
        blocked_resp = client.get(
            "/health",
            headers={"Origin": "https://untrusted.example.com"},
        )

    assert (
        ext_resp.headers.get("access-control-allow-origin")
        == "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
    )
    assert local_resp.headers.get("access-control-allow-origin") == "http://localhost:5173"
    assert "access-control-allow-origin" not in blocked_resp.headers


def test_unhandled_exception_returns_safe_json_error() -> None:
    """Unhandled exceptions produce generic 500 JSON without leaking tracebacks."""
    test_app = create_app(settings=Settings())

    @test_app.get("/_test-boom")
    def _boom() -> None:
        raise RuntimeError("secret diagnostic token leaked")

    with TestClient(test_app, raise_server_exceptions=False) as client:
        response = client.get("/_test-boom")

    assert response.status_code == 500
    assert response.json() == {"detail": "Internal server error"}
    assert "secret diagnostic token" not in response.text


def test_settings_from_env_handles_dotenv_and_invalid_port(
    tmp_path: Path, monkeypatch
) -> None:
    """Settings.from_env loads .env values safely and falls back on invalid PORT."""
    env_file = tmp_path / ".env"
    env_file.write_text(
        "APP_NAME=Custom DevLens\nAPI_VERSION=1.2.3\nPORT=not-a-number\n",
        encoding="utf-8",
    )
    monkeypatch.delenv("APP_NAME", raising=False)
    monkeypatch.delenv("API_VERSION", raising=False)
    monkeypatch.delenv("PORT", raising=False)

    loaded = Settings.from_env(env_file=env_file)
    assert loaded.app_name == "Custom DevLens"
    assert loaded.api_version == "1.2.3"
    assert loaded.port == 8000
