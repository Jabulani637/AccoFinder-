"""REST surface of the chat service — CONTRACTS §4 (``services/chat``).

All routes are cookie-authenticated except ``GET /api/health`` and ``GET /api/ready``.
Bodies/responses are JSON; failures are rendered by the handlers in ``app.main`` as
``{"error": {"code", "message"}}``.
Endpoints are plain ``def`` so FastAPI runs the synchronous psycopg3 work on a thread.
"""

from __future__ import annotations

import logging
import time
from typing import Any

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse

from app.api.schemas import ConversationCreateRequest
from app.core.errors import AuthError, IdentityError
from app.models.chat import User, now_iso
from app.services.auth import AuthService
from app.services.chat_hub import ChatHub
from app.services.chat_service import ChatService

log = logging.getLogger("chat.rest")

router = APIRouter(tags=["chat-rest"])

#: Boot reference for the readiness report's ``uptime_s``.
_STARTED = time.monotonic()

#: A well-formed session token nobody can hold: it asks the account service whether it
#: answers at all, which is the only question /api/ready asks it.
_PROBE_TOKEN = "0" * 64


def auth_service(request: Request) -> AuthService:
    return request.app.state.auth  # type: ignore[return-value]


def chat_service(request: Request) -> ChatService:
    return request.app.state.chat  # type: ignore[no-any-return]


def hub(request: Request) -> ChatHub:
    return request.app.state.hub  # type: ignore[no-any-return]


def current_user(request: Request, service: AuthService = Depends(auth_service)) -> User:
    """Cookie → user, with the 60 s identity cache. 401 when the session is invalid."""
    return service.require_user(request)


def require_fetch_header(request: Request) -> None:
    """CONVENTIONS.md: ``X-Requested-With: fetch`` on state-changing JSON APIs (opt-in)."""
    if request.app.state.config.require_csrf_header and \
            request.headers.get("x-requested-with", "").lower() != "fetch":
        raise AuthError("Missing X-Requested-With: fetch header", code="csrf_header_missing")


# --------------------------------------------------------------------------- infra
@router.get("/api/health")
def health(request: Request) -> dict[str, Any]:
    """Liveness for the gateway and process supervisors; never requires a session."""
    db = request.app.state.db.health()
    payload = {
        "status": "ok" if db.get("ok") else "degraded",
        "service": request.app.state.config.service_name,
        "time": _now(),
        "db": db,
        "hub": request.app.state.hub.stats(),
        "identity": request.app.state.identity.stats(),
    }
    return payload


@router.get("/api/ready")
def ready(request: Request) -> JSONResponse:
    """GET /api/ready — dependency detail, per DEPLOYMENT §6.

    Only chat's own database answers 503. An unreachable account service is
    ``degraded``: the pages that need a live session say so, already-connected sockets
    keep flowing, and dropping this instance for a peer outage would take working
    capacity down with it (§9.2).
    """
    db = request.app.state.db.health()
    checks: dict[str, Any] = {
        "database": "ok" if db.get("ok") else str(db.get("error") or "unreachable"),
    }
    status = "ready" if db.get("ok") else "not_ready"
    # The probe is the live answer and the breaker is the recent history: an open circuit
    # means every caller is being refused right now, which is what an operator needs here.
    breaker = request.app.state.identity.stats().get("breaker") or {}
    checks["identity_breaker"] = str(breaker.get("state") or "closed")
    try:
        request.app.state.identity.find_user_by_token(_PROBE_TOKEN)
        checks["identity"] = "ok"
    except IdentityError as exc:
        checks["identity"] = str(exc)
        if status == "ready":
            status = "degraded"
    if checks["identity_breaker"] == "open" and status == "ready":
        status = "degraded"
    return JSONResponse(
        status_code=503 if status == "not_ready" else 200,
        content={
            "status": status,
            "service": request.app.state.config.service_name,
            "checks": checks,
            "uptime_s": round(time.monotonic() - _STARTED),
        },
    )


@router.get("/api/me")
def me(user: User = Depends(current_user)) -> dict[str, Any]:
    """Same-origin identity endpoint the shared navbar.js expects (``{user: …}``)."""
    return {"user": user.to_dict()}


@router.post("/api/logout")
def logout(request: Request, user: User = Depends(current_user)) -> dict[str, Any]:
    """Proxies the caller's logout to ``POST /api/logout`` on the account service (§4)."""
    token = auth_service(request).cookie_value(request.cookies)
    deleted = request.app.state.identity.delete_session(token)
    auth_service(request).invalidate(token)
    log.info("user %s logged out (sessions removed: %s)", user.id, deleted)
    return {"ok": True, "sessions_revoked": deleted}


# ------------------------------------------------------------------ conversations
@router.post("/api/conversations")
def create_conversation(
    body: ConversationCreateRequest,
    request: Request,
    user: User = Depends(current_user),
) -> JSONResponse:
    require_fetch_header(request)
    result = chat_service(request).create_conversation(user, **body.to_kwargs())
    return JSONResponse(status_code=201 if result.get("created") else 200, content=result)


@router.get("/api/conversations")
def list_conversations(
    request: Request,
    user: User = Depends(current_user),
) -> dict[str, Any]:
    conversations = chat_service(request).list_conversations(user)
    return {
        "conversations": conversations,
        "count": len(conversations),
        "unread_total": sum(c["unread_count"] for c in conversations),
    }


@router.get("/api/conversations/{conversation_id}")
def conversation_detail(
    conversation_id: int,
    request: Request,
    user: User = Depends(current_user),
) -> dict[str, Any]:
    return {"conversation": chat_service(request).conversation_detail(user, conversation_id)}


@router.get("/api/conversations/{conversation_id}/messages")
def conversation_messages(
    conversation_id: int,
    request: Request,
    after_seq: int = Query(default=0, ge=0),
    before_seq: int | None = Query(default=None, ge=1),
    limit: int = Query(default=100, ge=1, le=200),
    user: User = Depends(current_user),
) -> dict[str, Any]:
    return chat_service(request).history(user, conversation_id, after_seq=after_seq,
                                        limit=limit, before_seq=before_seq)


# ----------------------------------------------------------------------- presence
@router.get("/api/presence/{user_id}")
def presence(
    user_id: int,
    request: Request,
    user: User = Depends(current_user),
) -> dict[str, Any]:
    return chat_service(request).presence_for(user_id)


@router.get("/api/presence")
def presence_many(
    request: Request,
    ids: str = Query(default="", max_length=500),
    user: User = Depends(current_user),
) -> dict[str, Any]:
    wanted = [part for part in ids.split(",") if part.strip().isdigit()]
    return chat_service(request).presence_many([int(p) for p in wanted])


def _now() -> str:
    return now_iso()


__all__ = ["router", "current_user"]
