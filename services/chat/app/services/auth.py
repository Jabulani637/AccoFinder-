"""Authentication: ``cf_session`` cookie → user, resolved over HTTP with the mandated cache.

CONTRACTS §1: services never read the ``account`` schema. The raw 64-hex cookie value is sent
to ``GET /api/session/validate`` (X-Internal-Token + X-Session-Token) by
:class:`app.core.identity_client.IdentityClient`, and the answer is cached in-process for 60 s
keyed by the token's SHA-256 hash so a page full of assets does not become a page full of hops.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass

from fastapi import Request, WebSocket
from starlette.concurrency import run_in_threadpool

from app.core.config import Config
from app.core.errors import ApiError, AuthError
from app.core.identity_client import IdentityClient
from app.models.chat import User

log = logging.getLogger("chat.auth")

WS_CLOSE_UNAUTHORIZED = 4401


@dataclass(frozen=True)
class CacheEntry:
    user: User
    expires_at: float


class AuthService:
    """Cookie authentication + 60 s in-process identity cache (thread-safe)."""

    def __init__(self, identity: IdentityClient, config: Config,
                 clock: callable = time.monotonic) -> None:  # noqa: ANN401 - injectable clock
        self.identity = identity
        self.config = config
        self.ttl = max(1, config.identity_cache_ttl)
        self._clock = clock
        self._cache: dict[str, CacheEntry] = {}
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    # ------------------------------------------------------------------ caching
    def _cached(self, key: str) -> User | None:
        with self._lock:
            entry = self._cache.get(key)
            if entry is None:
                return None
            if entry.expires_at <= self._clock():
                del self._cache[key]
                return None
            return entry.user

    def _store(self, key: str, user: User) -> None:
        with self._lock:
            if len(self._cache) > 4096:  # pragma: no cover - runaway guard
                now = self._clock()
                for stale in [k for k, v in self._cache.items() if v.expires_at <= now]:
                    self._cache.pop(stale, None)
            self._cache[key] = CacheEntry(user=user, expires_at=self._clock() + self.ttl)

    def invalidate(self, token: str) -> None:
        key = IdentityClient.token_hash(token)
        with self._lock:
            self._cache.pop(key, None)

    def cache_size(self) -> int:
        with self._lock:
            return len(self._cache)

    # ------------------------------------------------------------ authentication
    def cookie_value(self, cookie_getter) -> str:  # noqa: ANN001 - Request.cookies / WebSocket.cookies
        return str(cookie_getter.get(self.config.cookie_name) or "").strip()

    def user_for_token(self, token: str) -> User | None:
        """Resolve + cache a session token; ``None`` when the session is unknown/expired."""
        if not token or len(token) < 16:
            return None
        key = IdentityClient.token_hash(token)
        cached = self._cached(key)
        if cached is not None:
            self.hits += 1
            return cached
        self.misses += 1
        user = self.identity.find_user_by_token(token)
        if user is not None:
            self._store(key, user)
        return user

    def require_user(self, request: Request) -> User:
        """REST guard: raises :class:`AuthError` (→ 401 ``{"error": …}``) when invalid."""
        user = self.user_for_token(self.cookie_value(request.cookies))
        if user is None:
            raise AuthError()
        self.require_verified(user)
        return user

    async def user_for_websocket(self, websocket: WebSocket) -> User | None:
        """Handshake auth. The lookup is a blocking HTTP call, so it runs off the loop."""
        return await run_in_threadpool(self.user_for_token, self.cookie_value(websocket.cookies))

    # ------------------------------------------------------------------ §2 roles
    def require_verified(self, user: User) -> None:
        """CONTRACTS §2: chat requires ``is_verified = true`` (config-switchable, see README)."""
        if self.config.require_verified and not user.is_verified:
            raise ApiError("account_not_verified",
                           "Verify your account before using chat", status=403)

    def require_role(self, user: User, roles: tuple[str, ...]) -> None:
        if user.role not in roles:
            raise ApiError("forbidden_role", f"Requires role in {', '.join(roles)}", status=403)


__all__ = ["AuthService", "CacheEntry", "WS_CLOSE_UNAUTHORIZED"]
