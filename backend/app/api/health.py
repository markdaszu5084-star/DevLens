"""Health check API endpoint."""

from __future__ import annotations

from fastapi import APIRouter, Depends, status

from app.core.config import Settings, get_settings
from app.schemas.health import HealthResponse
from app.services.health import build_health_response

router = APIRouter(tags=["health"])


@router.get(
    "/health",
    response_model=HealthResponse,
    status_code=status.HTTP_200_OK,
    summary="Backend health status",
    description="Returns operational status, application name, and API version.",
)
def read_health(settings: Settings = Depends(get_settings)) -> HealthResponse:
    """Return service health metadata without exposing secrets or environment state."""
    return build_health_response(settings)
