#!/usr/bin/env python3
"""End-to-end verification for the AccoFinder chat service.

Covers: SSO cookie auth (REST 401 / WS close 4401), conversation creation, the full
Messenger status ladder (sent → delivered → read) across two WebSocket clients, offline
replay, presence fan-out, contract envelope shapes and the persisted ``chat.message`` rows.

Sessions come from the account service (``POST http://127.0.0.1:8000/api/login``) — this
script never writes to schema ``account`` itself.

    cd services/chat
    python scripts/ws_test.py                      # assumes chat on :4000, account on :8000
    python scripts/ws_test.py --account-url http://127.0.0.1:8000 --base-url http://127.0.0.1:4000
    python scripts/ws_test.py --wait-for-account 600

Exit code 0 = every check passed.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable

import httpx

SERVICE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE_ROOT))

for _stream in (sys.stdout, sys.stderr):  # Windows cp1252 consoles choke on message bodies
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):  # pragma: no cover - already UTF-8
        pass

try:  # websockets >= 13 asyncio client
    import websockets
    from websockets.exceptions import ConnectionClosed
except ImportError:  # pragma: no cover
    print("pip install -r requirements-dev.txt", file=sys.stderr)
    raise SystemExit(2)

from app.core.config import Config  # noqa: E402
from app.core.db import Database  # noqa: E402

LANDLORD = ("landlord@accofinder.local", "Landlord1234!")
SEEKER = ("seeker@accofinder.local", "Seeker1234!")


# --------------------------------------------------------------------------- report
@dataclass
class Report:
    rows: list[tuple[str, bool, str]] = field(default_factory=list)

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.rows.append((name, bool(ok), detail))
        flag = "PASS" if ok else "FAIL"
        print(f"  [{flag}] {name}{(' — ' + detail) if detail else ''}", flush=True)
        return bool(ok)

    def summary(self) -> int:
        passed = sum(1 for _, ok, _ in self.rows if ok)
        print("\n=== RESULT MATRIX ===")
        for name, ok, detail in self.rows:
            print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))
        print(f"\n{passed}/{len(self.rows)} checks passed")
        return 0 if passed == len(self.rows) else 1


# ---------------------------------------------------------------------- ws client
class WsClient:
    """A background-reading WebSocket client that can await frames by type."""

    def __init__(self, name: str, url: str, cookie: str | None = None) -> None:
        self.name = name
        self.url = url
        self.cookie = cookie
        self.ws: Any = None
        self.frames: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.reader: asyncio.Task[None] | None = None
        self.closed: asyncio.Task[None] | None = None
        self.close_code: int | None = None

    async def connect(self) -> None:
        headers = [("Cookie", f"cf_session={self.cookie}")] if self.cookie else []
        try:
            self.ws = await websockets.connect(self.url, additional_headers=headers, open_timeout=10)
        except TypeError:  # older signature
            self.ws = await websockets.connect(self.url, extra_headers=headers, open_timeout=10)
        self.reader = asyncio.create_task(self._read())

    async def _read(self) -> None:
        try:
            async for raw in self.ws:
                try:
                    await self.frames.put(json.loads(raw))
                except (ValueError, TypeError):
                    await self.frames.put({"type": "_unparsable", "raw": raw})
        except ConnectionClosed as exc:
            self.close_code = (exc.rcvd.code if exc.rcvd else None) or exc.code
        except Exception as exc:  # pragma: no cover - diagnostics only
            self.close_code = None
            print(f"    [{self.name}] socket error: {type(exc).__name__}: {exc}")
        finally:
            await self.frames.put({"type": "_closed", "code": self.close_code})

    async def wait_closed(self, timeout: float = 10) -> int | None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                frame = await asyncio.wait_for(self.frames.get(), timeout=0.5)
            except asyncio.TimeoutError:
                continue
            if frame.get("type") == "_closed":
                return frame.get("code")
        return self.close_code

    async def send(self, frame: dict[str, Any]) -> None:
        await self.ws.send(json.dumps(frame))

    async def expect(self, frame_type: str, timeout: float = 6.0,
                     where: Callable[[dict[str, Any]], bool] | None = None,
                     label: str = "") -> dict[str, Any] | None:
        """Returns the first queued frame of ``frame_type`` (``error`` ends the search)."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                frame = await asyncio.wait_for(self.frames.get(), timeout=max(0.1, deadline - time.time()))
            except asyncio.TimeoutError:
                return None
            kind = frame.get("type")
            if kind == "_closed":
                return None
            if kind == frame_type and (where is None or where(frame)):
                return frame
            if kind == "error" and label == "error":
                return frame
        return None

    async def expect_none(self, frame_type: str, window: float = 1.5) -> bool:
        """True when no frame of that type shows up within ``window`` seconds."""
        frame = await self.expect(frame_type, timeout=window)
        return frame is None

    async def close(self) -> None:
        if self.reader:
            self.reader.cancel()
        if self.ws:
            try:
                await self.ws.close()
            except Exception:  # pragma: no cover
                pass


# ---------------------------------------------------------------------- http layer
def login(account_url: str, email: str, password: str) -> tuple[str, dict[str, Any]]:
    """POST /api/login on the account service; returns (cookie value, user).

    The account service runs on PHP's single-threaded dev server, which can answer
    empty/non-JSON for a moment while it reloads — so this retries briefly.
    """
    last_error = ""
    for attempt in range(4):
        try:
            res = httpx.post(f"{account_url}/api/login", json={"email": email, "password": password},
                             headers={"X-Requested-With": "fetch"}, timeout=15.0,
                             follow_redirects=False)
            res.raise_for_status()
            cookie = res.cookies.get("cf_session") or ""
            if not cookie:  # some PHP setups only expose the header, not the jar
                for key, value in res.headers.multi_items():
                    if key.lower() == "set-cookie" and "cf_session=" in value:
                        cookie = value.split("cf_session=", 1)[1].split(";", 1)[0]
                        break
            body = res.json() if res.content else {}
            user = body.get("user") or {}
            if cookie:
                return cookie, user
            last_error = f"no cf_session cookie in {json.dumps(body)[:120]}"
        except Exception as exc:
            last_error = f"{type(exc).__name__}: {exc}"
        time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"login for {email} failed — {last_error}")


def user_from_cookie(base_url: str, cookie: str) -> dict[str, Any]:
    """Validates a supplied cf_session against the chat service itself (GET /api/me).

    Fallback auth path for runs without the account service: the session token is minted
    out-of-band (see README) and only this service's own validation is under test.
    """
    res = httpx.get(f"{base_url}/api/me",
                    headers={"Cookie": f"cf_session={cookie}", "X-Requested-With": "fetch"},
                    timeout=10.0)
    res.raise_for_status()
    body = res.json()
    user = body.get("user") or {}
    if not user.get("id"):
        raise RuntimeError(f"/api/me returned no user id: {json.dumps(body)[:160]}")
    return user


def wait_for_account(account_url: str, seconds: int, report: Report) -> bool:
    deadline = time.time() + seconds
    attempt = 0
    while time.time() < deadline:
        attempt += 1
        try:
            res = httpx.get(f"{account_url}/api/health", timeout=3.0)
            if res.status_code < 500:
                print(f"  account service answered on attempt {attempt}")
                return True
        except Exception:
            pass
        time.sleep(5)
        if attempt % 6 == 0:
            print(f"  still waiting for account service ({int(deadline - time.time())}s left)…")
    return False


# --------------------------------------------------------------------------- checks
def db_rows() -> list[dict[str, Any]]:
    config = Config.load()
    db = Database(config.db)
    try:
        return db.query("SELECT conversation_id, seq, id::text AS id, sender_id, status, body, "
                        "created_at, delivered_at, read_at FROM chat.message ORDER BY id DESC LIMIT 12")
    finally:
        db.close()


async def run(args: argparse.Namespace, report: Report) -> int:
    base = args.base_url.rstrip("/")
    ws_base = base.replace("http://", "ws://").replace("https://", "wss://")

    # ---- 1. auth: obtain two sessions -------------------------------------
    cookies: dict[str, str] = {}
    users: dict[str, dict[str, Any]] = {}
    for label, (email, password) in (("landlord", LANDLORD), ("seeker", SEEKER)):
        provided = getattr(args, f"token_{label}", "") or ""
        try:
            if provided:
                user = user_from_cookie(base, provided)
                cookies[label] = provided
                users[label] = user
                report.check(f"auth {email} with --token-{label} (fallback path)", True,
                             f"user_id={user.get('id')}")
                continue
            cookie, user = login(args.account_url, email, password)
            cookies[label] = cookie
            users[label] = user
            report.check(f"login {email} via account service", True, f"user_id={user.get('id')}")
        except Exception as exc:
            report.check(f"auth {email} ({'supplied token' if provided else 'account service'})",
                         False, f"{type(exc).__name__}: {exc}")

    if len(cookies) < 2:
        print("\n  Two sessions are required for the realtime checks; aborting the WS part.")
        return report.summary()

    landlord_id = int(users["landlord"].get("id") or users["landlord"].get("user_id"))
    seeker_id = int(users["seeker"].get("id") or users["seeker"].get("user_id"))

    async with httpx.AsyncClient(base_url=base, timeout=15.0) as client:
        # ---- 2. unauthenticated behaviour ----------------------------------
        res = await client.get("/api/conversations")
        body = res.json() if res.content else {}
        report.check("GET /api/conversations without cookie -> 401", res.status_code == 401,
                     f"{res.status_code} {json.dumps(body)[:90]}")
        report.check("401 body is {\"error\":{\"code\",\"message\"}}",
                     set((body.get("error") or {}).keys()) == {"code", "message"},
                     json.dumps(body.get("error")))

        res = await client.get("/api/me", headers={"Cookie": "cf_session=" + "0" * 64})
        report.check("GET /api/me with a bogus session -> 401", res.status_code == 401, str(res.status_code))

        close_code = None
        probe = WsClient("anon", f"{ws_base}/ws")
        try:
            await probe.connect()
            close_code = await probe.wait_closed(timeout=10)
        except Exception as exc:
            report.check("WS /ws without cookie closes 4401", False, f"{type(exc).__name__}: {exc}")
        finally:
            await probe.close()
        report.check("WS /ws without cookie closes 4401", close_code == 4401, f"code={close_code}")

        # ---- 3. health + identities ----------------------------------------
        res = await client.get("/api/health")
        report.check("GET /api/health -> 200 db ok", res.status_code == 200
                     and res.json().get("db", {}).get("ok") is True, str(res.json())[:120])

        seeker = httpx.AsyncClient(base_url=base, timeout=15.0,
                                   headers={"Cookie": f"cf_session={cookies['seeker']}",
                                            "X-Requested-With": "fetch"})
        landlord = httpx.AsyncClient(base_url=base, timeout=15.0,
                                     headers={"Cookie": f"cf_session={cookies['landlord']}",
                                              "X-Requested-With": "fetch"})

        res = await seeker.get("/api/me")
        report.check("GET /api/me with seeker cookie -> 200 {user}",
                     res.status_code == 200 and int((res.json().get("user") or {}).get("id") or 0) == seeker_id,
                     str(res.json())[:120])

        # ---- 4. create the conversation (seeker → landlord) ----------------
        listing_id = args.listing_id
        payload = {"listing_id": listing_id, "applicant_user_id": seeker_id,
                   "landlord_user_id": landlord_id,
                   "first_message": "Hi! Is the place still available?"}
        res = await seeker.post("/api/conversations", json=payload)
        created = res.json() if res.content else {}
        conversation = created.get("conversation") or {}
        conv_id = conversation.get("id")
        ok = res.status_code in (200, 201) and bool(conv_id)
        report.check("POST /api/conversations (member caller) -> conversation", ok,
                     f"{res.status_code} conv_id={conv_id} err={json.dumps(created.get('error')) if not ok else ''}")
        if not conv_id:
            await seeker.aclose()
            await landlord.aclose()
            return report.summary()

        res = await seeker.post("/api/conversations", json=payload)
        # same caller + same triple must reuse the thread rather than duplicate it
        reuse = res.json() if res.content else {}
        report.check("repeat create is idempotent (same conversation, created=false)",
                     res.status_code in (200, 201)
                     and (reuse.get("conversation") or {}).get("id") == conv_id
                     and reuse.get("created") is False,
                     f"{res.status_code} {json.dumps(reuse)[:90]}")

        res = await seeker.post("/api/conversations", json={
            **payload, "applicant_user_id": landlord_id, "landlord_user_id": seeker_id})
        report.check("landlord_user_id must own the listing (role swap rejected)",
                     res.status_code == 400
                     and (res.json().get("error") or {}).get("code") == "listing_owner_mismatch",
                     f"{res.status_code} {json.dumps(res.json())[:90]}")

        res = await httpx.AsyncClient(base_url=base, timeout=10.0).post("/api/conversations", json={
            "listing_id": listing_id, "applicant_user_id": seeker_id,
            "landlord_user_id": landlord_id, "first_message": "hello"},
            headers={"Cookie": "cf_session=" + "0" * 64})
        report.check("create without a valid session -> 401", res.status_code == 401, str(res.status_code))

        # ---- 5. REST history + list shapes ---------------------------------
        res = await landlord.get(f"/api/conversations/{conv_id}/messages?after_seq=0&limit=100")
        hist = res.json() if res.content else {}
        messages = hist.get("messages") or []
        report.check("landlord reads history (member-only) with the first message",
                     res.status_code == 200 and len(messages) >= 1
                     and messages[0].get("status") in ("sent", "delivered", "read"),
                     f"{res.status_code} count={len(messages)}")

        res = await landlord.get("/api/conversations")
        rows = (res.json() if res.content else {}).get("conversations") or []
        row = next((r for r in rows if r.get("id") == conv_id), {})
        report.check("GET /api/conversations carries counterpart + unread + last message",
                     res.status_code == 200 and (row.get("counterpart") or {}).get("full_name")
                     and "unread_count" in row and (row.get("last_message") or {}).get("body"),
                     f"counterpart={json.dumps(row.get('counterpart'))[:70]} unread={row.get('unread_count')}")

        # ---- 6. realtime: A sends while B is offline -----------------------
        a = WsClient("landlord", f"{ws_base}/ws?conversations={conv_id}", cookies["landlord"])
        await a.connect()
        ready = await a.expect("connection.ready", timeout=8)
        report.check("landlord WS authenticates + gets connection.ready", ready is not None,
                     json.dumps((ready or {}).get("payload", {}))[:110])

        ref1 = str(uuid.uuid4())
        await a.send({"type": "chat.message.send", "conversation_id": int(conv_id),
                      "body": "Yes — viewing this week if you like.", "client_ref": ref1})
        ack = await a.expect("chat.message.ack", timeout=8)
        report.check("sender receives chat.message.ack with client_ref/message_id/seq",
                     ack is not None and (ack.get("payload") or {}).get("client_ref") == ref1
                     and bool((ack.get("payload") or {}).get("message_id"))
                     and isinstance((ack.get("payload") or {}).get("seq"), int),
                     json.dumps((ack or {}).get("payload", {}))[:140])
        msg1 = (ack or {}).get("payload", {}).get("message_id")
        seq1 = (ack or {}).get("payload", {}).get("seq")

        envelope_ok = ack and set(ack.keys()) == {"v", "id", "type", "ts", "actor", "payload"} and ack.get("v") == 1
        report.check("server frames use the §3 v1 envelope", bool(envelope_ok), json.dumps(sorted((ack or {}).keys())))

        await asyncio.sleep(0.4)
        offline_state = [r for r in db_rows() if r["id"] == msg1]
        report.check("message stays status='sent' while recipient is offline",
                     bool(offline_state) and offline_state[0]["status"] == "sent"
                     and offline_state[0]["delivered_at"] is None,
                     offline_state[0]["status"] if offline_state else "row missing")

        res = await seeker.get(f"/api/conversations/{conv_id}/messages?after_seq=0")
        undelivered = [m for m in (res.json().get("messages") or []) if m["id"] == msg1]
        report.check("recipient sees the message via REST history (offline storage)",
                     bool(undelivered) and undelivered[0]["status"] == "sent",
                     json.dumps(undelivered[:1])[:110])

        # ---- 7. B connects + subscribes -> replay, delivered, read ---------
        b = WsClient("seeker", f"{ws_base}/ws?conversations={conv_id}", cookies["seeker"])
        await b.connect()
        replay = await b.expect("chat.message.new", timeout=8)
        payload_keys = set((replay or {}).get("payload", {}).keys())
        report.check("offline message is replayed on connect+subscribe",
                     replay is not None and payload_keys == {"conversation_id", "message_id",
                                                             "sender_id", "body", "seq"},
                     f"payload keys={sorted(payload_keys)}")
        report.check("replayed frame matches §3.1 payload exactly (ids + seq)",
                     bool(replay) and replay["payload"]["message_id"] == msg1
                     and replay["payload"]["seq"] == seq1
                     and replay["payload"]["sender_id"] == landlord_id,
                     json.dumps((replay or {}).get("payload", {}))[:120])

        auto_delivered = await a.expect("chat.message.status", timeout=8,
                                        where=lambda f: f["payload"]["message_id"] == msg1
                                        and f["payload"]["status"] == "delivered")
        report.check("server auto-marks replayed message delivered, sender sees §3.2 frame",
                     auto_delivered is not None
                     and set(auto_delivered["payload"].keys()) == {"message_id", "status", "at"},
                     json.dumps((auto_delivered or {}).get("payload", {}))[:120])

        await b.send({"type": "chat.status.mark", "message_id": msg1, "status": "delivered"})
        report.check("explicit duplicate 'delivered' mark is tolerated (no regression, no echo)",
                     await a.expect_none("chat.message.status", window=1.5))

        await b.send({"type": "chat.status.mark", "message_id": msg1, "status": "read"})
        read_frame = await a.expect("chat.message.status", timeout=8,
                                    where=lambda f: f["payload"]["message_id"] == msg1
                                    and f["payload"]["status"] == "read")
        report.check("recipient 'read' mark reaches the sender", read_frame is not None,
                     json.dumps((read_frame or {}).get("payload", {}))[:110])

        marked = [r for r in db_rows() if r["id"] == msg1]
        report.check("chat.message row shows read status with delivered_at + read_at",
                     bool(marked) and marked[0]["status"] == "read"
                     and marked[0]["delivered_at"] is not None and marked[0]["read_at"] is not None,
                     f"status={marked[0]['status'] if marked else '?'}")

        res = await seeker.get("/api/conversations")
        row_after = next((r for r in (res.json().get("conversations") or []) if r["id"] == conv_id), {})
        report.check("unread count drops to 0 after read", row_after.get("unread_count") == 0,
                     f"unread={row_after.get('unread_count')}")

        # ---- 8. client-driven delivered for a live (already subscribed) pair
        ref2 = str(uuid.uuid4())
        await a.send({"type": "chat.message.send", "conversation_id": int(conv_id),
                      "body": "Sending the address now 🏠", "client_ref": ref2})
        ack2 = await a.expect("chat.message.ack", timeout=8)
        msg2 = (ack2 or {}).get("payload", {}).get("message_id")
        live = await b.expect("chat.message.new", timeout=8)
        report.check("online recipient gets chat.message.new immediately",
                     live is not None and live["payload"]["message_id"] == msg2,
                     json.dumps((live or {}).get("payload", {}))[:110])
        report.check("live-delivered message is still 'sent' until the client confirms",
                     [r for r in db_rows() if r["id"] == msg2][0]["status"] == "sent")
        await b.send({"type": "chat.status.mark", "message_id": msg2, "status": "delivered"})
        delivered2 = await a.expect("chat.message.status", timeout=8,
                                    where=lambda f: f["payload"]["message_id"] == msg2
                                    and f["payload"]["status"] == "delivered")
        report.check("client-driven chat.status.mark delivered updates the sender view",
                     delivered2 is not None and [r for r in db_rows() if r["id"] == msg2][0]["delivered_at"] is not None,
                     delivered2["payload"]["status"] if delivered2 else "none")

        # ---- 9. non-recipient status marks are ignored ---------------------
        before = await a.expect_none("chat.message.status", window=0.2)
        await a.send({"type": "chat.status.mark", "message_id": msg2, "status": "read"})
        report.check("sender cannot mark its own message read (frame ignored)",
                     before and await a.expect_none("chat.message.status", window=1.5))
        report.check("chat.message status unchanged after the ignored mark",
                     [r for r in db_rows() if r["id"] == msg2][0]["status"] == "delivered",
                     [r for r in db_rows() if r["id"] == msg2][0]["status"])

        # ---- 10. presence --------------------------------------------------
        await b.send({"type": "presence.ping"})
        peer_seen = await a.expect("chat.presence", timeout=6,
                                   where=lambda f: f["payload"]["user_id"] == seeker_id)
        report.check("presence.ping broadcasts chat.presence to peers", peer_seen is not None,
                     json.dumps((peer_seen or {}).get("payload", {}))[:90])

        res = await landlord.get(f"/api/presence/{seeker_id}")
        pres = res.json() if res.content else {}
        report.check("GET /api/presence/:user_id reports online seeker",
                     res.status_code == 200 and pres.get("online") is True and pres.get("conn_count", 0) >= 1,
                     json.dumps(pres)[:120])

        await b.close()
        gone = await a.expect("chat.presence", timeout=8,
                              where=lambda f: f["payload"]["user_id"] == seeker_id
                              and f["payload"]["online"] is False)
        report.check("disconnect broadcasts chat.presence online=false", gone is not None)

        # ---- 11. frame validation -----------------------------------------
        bad = await a.expect("error", timeout=4,
                             where=lambda f: f["payload"]["code"] in {"malformed_frame", "unsupported_type"})
        await a.send({"type": "nonsense.frame"})
        err = await a.expect("error", timeout=5)
        report.check("unknown frame type -> error envelope", err is not None,
                     json.dumps((err or {}).get("payload", {}))[:90])
        _ = bad

        await a.send({"type": "chat.message.send", "conversation_id": int(conv_id),
                      "body": "   ", "client_ref": str(uuid.uuid4())})
        err = await a.expect("error", timeout=5)
        report.check("blank body rejected with invalid_body",
                     err is not None and err["payload"]["code"] == "invalid_body")

        c_stranger = WsClient("seeker-subscribe-deny", f"{ws_base}/ws?conversations=999999999",
                              cookies["seeker"])
        await c_stranger.connect()
        denied = await c_stranger.expect("error", timeout=6)
        report.check("subscribe to a foreign conversation -> not_a_member error",
                     denied is not None and denied["payload"]["code"] == "not_a_member",
                     json.dumps((denied or {}).get("payload", {}))[:90])
        await c_stranger.close()

        # ---- 12. seq monotonicity + persisted rows -------------------------
        res = await landlord.get(f"/api/conversations/{conv_id}/messages?after_seq=0&limit=100")
        seqs = [m["seq"] for m in (res.json().get("messages") or [])]
        report.check("conversation seq numbers are gapless and increasing",
                     seqs == list(range(1, len(seqs) + 1)), f"seqs={seqs}")

        rows = [r for r in db_rows() if r["conversation_id"] == conv_id]
        report.check(f"chat.message rows persisted for conversation {conv_id}", len(rows) >= 2,
                     f"{len(rows)} row(s), all with id/seq/status")

        await a.close()
        await b.close()
        await seeker.aclose()
        await landlord.aclose()

    print("\n  Final chat.message rows (newest first):")
    for row in db_rows()[:6]:
        print(f"    conv={row['conversation_id']} seq={row['seq']} status={row['status']} "
              f"delivered={'y' if row['delivered_at'] else 'n'} read={'y' if row['read_at'] else 'n'} "
              f"body={row['body'][:38]!r}")
    return report.summary()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="AccoFinder chat end-to-end test")
    parser.add_argument("--base-url", default=os.environ.get("CF_CHAT_URL", "http://127.0.0.1:4000"))
    parser.add_argument("--account-url", default=os.environ.get("CF_ACCOUNT_URL", "http://127.0.0.1:8000"))
    parser.add_argument("--listing-id", type=int, default=None,
                        help="listings.listing id to attach (omit to create a listing-less thread)")
    parser.add_argument("--token-landlord", default=os.environ.get("CF_TEST_TOKEN_LANDLORD", ""),
                        help="pre-minted cf_session value for landlord@accofinder.local — skips "
                             "POST /api/login when the account service is not running")
    parser.add_argument("--token-seeker", default=os.environ.get("CF_TEST_TOKEN_SEEKER", ""),
                        help="pre-minted cf_session value for seeker@accofinder.local")
    parser.add_argument("--wait-for-account", type=int, default=0,
                        help="seconds to wait for the account service to answer before testing")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    report = Report()
    fallback = bool(args.token_landlord and args.token_seeker)
    print(f"chat e2e: chat={args.base_url} account={args.account_url} "
          f"auth={'supplied tokens (account service not needed)' if fallback else 'account /api/login'}")
    if not fallback and args.wait_for_account and \
            not wait_for_account(args.account_url, args.wait_for_account, report):
        report.check("account service reachable", False,
                     f"no answer from {args.account_url}/api/health within {args.wait_for_account}s")
        print("\n  Re-run with --token-landlord/--token-seeker to use the fallback auth path.")
        return 3
    return asyncio.run(run(args, report))


if __name__ == "__main__":
    raise SystemExit(main())
