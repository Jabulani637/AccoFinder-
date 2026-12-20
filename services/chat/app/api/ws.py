"""WebSocket surface: ``WS /ws`` — cookie-authenticated, envelope per CONTRACTS §3.

Handshake
---------
* ``cf_session`` cookie is validated exactly like REST (CONTRACTS §1, 60 s cache) — over
  HTTP against the account service, off the event loop.
* An invalid/missing session closes with code **4401** (after ``accept``, so the client
  actually receives a close frame rather than an opaque HTTP 403); an *unreachable* account
  service closes with **4503** plus an ``error`` frame (§1's friendly unavailable state).
* ``?conversations=1,2`` subscribes those threads immediately, which replays anything the
  user missed while offline (``chat.message.new`` + automatic ``delivered``).

Traffic
-------
client → server: ``chat.message.send``, ``chat.status.mark``, ``presence.ping``,
``conversations.subscribe``/``conversations.unsubscribe``, ``chat.typing``.
server → client: §3 envelopes — ``chat.message.new``, ``chat.message.status``,
``chat.typing``, plus the chat-service extensions ``chat.message.ack``, ``chat.presence``,
``presence.pong``, ``connection.ready`` and ``error``.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState

from app.core.errors import ApiError
from app.models.events import ClientFrame, KNOWN_CLIENT_TYPES, error_frame
from app.services.chat_hub import ChatHub, Connection

log = logging.getLogger("chat.ws")

router = APIRouter()

WS_CLOSE_UNAUTHORIZED = 4401
WS_CLOSE_NOT_VERIFIED = 4403
WS_CLOSE_IDENTITY_DOWN = 4503
WS_CLOSE_PROTOCOL = 1008


def _conversation_ids(websocket: WebSocket) -> list[int]:
    raw = websocket.query_params.get("conversations") or websocket.query_params.get("subscribe") or ""
    out: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if part.isdigit():
            out.append(int(part))
    return out


@router.websocket("/ws")
async def chat_socket(websocket: WebSocket) -> None:
    auth = websocket.app.state.auth
    hub: ChatHub = websocket.app.state.hub

    await websocket.accept()
    try:
        user = await auth.user_for_websocket(websocket)
    except ApiError as exc:  # account service down/misconfigured — §1 friendly state
        log.warning("ws identity lookup failed: %s %s", exc.code, exc.message)
        await websocket.send_text(error_frame(exc.message, code=exc.code).dumps())
        await websocket.close(code=WS_CLOSE_IDENTITY_DOWN, reason=exc.code)
        return
    if user is None:
        # No peer address: behind App Service's front end `client.host` is a rotating ARR machine
        # rather than the member (release report F11), so printing it names nobody and copies an
        # address into a log that outlives the handshake. The cookie it looked for is the useful half.
        log.info("ws rejected: no valid %s cookie", auth.config.cookie_name)
        await websocket.close(code=WS_CLOSE_UNAUTHORIZED, reason="authentication required")
        return

    conn: Connection | None = None
    try:
        auth.require_verified(user)
    except ApiError as exc:
        await websocket.send_text(error_frame(exc.message, code=exc.code).dumps())
        await websocket.close(code=WS_CLOSE_NOT_VERIFIED, reason=exc.code)
        return

    try:
        conn = await hub.add(websocket, user, _conversation_ids(websocket))
    except ApiError as exc:
        await websocket.send_text(error_frame(exc.message, code=exc.code).dumps())
        await websocket.close(code=WS_CLOSE_PROTOCOL, reason=exc.code)
        return

    try:
        while True:
            text = await websocket.receive_text()
            frame = ClientFrame.parse(text)
            if frame is None:
                await conn.send(error_frame("Frame must be a JSON object with a 'type'",
                                            code="malformed_frame"))
                continue
            if frame.type not in KNOWN_CLIENT_TYPES:
                await conn.send(error_frame(f"Unsupported frame type {frame.type!r}",
                                            code="unsupported_type"))
                continue
            await hub.handle_frame(conn, frame)
    except WebSocketDisconnect:
        pass
    except Exception as exc:  # pragma: no cover - transport-level failure
        log.warning("socket error user=%s: %s: %s", conn.user_id, type(exc).__name__, exc)
    finally:
        if conn is not None:
            await hub.remove(conn)
            if websocket.client_state is not WebSocketState.DISCONNECTED:
                try:
                    await websocket.close(code=1000)
                except Exception:  # pragma: no cover - already gone
                    pass


__all__ = ["router", "WS_CLOSE_UNAUTHORIZED", "WS_CLOSE_NOT_VERIFIED", "WS_CLOSE_IDENTITY_DOWN",
           "WS_CLOSE_PROTOCOL"]
