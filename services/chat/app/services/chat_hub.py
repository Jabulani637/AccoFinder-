"""ChatHub: the in-process realtime registry (sockets, subscriptions, fan-out).

Responsibilities (ARCHITECTURE §5):

* keep ``{user_id: set[WebSocket]}`` plus per-socket conversation subscriptions;
* mirror online state into ``chat.presence`` on connect/disconnect and broadcast
  ``chat.presence`` to everyone sharing a conversation with the user;
* persist outbound messages with atomic ``seq`` allocation, acknowledge the sender and
  fan out ``chat.message.new`` (CONTRACTS §3.1) to subscribed participants;
* replay stored-but-undelivered messages on subscribe and move them to ``delivered``;
* apply recipient-driven ``chat.status.mark`` frames and echo ``chat.message.status``
  (§3.2) to the conversation;
* hold each member to a typing rate on ``chat.message.send`` — see :meth:`_take_send_slot`.

Database work is synchronous (psycopg3), so every repo call here runs through
``run_in_threadpool`` to keep the event loop free for other sockets.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from math import ceil
from typing import Any, Deque, Iterable, Sequence

from fastapi import WebSocket
from starlette.concurrency import run_in_threadpool

from app.core.config import Config
from app.core.errors import ApiError, ValidationError
from app.models.chat import VALID_STATUSES, Message, Presence, User, now_iso
from app.models.events import (
    CHAT_MESSAGE_ACK,
    CHAT_MESSAGE_NEW,
    CHAT_MESSAGE_STATUS,
    CHAT_PRESENCE,
    CHAT_TYPING,
    CLIENT_PING,
    CLIENT_SEND,
    CLIENT_STATUS_MARK,
    CLIENT_SUBSCRIBE,
    CLIENT_UNSUBSCRIBE,
    CONNECTION_READY,
    ClientFrame,
    Envelope,
    MAX_BODY_CHARS,
    PRESENCE_PONG,
    error_frame,
)
from app.repositories.conversation_repo import ConversationRepository
from app.repositories.message_repo import MessageRepository
from app.repositories.presence_repo import PresenceRepository
from app.services.auth import AuthService

log = logging.getLogger("chat.hub")


@dataclass
class Connection:
    """One authenticated socket and the conversations it subscribed to."""

    ws: WebSocket
    user: User
    conversations: set[int] = field(default_factory=set)
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])

    @property
    def user_id(self) -> int:
        return self.user.id

    async def send(self, envelope: Envelope) -> bool:
        try:
            await self.ws.send_text(envelope.dumps())
            return True
        except Exception as exc:  # client vanished mid-write
            log.debug("socket %s (user %s) write failed: %s", self.id, self.user_id, exc)
            return False


class ChatHub:
    """Registry + fan-out engine. One instance per process, owned by ``app.state``."""

    def __init__(self, config: Config, auth: AuthService, conversations: ConversationRepository,
                 messages: MessageRepository, presence: PresenceRepository) -> None:
        self.config = config
        self.auth = auth
        self.conversations = conversations
        self.messages = messages
        self.presence = presence
        #: CONVENTIONS: primary registry shape required by the brief.
        self.sockets: dict[int, set[WebSocket]] = {}
        self.connections: dict[WebSocket, Connection] = {}
        #: Send timestamps per member, for the flood guard. See :meth:`_take_send_slot`.
        self._send_stamps: dict[int, Deque[float]] = {}

    # ------------------------------------------------------------------ flood guard
    def _take_send_slot(self, user_id: int) -> float:
        """Charge this member one message, or answer with the seconds they must wait.

        ``0.0`` means the message goes through. Anything above it means the window is full and the
        caller is refused before a single row is read.

        Three choices in here are the point of the method, so they are recorded rather than assumed:

        * keyed by **member**, not by socket. Two tabs, or a phone and a laptop, are one person
          sending at one rate — a per-socket limit is a limit you can multiply by opening tabs.
        * kept across a disconnect. Popping the window when the last socket closes would make
          "close the tab, open the tab" part of the flood, and the reconnect only has to re-present
          a cookie the attacker already holds.
        * in this process's memory, with no table. A restart clears it, which is the honest ceiling
          for a service that runs on one small App Service plan; it is a spam guard, not a
          distributed quota, and it is not claimed as one.

        Entries are rebuilt from the live tail on every call, so a member who went quiet holds nothing
        worth counting; past 512 members in one window the idle keys are swept, which is the same
        ceiling the seeker desk puts on its budget table.
        """
        window = self.config.send_window_seconds
        limit = self.config.send_limit
        at = time.monotonic()
        stamps = deque(stamp for stamp in self._send_stamps.get(user_id, ()) if at - stamp < window)
        if len(stamps) >= limit:
            wait = window - (at - stamps[0])
            log.info("send window full user=%s waiting=%.1fs", user_id, wait)
            self._send_stamps[user_id] = stamps
            self._sweep_send_stamps(at, window)
            return max(0.1, round(wait, 1))
        stamps.append(at)
        self._send_stamps[user_id] = stamps
        self._sweep_send_stamps(at, window)
        return 0.0

    def _sweep_send_stamps(self, at: float, window: float) -> None:
        """Drop members that have not sent inside the window, once there are enough to notice."""
        if len(self._send_stamps) < 512:
            return
        for user_id, stamps in list(self._send_stamps.items()):
            if not stamps or at - stamps[-1] >= window:
                self._send_stamps.pop(user_id, None)

    # ----------------------------------------------------------------- registry
    def is_online(self, user_id: int) -> bool:
        return bool(self.sockets.get(int(user_id)))

    def online_user_ids(self) -> list[int]:
        return sorted(uid for uid, conns in self.sockets.items() if conns)

    def connection_count(self) -> int:
        return len(self.connections)

    def stats(self) -> dict[str, Any]:
        return {
            "connections": len(self.connections),
            "online_users": len(self.online_user_ids()),
            "send_windows": len(self._send_stamps),
            "identity_cache": self.auth.cache_size(),
            "identity_cache_hits": self.auth.hits,
            "identity_cache_misses": self.auth.misses,
        }

    def _connections_for(self, user_ids: Iterable[int]) -> list[Connection]:
        out: list[Connection] = []
        for user_id in {int(u) for u in user_ids}:
            for ws in list(self.sockets.get(user_id, ())):
                conn = self.connections.get(ws)
                if conn is not None:
                    out.append(conn)
        return out

    async def _send_many(self, conns: Sequence[Connection], envelope: Envelope) -> int:
        if not conns:
            return 0
        results = await asyncio.gather(*(c.send(envelope) for c in conns), return_exceptions=True)
        return sum(1 for r in results if r is True)

    async def broadcast_to_conversation(self, conversation_id: int, envelope: Envelope,
                                        exclude: Connection | None = None,
                                        require_subscription: bool = True) -> int:
        """Send to every connected participant (optionally only subscribed ones)."""
        member_ids = await run_in_threadpool(self.conversations.member_ids, conversation_id)
        conns = [
            c for c in self._connections_for(member_ids)
            if c is not exclude and (not require_subscription or conversation_id in c.conversations)
        ]
        return await self._send_many(conns, envelope)

    # ---------------------------------------------------------------- lifecycle
    async def add(self, websocket: WebSocket, user: User, conversation_ids: Iterable[int] = ()) -> Connection:
        conn = Connection(ws=websocket, user=user)
        self.connections.setdefault(websocket, conn)
        self.sockets.setdefault(user.id, set()).add(websocket)
        # The member's name is deliberately not logged here. This line is written once per socket and ends
        # up in the platform's log stream, where it is readable by whoever holds the deployment slot rather
        # than by anyone who needs to know who that person is; the id is enough to follow a session.
        log.info("socket %s open user=%s total=%s", conn.id, user.id, len(self.connections))
        presence = await run_in_threadpool(self.presence.connect, user.id)
        peers = await run_in_threadpool(self.conversations.peers_of, user.id)
        await self._broadcast_presence(conn, presence, peers=peers)
        await self.subscribe(conn, conversation_ids, replay=True)
        ready = Envelope(
            type=CONNECTION_READY,
            actor=str(user.id),
            payload={
                "user_id": user.id,
                "subscribed": sorted(conn.conversations),
                "peers_online": [peer for peer in peers if self.is_online(peer)],
                "presence": presence.to_dict(),
                "server_time": now_iso(),
            },
        )
        await conn.send(ready)
        return conn

    async def remove(self, conn: Connection) -> None:
        self.connections.pop(conn.ws, None)
        conns = self.sockets.get(conn.user_id)
        if conns is not None:
            conns.discard(conn.ws)
            if not conns:
                self.sockets.pop(conn.user_id, None)
        log.info("socket %s closed user=%s total=%s", conn.id, conn.user_id, len(self.connections))
        presence = await run_in_threadpool(self.presence.disconnect, conn.user_id)
        if not self.is_online(conn.user_id):
            await self._broadcast_presence(conn, presence)

    async def _broadcast_presence(self, conn: Connection, presence: Presence,
                                  peers: list[int] | None = None) -> None:
        """Notify peers only when the *user's* online flag actually flipped."""
        if presence.was_online == presence.online:
            return
        if peers is None:
            peers = await run_in_threadpool(self.conversations.peers_of, conn.user_id)
        audience = [c for c in self._connections_for(peers) if c is not conn]
        envelope = Envelope(
            type=CHAT_PRESENCE,
            actor=str(conn.user_id),
            payload={"user_id": conn.user_id, "online": presence.online},
        )
        await self._send_many(audience, envelope)
        log.debug("presence user=%s online=%s -> %s peers", conn.user_id, presence.online, len(audience))

    # ------------------------------------------------------------ subscriptions
    async def subscribe(self, conn: Connection, conversation_ids: Iterable[int], replay: bool = True) -> list[int]:
        requested = {int(i) for i in conversation_ids if str(i).strip().isdigit()}
        if not requested:
            return []
        allowed = set(await run_in_threadpool(
            self.conversations.conversations_for_participant, conn.user_id, sorted(requested)))
        denied = requested - allowed
        if denied:
            await conn.send(error_frame(
                f"Not a member of conversation(s): {sorted(denied)}", code="not_a_member"))
        conn.conversations |= allowed
        if replay:
            for conversation_id in sorted(allowed):
                await self.replay(conn, conversation_id)
        return sorted(allowed)

    async def unsubscribe(self, conn: Connection, conversation_ids: Iterable[int]) -> None:
        conn.conversations -= {int(i) for i in conversation_ids}

    async def replay(self, conn: Connection, conversation_id: int) -> int:
        """Deliver stored messages the recipient never saw, then mark them delivered."""
        stored: list[Message] = await run_in_threadpool(
            self.messages.undelivered, conversation_id, conn.user_id)
        delivered: list[Message] = []
        for message in stored:
            if not await conn.send(Envelope(type=CHAT_MESSAGE_NEW, actor=str(message.sender_id),
                                            payload=message.to_new_payload())):
                return len(delivered)
            moved: Message | None = await run_in_threadpool(self.messages.mark_delivered, message.id)
            if moved is not None:
                delivered.append(moved)
        if delivered:
            await asyncio.gather(*(self._broadcast_status(m) for m in delivered))
            log.info("replayed %s undelivered message(s) of %s to user=%s",
                     len(delivered), conversation_id, conn.user_id)
        return len(delivered)

    # ---------------------------------------------------------------- client frames
    async def handle_frame(self, conn: Connection, frame: ClientFrame) -> None:
        try:
            await self._dispatch(conn, frame)
        except ApiError as exc:
            await conn.send(error_frame(exc.message, code=exc.code, ref=frame.get("client_ref")))

    async def _dispatch(self, conn: Connection, frame: ClientFrame) -> None:
        if frame.type == CLIENT_SEND:
            await self.handle_send(conn, frame)
        elif frame.type == CLIENT_STATUS_MARK:
            await self.handle_status_mark(conn, frame)
        elif frame.type == CLIENT_PING:
            await self.handle_ping(conn)
        elif frame.type == CLIENT_SUBSCRIBE:
            await self.subscribe(conn, _id_list(frame))
        elif frame.type == CLIENT_UNSUBSCRIBE:
            await self.unsubscribe(conn, _id_list(frame))
        elif frame.type == CHAT_TYPING:
            await self.handle_typing(conn, frame)
        else:
            await conn.send(error_frame(f"Unsupported frame type {frame.type!r}", code="unsupported_type"))

    async def handle_send(self, conn: Connection, frame: ClientFrame) -> None:
        conversation_id = _positive_int(frame.get("conversation_id"), "conversation_id")
        body = frame.get("body")
        client_ref = frame.get("client_ref")
        if not isinstance(body, str) or not body.strip():
            await conn.send(error_frame("body must be a non-empty string", code="invalid_body", ref=client_ref))
            return
        if len(body) > MAX_BODY_CHARS:
            await conn.send(error_frame(
                f"body exceeds {MAX_BODY_CHARS} characters", code="body_too_long", ref=client_ref))
            return
        wait = self._take_send_slot(conn.user_id)
        if wait:
            # Refused before the membership read and before the insert: the point of a flood guard is
            # that a flood costs no database work. The frame carries the client_ref, so the sender's
            # own page can settle the bubble it had already drawn.
            seconds = ceil(wait)
            await conn.send(error_frame(
                f"You are sending too quickly — try again in {seconds} second{'s' if seconds != 1 else ''}.",
                code="rate_limited", ref=client_ref))
            return
        if not await run_in_threadpool(self.conversations.is_member, conversation_id, conn.user_id):
            await conn.send(error_frame(
                "You are not a participant of this conversation",
                code="not_a_member", ref=client_ref))
            return
        try:
            message, created = await run_in_threadpool(
                self.messages.create_idempotent, conversation_id, conn.user_id, body.strip(),
                "text", None, client_ref if isinstance(client_ref, str) else None)
        except ApiError as exc:
            await conn.send(error_frame(exc.message, code=exc.code, ref=client_ref))
            return

        # 1) ack the sender (echo + client_ref so the UI can settle its optimistic bubble).
        #    A retry after a lost ack lands here with the ORIGINAL message: same id, same seq,
        #    and no second fan-out — the first send already reached the other side.
        await conn.send(Envelope(
            type=CHAT_MESSAGE_ACK,
            actor=str(conn.user_id),
            payload={
                "client_ref": client_ref,
                "message_id": message.id,
                "seq": message.seq,
                "conversation_id": message.conversation_id,
                "status": message.status,
                "created_at": message.created_at,
                "body": message.body,
            },
        ))
        if not created:
            log.info("duplicate send conv=%s user=%s client_ref=%s -> message %s",
                     conversation_id, conn.user_id, client_ref, message.id)
            return
        # 2) fan out to the other participants that are subscribed (§3.1)
        sent_to = await self.broadcast_to_conversation(
            conversation_id,
            Envelope(type=CHAT_MESSAGE_NEW, actor=str(message.sender_id), payload=message.to_new_payload()),
            exclude=conn,
        )
        log.info("message %s seq=%s conv=%s from user=%s fanned out to %s socket(s)",
                 message.id, message.seq, conversation_id, conn.user_id, sent_to)

    async def inject_message(self, conversation_id: int, sender_id: int, body: str,
                             kind: str, payload: dict[str, Any] | None = None) -> Message:
        """Persist a server-injected card (``/internal/messages``) and fan it out live.

        Same path as :meth:`handle_send` minus the socket ack: ``messages.create`` allocates
        ``seq`` off ``conversation.last_seq`` inside one transaction (a card is a message, so
        unread counts stay correct), then ``chat.message.new`` is broadcast to the thread's
        connected participants so the card renders live, not on next reload.
        ``require_subscription=False`` reaches a member whose socket is open but has not
        issued ``conversations.subscribe`` yet — a card must not be silently missed.
        """
        message: Message = await run_in_threadpool(
            self.messages.create, conversation_id, sender_id, body, kind, payload or {})
        sent_to = await self.broadcast_to_conversation(
            conversation_id,
            Envelope(type=CHAT_MESSAGE_NEW, actor=str(sender_id), payload=message.to_new_payload()),
            require_subscription=False,
        )
        log.info("injected %s message %s seq=%s conv=%s from user=%s fanned out to %s socket(s)",
                 kind, message.id, message.seq, conversation_id, sender_id, sent_to)
        return message

    async def handle_status_mark(self, conn: Connection, frame: ClientFrame) -> None:
        message_id = frame.get("message_id")
        status = frame.get("status")
        if not isinstance(message_id, str) or not isinstance(status, str) or status not in VALID_STATUSES \
                or status == "sent":
            await conn.send(error_frame(
                "chat.status.mark needs {message_id, status: delivered|read}", code="invalid_status"))
            return
        if not _looks_like_uuid(message_id):
            await conn.send(error_frame("message_id must be a UUID", code="invalid_message_id"))
            return
        # Only recipients may move state; anything else is silently ignored (§ task spec).
        updated: Message | None = await run_in_threadpool(self.messages.advance, message_id, conn.user_id, status)
        if updated is None:
            log.debug("ignored status mark %s by non-recipient user=%s", message_id, conn.user_id)
            return
        await self._broadcast_status(updated)

    async def _broadcast_status(self, message: Message) -> None:
        """§3.2 frame to every connected participant — the sender sees its own ticks update."""
        await self.broadcast_to_conversation(
            message.conversation_id,
            Envelope(type=CHAT_MESSAGE_STATUS, actor=str(message.sender_id),
                     payload=message.to_status_payload()),
            require_subscription=False,
        )

    async def handle_ping(self, conn: Connection) -> None:
        presence: Presence = await run_in_threadpool(self.presence.heartbeat, conn.user_id)
        peers = await run_in_threadpool(self.conversations.peers_of, conn.user_id)
        await self._send_many(
            [c for c in self._connections_for(peers) if c is not conn],
            Envelope(type=CHAT_PRESENCE, actor=str(conn.user_id),
                     payload={"user_id": conn.user_id, "online": True}),
        )
        await conn.send(Envelope(type=PRESENCE_PONG, actor=str(conn.user_id),
                                payload=presence.to_dict()))

    async def handle_typing(self, conn: Connection, frame: ClientFrame) -> None:
        conversation_id = _positive_int(frame.get("conversation_id"), "conversation_id")
        if not await run_in_threadpool(self.conversations.is_member, conversation_id, conn.user_id):
            return
        await self.broadcast_to_conversation(
            conversation_id,
            Envelope(type=CHAT_TYPING, actor=str(conn.user_id),
                     payload={"conversation_id": conversation_id, "user_id": conn.user_id,
                              "typing": bool(frame.get("typing", True))}),
            exclude=conn,
        )

    # ------------------------------------------------------------------ helpers
    async def reset_presence_on_startup(self) -> int:
        """Clear rows left by a process that is gone — not the ones a live replica still owns.

        Sockets heartbeat every 25 s, so a row touched within ``CF_PRESENCE_RESET_MINUTES``
        (default 5) may belong to another replica and is left alone; a crashed process's rows
        have aged past it. ``0`` skips the sweep entirely.
        """
        minutes = self.config.presence_reset_minutes
        if minutes <= 0:
            log.info("presence reset: disabled (CF_PRESENCE_RESET_MINUTES=0)")
            return 0
        rows = await run_in_threadpool(self.presence.reset_stale, minutes)
        log.info("presence reset: %s stale row(s) forced offline on startup (older than %s min)",
                 rows, minutes)
        return rows


def _positive_int(value: Any, field_name: str) -> int:
    try:
        ivalue = int(value)
    except (TypeError, ValueError):
        raise ValidationError(f"{field_name} must be an integer") from None
    if ivalue <= 0:
        raise ValidationError(f"{field_name} must be a positive integer")
    return ivalue


def _id_list(frame: ClientFrame) -> list[int]:
    raw = frame.get("conversation_ids") or frame.get("conversation_id") or frame.get("ids") or []
    if isinstance(raw, (str, int)):
        raw = [raw]
    out: list[int] = []
    for item in raw if isinstance(raw, list) else []:
        try:
            out.append(int(item))
        except (TypeError, ValueError):
            continue
    return out


def _looks_like_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
    except (ValueError, AttributeError, TypeError):
        return False
    return True


__all__ = ["ChatHub", "Connection"]
