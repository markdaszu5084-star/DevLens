"""FastAPI application entry point for the DevLens backend."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.router import api_router
from app.core.config import Settings, get_settings

logger = logging.getLogger("devlens.backend")


_OPENAPI_TAGS = [
    {
        "name": "health",
        "description": "Backend health and operational readiness checks.",
    },
    {
        "name": "events",
        "description": "Sanitized JavaScript, Network, and Performance event ingestion endpoints.",
    },
    {
        "name": "analysis",
        "description": "Unified local-first diagnostic validation and coordination endpoints.",
    },
]


def create_app(settings: Settings | None = None) -> FastAPI:
    """Create and configure a FastAPI instance for DevLens."""
    resolved_settings = settings if settings is not None else get_settings()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        logger.info(
            "Starting %s v%s (%s)",
            resolved_settings.app_name,
            resolved_settings.api_version,
            resolved_settings.app_env,
        )
        yield
        logger.info("Shutting down %s", resolved_settings.app_name)

    application = FastAPI(
        title=resolved_settings.app_name,
        version=resolved_settings.api_version,
        description=(
            "Validation and diagnostic backend service for the DevLens Chrome extension."
        ),
        openapi_tags=_OPENAPI_TAGS,
        lifespan=lifespan,
    )

    if settings is not None:
        application.dependency_overrides[get_settings] = lambda: resolved_settings

    application.add_middleware(
        CORSMiddleware,
        allow_origins=list(resolved_settings.cors_allow_origins),
        allow_origin_regex=resolved_settings.cors_allow_origin_regex,
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type"],
    )

    @application.exception_handler(Exception)
    async def unhandled_exception_handler(
        _request: Request, exc: Exception
    ) -> JSONResponse:
        logger.exception("Unhandled backend error: %s", type(exc).__name__)
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={"detail": "Internal server error"},
        )

    application.include_router(api_router)
    return application


app = create_app()
