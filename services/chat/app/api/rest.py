"""REST surface of the chat service — CONTRACTS §4 (``services/chat``).

All routes are cookie-authenticated except ``GET /api/health`` and ``GET /api/ready``, which
answer red-or-green to anyone and hold their diagnostics for a caller with ``X-Internal-Token``.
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
from app.core.errors import ForbiddenError, IdentityError
from app.core.internal import is_internal_caller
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
    """
    CONVENTIONS.md: ``X-Requested-With: fetch`` on state-changing JSON APIs.

    403, not 401: the session is fine and the person is who they say they are — what is missing is the
    proof that the request came from a page this service can write to. Every other desk in the estate
    answers the same way (`xhrOnly` in services/*/src/core/App.js returns 403 `invalid_request`), and
    the distinction matters to the client: a 401 tells a page to send the member to sign in, which is
    the wrong advice for a form they should not have been able to post anyway.
    """
    if request.app.state.config.require_csrf_header and \
            request.headers.get("x-requested-with", "").lower() != "fetch":
        raise ForbiddenError("Missing X-Requested-With: fetch header", code="csrf_header_missing")


# --------------------------------------------------------------------------- infra
@router.get("/api/health")
def health(request: Request) -> dict[str, Any]:
    """Liveness for the gateway and process supervisors; never requires a session.

    Which database this is, how big its pool is, how many sockets are open, who is online and
    where the identity service lives are the service's shape, not its status. The probe that
    decides whether the process is alive — and ``scripts/ws_test.py``, which asks only whether
    the database answers — gets ``db.ok``. A caller holding ``X-Internal-Token`` (CONTRACTS §8)
    gets the rest, which is what an operator reading this off a deployed box wants.
    """
    db = request.app.state.db.health()
    operator = is_internal_caller(request)
    payload: dict[str, Any] = {
        "status": "ok" if db.get("ok") else "degraded",
        "service": request.app.state.config.service_name,
        "time": _now(),
        "db": {"ok": bool(db.get("ok"))},
    }
    if operator:
        payload["db"] = db
        payload["hub"] = request.app.state.hub.stats()
        payload["identity"] = request.app.state.identity.stats()
    return payload


@router.get("/api/ready")
def ready(request: Request) -> JSONResponse:
    """GET /api/ready — dependency detail, per DEPLOYMENT §6.

    Only chat's own database answers 503. An unreachable account service is
    ``degraded``: the pages that need a live session say so, already-connected sockets
    keep flowing, and dropping this instance for a peer outage would take working
    capacity down with it (§9.2).

    Publicly every check is a state word. The exception text that produced it — which quotes a
    peer's URL, or a driver naming a host, port and role — is carried in ``problems`` for an
    internal caller only, and logged either way.
    """
    operator = is_internal_caller(request)
    db = request.app.state.db.health()
    checks: dict[str, Any] = {
        "database": "ok" if db.get("ok") else "unreachable",
    }
    problems: dict[str, str] = {}
    if not db.get("ok"):
        problems["database"] = str(db.get("error") or "unreachable")
    status = "ready" if db.get("ok") else "not_ready"
    # The probe is the live answer and the breaker is the recent history: an open circuit
    # means every caller is being refused right now, which is what an operator needs here.
    breaker = request.app.state.identity.stats().get("breaker") or {}
    checks["identity_breaker"] = str(breaker.get("state") or "closed")
    try:
        request.app.state.identity.find_user_by_token(_PROBE_TOKEN)
        checks["identity"] = "ok"
    except IdentityError as exc:
        problems["identity"] = str(exc)
        checks["identity"] = "unreachable"
        if status == "ready":
            status = "degraded"
    if checks["identity_breaker"] == "open" and status == "ready":
        status = "degraded"
    content: dict[str, Any] = {
        "status": status,
        "service": request.app.state.config.service_name,
        "checks": checks,
        "uptime_s": round(time.monotonic() - _STARTED),
    }
    if operator and problems:
        content["problems"] = problems
    return JSONResponse(status_code=503 if status == "not_ready" else 200, content=content)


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
    """
    The caller is part of the lookup, not just a permission to make one: presence is only answered
    for somebody you already share a conversation with (ChatService.acquainted_with).
    """
    return chat_service(request).presence_for(user, user_id)


@router.get("/api/presence")
def presence_many(
    request: Request,
    ids: str = Query(default="", max_length=500),
    user: User = Depends(current_user),
) -> dict[str, Any]:
    wanted = [part for part in ids.split(",") if part.strip().isdigit()]
    return chat_service(request).presence_many(user, [int(p) for p in wanted])


def _now() -> str:
    return now_iso()


__all__ = ["router", "current_user"]
