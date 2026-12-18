"""Internal (machine-to-machine) surface of the chat service — the offer-card injector.

A Node service (the landlord portal) posts an offer / offer-outcome card into an existing
chat thread so the other side sees it live. These routes are called over the internal
network, not by a browser, so they are guarded by the shared secret rather than a session
cookie — the house convention used by every other service:

    header ``X-Internal-Token`` compared **constant-time** against config key
    ``CF_INTERNAL_SECRET`` (``app.core.config.internal_secret`` already forces the value
    empty in production). Same shape as ``services/notify`` and ``services/payments``'
    ``InternalAuth``; the route/status contract, however, follows this service's spec:

    * missing or wrong token   → 401 (never 403: the caller is written against 401)
    * unconfigured secret      → 401 (an empty secret can match nothing; refuse, don't accept)

Anti-forgery guard (brief §7 "moderate negotiation messages", light-touch): the caller may
only post as a user who is genuinely in the thread. ``sender_id ∈ participant_ids`` plus the
thread-existence check make that so — ``find_between`` matches a conversation whose member
set equals ``participant_ids`` exactly, so a valid ``sender_id`` is by construction a member.
No new moderation system is introduced; oversized payloads are rejected outright.
"""

from __future__ import annotations

import json
import logging
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app.core.errors import AuthError, NotFoundError, UnprocessableError
from app.core.internal import is_internal_caller
from app.models.chat import unique_ints
from app.services.chat_hub import ChatHub

log = logging.getLogger("chat.internal")

router = APIRouter(tags=["chat-internal"])

#: Kinds the internal route may inject. Prose (``text``) arrives over the WebSocket, never
#: here, so the card surface is deliberately narrower than the DB CHECK.
CARD_KINDS: frozenset[str] = frozenset({"offer", "offer_outcome"})

#: Same ceiling the WebSocket send path enforces on message body text.
MAX_BODY_CHARS = 4000

#: A payload is an offer snapshot (≤ a dozen small fields); anything larger is a mistake or a
#: stowaway, so refuse it rather than writing a multi-megabyte JSONB blob into the thread.
MAX_PAYLOAD_BYTES = 16 * 1024

#: Whole-request ceiling, checked BEFORE the body is buffered: the prose fields are bounded in
#: characters (≤4 bytes each), the payload at 16 KiB, and the ids are several integers. Anything
#: past this is refused from its Content-Length, or as soon as the stream crosses it.
MAX_REQUEST_BYTES = 32 * 1024


async def _read_capped(request: Request, limit: int = MAX_REQUEST_BYTES) -> bytes:
    """Read the request body with a hard ceiling, never buffering an oversized one.

    ``await request.body()`` reads whatever the peer sends before any of our size checks can
    run, so a machine caller (or a forged token) could make the service hold an arbitrarily
    large body. The declared length is refused up front; a chunked body without one is
    stopped mid-stream as soon as it crosses the ceiling.
    """
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > limit:
        raise UnprocessableError(
            f"request body exceeds {limit} bytes", code="request_too_large")
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > limit:
            raise UnprocessableError(
                f"request body exceeds {limit} bytes", code="request_too_large")
        chunks.append(chunk)
    return b"".join(chunks)


# --------------------------------------------------------------------- internal guard
def require_internal_token(request: Request) -> None:
    """401 unless ``X-Internal-Token`` matches the shared secret (constant time)."""
    expected = request.app.state.config.internal_secret
    # Refusing when the secret is unset beats accepting anything — in production the config
    # value is forced empty, which locks this endpoint rather than leaving it open.
    if not expected:
        log.error("CF_INTERNAL_SECRET is empty — internal API locked")
        raise AuthError("Internal API is not configured", code="internal_token_unconfigured")
    # The same comparison the probes use to decide how much to reveal (app/core/internal.py), so
    # the two can never disagree about what a valid caller is.
    if not is_internal_caller(request):
        log.warning("rejected internal call %s %s (bad or missing X-Internal-Token)",
                    request.method, request.url.path)
        raise AuthError("Internal API: send a valid X-Internal-Token header")


# ----------------------------------------------------------------------- field parsing
def _require_int(data: dict[str, Any], key: str) -> int:
    value = data.get(key)
    if isinstance(value, bool) or not isinstance(value, int):
        raise UnprocessableError(f"{key} is required and must be an integer", code="invalid_message")
    return value


def _require_positive_int(data: dict[str, Any], key: str) -> int:
    value = _require_int(data, key)
    if value <= 0:
        raise UnprocessableError(f"{key} must be a positive integer", code="invalid_message")
    return value


def _require_participant_ids(data: dict[str, Any]) -> list[int]:
    raw = data.get("participant_ids")
    if not isinstance(raw, list) or not raw:
        raise UnprocessableError("participant_ids must be a non-empty array", code="invalid_message")
    if any(isinstance(item, bool) or not isinstance(item, int) or item <= 0 for item in raw):
        raise UnprocessableError("participant_ids must be positive integers", code="invalid_message")
    ids = unique_ints(raw)
    if len(ids) < 2:
        raise UnprocessableError("participant_ids must contain at least two distinct ids",
                                 code="invalid_message")
    return ids


def _require_body(data: dict[str, Any]) -> str:
    body = data.get("body")
    if not isinstance(body, str) or not body.strip():
        raise UnprocessableError("body must be a non-empty string", code="invalid_message")
    if len(body) > MAX_BODY_CHARS:
        raise UnprocessableError(f"body exceeds {MAX_BODY_CHARS} characters", code="message_too_long")
    return body


def _require_kind(data: dict[str, Any]) -> str:
    kind = data.get("kind")
    if not isinstance(kind, str) or kind not in CARD_KINDS:
        raise UnprocessableError(f"kind must be one of {sorted(CARD_KINDS)}", code="invalid_message")
    return kind


def _require_payload(data: dict[str, Any]) -> dict[str, Any]:
    payload = data.get("payload")
    if payload is None:
        return {}
    if not isinstance(payload, dict):
        raise UnprocessableError("payload must be an object", code="invalid_message")
    try:
        size = len(json.dumps(payload))
    except (TypeError, ValueError):
        raise UnprocessableError("payload must be JSON-serialisable", code="invalid_message") from None
    if size > MAX_PAYLOAD_BYTES:
        raise UnprocessableError(f"payload exceeds {MAX_PAYLOAD_BYTES} bytes", code="payload_too_large")
    return payload


# ---------------------------------------------------------------------------- route
@router.post("/internal/messages", status_code=201)
async def post_internal_message(request: Request) -> JSONResponse:
    """Inject an offer card into an existing thread (see module docstring for the contract)."""
    require_internal_token(request)

    try:
        raw = await _read_capped(request)
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise UnprocessableError("body must be valid JSON", code="invalid_message") from None
    if not isinstance(data, dict):
        raise UnprocessableError("body must be a JSON object", code="invalid_message")

    listing_id = _require_positive_int(data, "listing_id")
    participant_ids = _require_participant_ids(data)
    sender_id = _require_int(data, "sender_id")
    kind = _require_kind(data)
    body = _require_body(data)
    payload = _require_payload(data)

    if sender_id not in participant_ids:
        raise UnprocessableError("sender_id must be one of participant_ids", code="not_a_participant")

    conversations = request.app.state.conversations
    hub: ChatHub = request.app.state.hub

    conversation = await run_in_threadpool(conversations.find_between, listing_id, participant_ids)
    if conversation is None:
        # The caller treats this as best-effort and must not fail its own transaction.
        raise NotFoundError("No conversation for that listing and participant pair",
                            code="conversation_not_found")

    message = await hub.inject_message(conversation.id, sender_id, body, kind, payload)
    return JSONResponse(
        status_code=201,
        content={"message": {"id": message.id, "conversation_id": message.conversation_id,
                             "seq": message.seq, "kind": message.kind}},
    )


# --------------------------------------------------------------------- a building's room
@router.post("/internal/community")
async def join_community(request: Request) -> JSONResponse:
    """Create-or-find one accommodation's residents' room and put a member in it.

    Called by ``services/web`` when a member confirms an acceptance: web holds the fact (an accepted
    application whose member has answered), this service holds the rows, and the pair never crosses. The
    write is idempotent — `ensure_community` is an upsert against the partial unique index — because the
    page that shows the room re-drives the join on every read until chat answers, and a member must not end
    up in two rooms or in a room twice.

    Body ``{listing_id, user_id}``; both must name a real row here, because a room for a listing that does
    not exist is a dead end and a participant who does not exist is a hole in the member list.
    """
    require_internal_token(request)

    try:
        raw = await _read_capped(request)
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise UnprocessableError("body must be valid JSON", code="invalid_message") from None
    if not isinstance(data, dict):
        raise UnprocessableError("body must be a JSON object", code="invalid_message")

    listing_id = _require_positive_int(data, "listing_id")
    user_id = _require_positive_int(data, "user_id")

    conversations = request.app.state.conversations
    listing = await run_in_threadpool(conversations.listing, listing_id)
    if listing is None:
        raise NotFoundError(f"Listing {listing_id} does not exist", code="listing_not_found")
    identity = request.app.state.identity
    if identity is not None and identity.find_user(user_id) is None:
        raise NotFoundError(f"User {user_id} does not exist", code="user_not_found")

    # The landlord joins the room at its opening, not on their own confirmation: they have no application to
    # accept, and a residents' room whose only member is the one resident who just moved in answers nothing.
    # `ensure_community` upserts, so this costs one no-op per repeat visit rather than a second row.
    owner = listing.get("landlord_id")
    conversation, added = await run_in_threadpool(
        conversations.ensure_community, listing_id, user_id,
        [int(owner)] if owner else (),
    )
    conversation.listing = listing
    log.info("user %s joined community room %s (listing=%s, added=%s)",
             user_id, conversation.id, listing_id, added)
    return JSONResponse(status_code=201 if added else 200, content={
        "conversation": {
            "id": conversation.id,
            "kind": conversation.kind,
            "listing_id": conversation.listing_id,
            "member_count": len(conversation.participants),
            "added": added,
        },
    })


@router.get("/internal/community")
async def list_community(request: Request) -> JSONResponse:
    """The residents' rooms one member belongs to — the reader `/community` needs.

    Deliberately not the messages: a page of posts is chat's own screen to render (it has the live socket,
    the read marks and the sender names), so web gets the room ids and hands the reader over. Listing the
    rooms here rather than reading `chat.*` from web is the point of the route — one service writes those
    tables, and this is the only door.
    """
    require_internal_token(request)
    raw = request.query_params.get("user_id", "")
    try:
        user_id = int(raw)
    except (TypeError, ValueError):
        raise UnprocessableError("user_id must be an integer", code="invalid_query") from None
    if user_id <= 0:
        raise UnprocessableError("user_id must be a positive integer", code="invalid_query")

    conversations = request.app.state.conversations
    mine = await run_in_threadpool(conversations.conversations_of, user_id)
    rooms = [c for c in mine if c.kind == "community"]
    listings = await run_in_threadpool(conversations.listings, (c.listing_id for c in rooms))
    for room in rooms:
        room.listing = listings.get(room.listing_id) if room.listing_id else None
    return JSONResponse(status_code=200, content={
        "conversations": [
            {
                "id": room.id,
                "listing_id": room.listing_id,
                "kind": room.kind,
                "last_seq": room.last_seq,
                "created_at": room.created_at,
                "member_count": len(room.participants),
                "display_name": room.display_name(user_id),
                "listing": room.listing,
            }
            for room in rooms
        ],
        "count": len(rooms),
    })


__all__ = ["router", "require_internal_token", "CARD_KINDS", "MAX_BODY_CHARS", "MAX_PAYLOAD_BYTES"]
