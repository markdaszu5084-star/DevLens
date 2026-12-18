"""Root API router aggregator."""

from __future__ import annotations

from fastapi import APIRouter

from app.api.analyze import router as analyze_router
from app.api.events import router as events_router
from app.api.health import router as health_router

api_router = APIRouter()
api_router.include_router(health_router)
api_router.include_router(events_router)
api_router.include_router(analyze_router)
