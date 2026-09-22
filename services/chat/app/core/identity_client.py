"""IdentityClient: "who is this cookie?" is answered by the account service over HTTP.

CONTRACTS §1 (and the platform mandate that services talk over APIs, never databases):
identity used to be resolved here with ``SELECT … FROM account.sessions``. That read grant
is being revoked as the databases split per service, so this class replaces the identity
repository entirely:

    GET  {CF_ACCOUNT_INTERNAL}/api/session/validate
         X-Internal-Token: <CF_INTERNAL_SECRET>
         X-Session-Token:  <raw cf_session cookie value>
      200 → {"user": {id, email, full_name, role, is_verified, is_suspended}}
      401 → {"error": {"code": "unauthenticated"}}

    GET  {CF_ACCOUNT_INTERNAL}/api/users/{id}    (X-Internal-Token)
      200 → {"user": {id, full_name, role, created_at, avatar_seed, city, about}}
      404 → {"error": {"code": "not_found"}}

    POST {CF_ACCOUNT_INTERNAL}/api/logout        (cookie + X-Requested-With forwarded)
      — CONTRACTS §4: "no service writes account.* directly, ever", so logout is proxied.

Synchronous on purpose: FastAPI runs ``def`` routes and ``run_in_threadpool`` calls on
worker threads, which is where every caller here lives. stdlib ``urllib`` only — the
runtime dependency set stays exactly ``psycopg`` + ``fastapi`` + ``uvicorn``.

ARCHITECTURE §9.1.2 containment, since account is this service's only internal peer: a
short timeout per call, exactly one retry with jitter and *only* on a transport failure
(a 5xx may already have had its side effect, so a status is never replayed, and a timeout
has already spent the budget the cap exists for, so it is not replayed either), and one
:class:`CircuitBreaker` for the peer. While the breaker is open the call is refused
without touching the network, instead of stacking worker threads on a dead account.

Two shapes are merged to build a caller's :class:`User`: ``/api/session/validate`` carries
``email``/``is_verified`` but no ``avatar_seed``, while ``/api/users/:id`` carries
``avatar_seed`` but no ``email``. The card lookup is best-effort — a missing avatar seed
must never lock anybody out of their own chat.

Failures are classified deliberately:

* 401 (or a malformed/non-hex token) → ``None`` → REST 401 / WS close 4401;
* suspended account (CONTRACTS §2) → ``None``, and the result is never cached so a
  suspension lifts the moment the cache-less path re-asks;
* unreachable after one retry / 5xx / wrong internal secret / open breaker →
  :class:`IdentityError` → friendly 503.
"""

from __future__ import annotations

import hashlib
import json
import logging
import random
import re
import threading
import time
import urllib.error
import urllib.request
from dataclasses import replace
from typing import Any, Callable, Iterable

from app.core.config import Config
from app.core.errors import IdentityError
from app.models.chat import User, unique_ints

log = logging.getLogger("chat.identity")

#: CONTRACTS §1: session cookie values are 64 hex chars — anything else is not a token.
TOKEN_RE = re.compile(r"^[0-9a-f]{64}$")

#: (method, url, headers, body, timeout) → (status, decoded body or None, transport error or "")
Transport = Callable[[str, str, dict[str, str], "bytes | None", float],
                    "tuple[int, dict[str, Any] | None, str]"]


def urllib_transport(method: str, url: str, headers: dict[str, str],
                     body: bytes | None, timeout: float) -> tuple[int, dict[str, Any] | None, str]:
    """The default transport. Returns a status/body pair, or a reason string on failure."""
    request = urllib.request.Request(url, data=body, method=method,
                                     headers={"Accept": "application/json", **headers})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, _decode(response.read()), ""
    except urllib.error.HTTPError as exc:  # a real HTTP answer, just not 2xx
        try:
            payload = _decode(exc.read())
        except Exception:  # pragma: no cover - non-JSON error page
            payload = None
        return exc.code, payload, ""
    except urllib.error.URLError as exc:
        return 0, None, _reason(getattr(exc, "reason", exc) or "unreachable")
    except (TimeoutError, OSError, ValueError) as exc:
        return 0, None, _reason(exc)


def _reason(exc: BaseException | None) -> str:
    """A transport failure as one string, led by `timeout:` when we gave up waiting.

    The prefix is what lets `_call` tell "our deadline expired" from "the socket never
    opened": only the second is cheap enough to dial again (§9.1.2).
    """
    text = str(exc or "") or "unreachable"
    if isinstance(exc, TimeoutError) or "timed out" in text.lower():
        return f"timeout: {text}"
    return f"{type(exc).__name__}: {text}" if not isinstance(exc, str) else text


def _decode(raw: bytes) -> dict[str, Any] | None:
    if not raw:
        return None
    data = json.loads(raw.decode("utf-8", errors="replace"))
    return data if isinstance(data, dict) else None


#: Sentinel: "not in cache" must be distinguishable from "cached as unknown user".
class _Miss:
    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return "<miss>"


_MISS = _Miss()

#: §9.1.2: three consecutive transport failures mark account dead for 15 s of fail-fast.
BREAKER_THRESHOLD = 3
BREAKER_OPEN_MS = 15000.0

#: Long enough for a restarting peer to bind its port again; the spread keeps the threads
#: that were waiting on it from all knocking at the same instant.
RETRY_DELAY_S = 0.12
RETRY_SPREAD_S = 0.18


class CircuitBreaker:
    """One peer's fail-fast window, the same state machine as ``notify/CircuitBreaker``.

    Only transport failures count: an HTTP answer at any status proves the peer is alive.
    After the cool-off the next caller is the half-open probe, and a probe that cannot
    connect re-opens it without waiting for a fresh threshold.
    """

    def __init__(self, threshold: int = BREAKER_THRESHOLD, open_ms: float = BREAKER_OPEN_MS,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.threshold = max(1, int(threshold))
        self.open_for = max(0.0, float(open_ms)) / 1000.0
        self._clock = clock
        # Its own lock: _call runs on worker threads, and the client's lock guards the cache.
        self._lock = threading.Lock()
        self.failures = 0
        self.trips = 0
        self.open_until = 0.0
        self.last_problem = ""

    def allow(self) -> bool:
        """False while the peer is open — the caller fails fast instead of dialling it."""
        with self._lock:
            return self._clock() >= self.open_until

    def record_success(self) -> None:
        """Any HTTP answer — 401, 403, 500 included — proves the peer is alive."""
        with self._lock:
            self.failures = 0
            self.open_until = 0.0
            self.last_problem = ""

    def record_failure(self, problem: str) -> None:
        """Transport failure: trips at the threshold, a failed probe re-trips at once."""
        with self._lock:
            now = self._clock()
            was_open = self.open_until > now
            probing = self.open_until > 0.0 and not was_open
            self.failures += 1
            self.last_problem = problem or "unreachable"
            if probing or self.failures >= self.threshold:
                self.open_until = now + self.open_for
                if not was_open:
                    self.trips += 1
                    log.warning("identity peer OPEN for %dms (%s) — failing fast instead of "
                                "queueing threads on a dead account service",
                                int(self.open_for * 1000), self.last_problem)

    def _state(self) -> str:
        """``open`` while refused, ``half_open`` once the cool-off elapsed, else ``closed``."""
        if self._clock() < self.open_until:
            return "open"
        return "half_open" if self.open_until else "closed"

    def state(self) -> str:
        """Where the peer stands, for the readiness report."""
        with self._lock:
            return self._state()

    def snapshot(self) -> dict[str, Any]:
        """The whole breaker, so ``/api/health`` can show why a peer is being refused."""
        with self._lock:
            return {"state": self._state(), "failures": self.failures, "trips": self.trips,
                    "threshold": self.threshold, "open_ms": int(self.open_for * 1000),
                    "last_problem": self.last_problem or None}


class IdentityClient:
    """Session validation + user cards over HTTP: 60 s cache, one peer breaker."""

    def __init__(self, config: Config, transport: Transport | None = None,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.config = config
        self.base_url = config.account_api_url
        self.secret = config.internal_secret
        self.timeout = config.identity_timeout_seconds
        self.ttl = max(1, config.identity_cache_ttl)
        self._transport: Transport = transport or urllib_transport
        self._clock = clock
        self._cards: dict[int, tuple[User | None, float]] = {}
        self._lock = threading.Lock()
        self._breaker = CircuitBreaker(clock=clock)
        self.hits = 0
        self.misses = 0
        self.errors = 0
        self.retries = 0
        self.breaker_skips = 0
        self.failures = 0

    # ------------------------------------------------------------------ primitives
    @staticmethod
    def token_hash(token: str) -> str:
        """Hex SHA-256 of the raw cookie value — the cache key account stores too."""
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    def _headers(self) -> dict[str, str]:
        return {"X-Internal-Token": self.secret}

    def _attempt(self, method: str, url: str, headers: dict[str, str] | None,
                 body: bytes | None) -> tuple[int, dict[str, Any] | None, str]:
        """One transport call, with a raising transport normalised to ``status == 0``."""
        merged = {**self._headers(), **(headers or {})}
        try:
            return self._transport(method, url, merged, body, self.timeout)
        except (TimeoutError, OSError) as exc:
            return 0, None, _reason(exc)

    def _call(self, method: str, path: str, headers: dict[str, str] | None = None,
              body: bytes | None = None) -> tuple[int, dict[str, Any] | None]:
        """One call to account: breaker first, then a single jittered retry on transport loss."""
        url = f"{self.base_url}{path}"
        if not self._breaker.allow():
            self.breaker_skips += 1
            raise IdentityError("The identity service is failing fast — its circuit is open "
                                f"({self._breaker.last_problem})")

        status, payload, reason = self._attempt(method, url, headers, body)
        failed = status == 0 or bool(reason)
        # A timeout has already spent the request's whole budget, so dialling again would
        # double the wait the ≤2 s cap exists to prevent. Only a socket that never opened
        # is cheap enough to repeat.
        if failed and not reason.startswith("timeout:"):
            self.retries += 1
            time.sleep(RETRY_DELAY_S + random.random() * RETRY_SPREAD_S)
            status, payload, reason = self._attempt(method, url, headers, body)
            failed = status == 0 or bool(reason)
        if failed:
            self.failures += 1
            self.errors += 1
            self._breaker.record_failure(reason)
            log.warning("account service unreachable at %s: %s", url, reason)
            raise IdentityError(f"Cannot reach the identity service ({reason})")
        # A 401 or a 500 is still account answering, which is all the breaker asks for;
        # what the status means for this caller is decided by the caller itself.
        self._breaker.record_success()
        return status, payload

    # --------------------------------------------------------------- session (§1)
    def find_user_by_token(self, token: str) -> User | None:
        """Resolve a raw ``cf_session`` value to a live, non-suspended user."""
        value = (token or "").strip().lower()
        if not TOKEN_RE.match(value):
            return None
        self.misses += 1
        status, payload = self._call(
            "GET", "/api/session/validate", {"X-Session-Token": value})

        if status == 401:
            log.debug("session rejected by account service")
            return None
        if status == 403:
            # Our secret is wrong — a config fault, not an unauthenticated user.
            self.errors += 1
            raise IdentityError("The identity service refused our internal token",
                                code="identity_misconfigured")
        if status >= 500 or status == 0:
            self.errors += 1
            raise IdentityError("The identity service is unavailable right now")
        if status != 200:
            self.errors += 1
            raise IdentityError(f"Unexpected answer from the identity service (HTTP {status})")

        raw = (payload or {}).get("user")
        if not isinstance(raw, dict) or raw.get("id") is None:
            self.errors += 1
            raise IdentityError("Malformed response from /api/session/validate")
        if raw.get("is_suspended"):
            log.warning("user %s is suspended — access refused (CONTRACTS §2)", raw.get("id"))
            return None
        return self._with_avatar_seed(User.from_row(raw))

    def _with_avatar_seed(self, user: User) -> User:
        """Backfill ``avatar_seed`` from the public card; never fails the sign-in."""
        if user.avatar_seed:
            return user
        try:
            card = self.find_user(user.id)
        except IdentityError:
            return user
        if card is None or not card.avatar_seed:
            return user
        return replace(user, avatar_seed=card.avatar_seed,
                       full_name=user.full_name or card.full_name,
                       role=user.role or card.role)

    # --------------------------------------------------------------- user cards (§1)
    def find_user(self, user_id: int) -> User | None:
        """``GET /api/users/:id`` → display card, or ``None`` when there is no such user."""
        try:
            wanted = int(user_id)
        except (TypeError, ValueError):
            return None
        if wanted <= 0:
            return None
        cached = self._card_cached(wanted)
        if cached is not _MISS:
            return cached
        self.misses += 1
        status, payload = self._call("GET", f"/api/users/{wanted}")
        if status == 404:
            self._store_card(wanted, None)
            return None
        if status != 200:
            self.errors += 1
            raise IdentityError(f"User lookup failed (HTTP {status})")
        raw = (payload or {}).get("user")
        user = User.from_row(raw) if isinstance(raw, dict) else None
        if user is None:
            self.errors += 1
            raise IdentityError("Malformed response from /api/users/:id")
        self._store_card(wanted, user)
        return user

    def find_users(self, user_ids: Iterable[int]) -> dict[int, User]:
        """Batched cards (sequential; the 60 s cache absorbs repeats within a request)."""
        out: dict[int, User] = {}
        for user_id in unique_ints(user_ids):
            user = self.find_user(user_id)
            if user is not None:
                out[user_id] = user
        return out

    def user_exists(self, user_id: int) -> bool:
        return self.find_user(user_id) is not None

    # ---------------------------------------------------------------- logout (§4)
    def delete_session(self, token: str) -> int:
        """Proxies ``POST /api/logout`` to the account service, forwarding the cookie."""
        value = (token or "").strip()
        if not value:
            return 0
        status, _payload = self._call(
            "POST", "/api/logout",
            {"Cookie": f"{self.config.cookie_name}={value}", "X-Requested-With": "fetch"})
        if status not in (200, 204):
            log.warning("account service refused the logout proxy (HTTP %s)", status)
            return 0
        return 1

    # --------------------------------------------------------------------- cache
    def clear_cache(self) -> None:
        """Empties the card cache (the token cache lives in AuthService, which owns it)."""
        with self._lock:
            self._cards.clear()

    def cache_size(self) -> int:
        with self._lock:
            self._prune()
            return len(self._cards)

    def stats(self) -> dict[str, Any]:
        with self._lock:
            entries = len(self._cards)
        breaker = self._breaker.snapshot()
        return {"base_url": self.base_url, "ttl_seconds": self.ttl, "card_cache": entries,
                "cache_hits": self.hits, "lookups": self.misses, "errors": self.errors,
                "retries": self.retries, "breaker_skips": self.breaker_skips,
                "failures": self.failures, "state": breaker["state"], "breaker": breaker}

    def _card_cached(self, user_id: int) -> "User | None | object":
        with self._lock:
            found = self._cards.get(user_id)
            if found is None:
                return _MISS
            user, expires_at = found
            if expires_at <= self._clock():
                self._cards.pop(user_id, None)
                return _MISS
            self.hits += 1
            return user

    def _store_card(self, user_id: int, user: User | None) -> None:
        with self._lock:
            if len(self._cards) > 4096:  # runaway guard
                self._prune()
            self._cards[user_id] = (user, self._clock() + self.ttl)

    def _prune(self) -> None:
        now = self._clock()
        for stale in [k for k, (_, exp) in self._cards.items() if exp <= now]:
            self._cards.pop(stale, None)


__all__ = ["IdentityClient", "CircuitBreaker", "Transport", "urllib_transport", "TOKEN_RE"]
