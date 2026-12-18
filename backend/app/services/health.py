"""Health service helpers."""

from __future__ import annotations

from app.core.config import Settings
from app.schemas.health import HealthResponse


def build_health_response(settings: Settings) -> HealthResponse:
    """Build a deterministic service health payload from runtime configuration."""
    return HealthResponse(
        status="ok",
        application=settings.app_name,
        version=settings.api_version,
        environment=settings.app_env,
    )
