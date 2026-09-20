"""Pydantic request bodies for the chat REST surface (validation at the edge)."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field, field_validator


class ConversationCreateRequest(BaseModel):
    """``POST /api/conversations`` — CONTRACTS §4."""

    listing_id: int | None = Field(default=None, ge=1)
    applicant_user_id: int = Field(..., ge=1)
    landlord_user_id: int = Field(..., ge=1)
    first_message: str = Field(..., min_length=1, max_length=2000)

    @field_validator("first_message")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("first_message must not be blank")
        return value.strip()

    def to_kwargs(self) -> dict[str, Any]:
        return {
            "listing_id": self.listing_id,
            "applicant_user_id": self.applicant_user_id,
            "landlord_user_id": self.landlord_user_id,
            "first_message": self.first_message,
        }


class StatusMarkRequest(BaseModel):
    """Body of the REST mirror of ``chat.status.mark`` (used by non-WS clients)."""

    message_id: str = Field(..., min_length=8, max_length=64)
    status: str = Field(..., pattern="^(delivered|read)$")


__all__ = ["ConversationCreateRequest", "StatusMarkRequest"]
