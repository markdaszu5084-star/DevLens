"""Health check response schema."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class HealthResponse(BaseModel):
    """Structured response returned by GET /health."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    status: Literal["ok"] = Field(
        default="ok",
        description="Operational status of the backend service.",
    )
    application: str = Field(
        ...,
        min_length=1,
        description="Configured DevLens backend application name.",
    )
    version: str = Field(
        ...,
        min_length=1,
        description="Current API version.",
    )
    environment: str = Field(
        ...,
        min_length=1,
        description="Active deployment environment name.",
    )
