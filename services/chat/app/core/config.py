"""Environment-driven configuration.

Reads ``services/chat/.env`` (KEY=VALUE, ``#`` comments) once at import time and
lets the real process environment override it, so ``dev-up.ps1`` can point the
service at another DB without editing files.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping

LINE_RE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$")
UNQUOTE_RE = re.compile(r"^(\"(.*)\"|'(.*)')$")


class EnvFile:
    """Parses a ``.env`` file into a plain dict (no dependency, no side effects)."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def exists(self) -> bool:
        return self.path.is_file()

    def read(self) -> dict[str, str]:
        values: dict[str, str] = {}
        if not self.exists():
            return values
        for raw in self.path.read_text(encoding="utf-8").splitlines():
            if not raw.strip() or raw.strip().startswith("#"):
                continue
            match = LINE_RE.match(raw)
            if not match:
                continue
            key, value = match.group(1), match.group(2)
            unquoted = UNQUOTE_RE.match(value)
            if unquoted:
                value = unquoted.group(2) if unquoted.group(2) is not None else (unquoted.group(3) or "")
            else:
                value = value.split(" #", 1)[0].strip()
            values[key] = value
        return values


@dataclass(frozen=True)
class DatabaseConfig:
    """Connection settings for the shared PostgreSQL server."""

    host: str
    port: int
    dbname: str
    user: str
    password: str
    pool_max: int = 8
    connect_timeout: int = 5
    options: str = field(default="-c search_path=chat,public", repr=False)

    def dsn(self) -> str:
        return (
            f"host={self.host} port={self.port} dbname={self.dbname} "
            f"user={self.user} password={self.password} "
            f"connect_timeout={self.connect_timeout}"
        )


class Config:
    """Typed view over ``.env`` + ``os.environ`` for the chat service."""

    def __init__(self, env: Mapping[str, str], service_root: Path, env_file: Path | None = None) -> None:
        self._env = dict(env)
        self.service_root = service_root
        self.env_file = env_file

    # ------------------------------------------------------------------ factory
    @classmethod
    def load(cls, service_root: Path | None = None) -> "Config":
        root = service_root or Path(__file__).resolve().parents[2]
        merged = EnvFile(root / ".env").read()
        merged.update({k: v for k, v in os.environ.items() if k.startswith("CF_")})
        return cls(merged, root, root / ".env")

    # ---------------------------------------------------------------- primitives
    def get(self, key: str, default: str = "") -> str:
        value = self._env.get(key)
        return default if value is None or value == "" else value

    def get_int(self, key: str, default: int) -> int:
        try:
            return int(self.get(key, str(default)))
        except ValueError:
            return default

    # -------------------------------------------------------------------- paths
    @property
    def static_dir(self) -> Path:
        return self.service_root / "static"

    @property
    def shared_ui_dir(self) -> Path:
        return self.service_root.parents[1] / "shared" / "ui"

    # ------------------------------------------------------------------ identity
    @property
    def cookie_name(self) -> str:
        return self.get("CF_SESSION_COOKIE", "cf_session")

    @property
    def cookie_domain(self) -> str:
        return self.get("CF_COOKIE_DOMAIN", ".accofinder.localhost")

    @property
    def identity_cache_ttl(self) -> int:
        return self.get_int("CF_IDENTITY_CACHE_TTL", 60)

    @property
    def account_api_url(self) -> str:
        """Server-to-server origin of the account service (CONTRACTS §1 identity calls).

        Distinct from ``account_url``, which is the *browser* login origin: the
        ``account.accofinder.localhost`` vhost is not resolvable from a service process
        running outside the gateway, so machine traffic goes straight to the host:port.
        """
        return self.get("CF_ACCOUNT_INTERNAL", "http://127.0.0.1:8000").rstrip("/")

    @property
    def internal_secret(self) -> str:
        """``X-Internal-Token`` value shared with the account service (CONTRACTS §1/§8).

        The fallback is printed in this repository, so on a production host it can
        only mean the setting was never provided. Empty fails the call; the default
        would authenticate us with a secret anyone who reads GitHub also knows.
        """
        secret = self.get("CF_INTERNAL_SECRET", "acco-dev-secret-2026")
        if self.get("CF_ENV", "development") == "production" and secret == "acco-dev-secret-2026":
            return ""
        return secret

    @property
    def identity_timeout_seconds(self) -> float:
        raw = self.get_int("CF_IDENTITY_TIMEOUT_MS", 4000) / 1000.0
        return max(0.5, raw)

    def get_bool(self, key: str, default: bool = False) -> bool:
        raw = self.get(key, "1" if default else "0").strip().lower()
        return raw in {"1", "true", "yes", "y", "on"}

    @property
    def require_verified(self) -> bool:
        """CONTRACTS §2: chat requires ``is_verified = true``."""
        return self.get_bool("CF_REQUIRE_VERIFIED", True)

    @property
    def require_csrf_header(self) -> bool:
        """CONVENTIONS.md asks for ``X-Requested-With: fetch`` on state-changing calls.

        Off by default: ``POST /api/conversations`` is also called server-to-server by
        services/web, and SameSite=Lax already blocks cross-site cookie posting.
        """
        return self.get_bool("CF_REQUIRE_CSRF_HEADER", False)

    @property
    def account_url(self) -> str:
        return self.get("CF_ACCOUNT_URL", "http://account.accofinder.localhost")

    # ------------------------------------------------------------------ database
    @property
    def db(self) -> DatabaseConfig:
        return DatabaseConfig(
            host=self.get("CF_DB_HOST", "127.0.0.1"),
            port=self.get_int("CF_DB_PORT", 5433),
            dbname=self.get("CF_DB_NAME", "accofinder"),
            user=self.get("CF_DB_USER", "acco_service"),
            password=self.get("CF_DB_PASSWORD", "acco_service_dev"),
            pool_max=self.get_int("CF_DB_POOL_MAX", 8),
            connect_timeout=self.get_int("CF_DB_CONNECT_TIMEOUT", 5),
        )

    # --------------------------------------------------------------------- http
    @property
    def service_name(self) -> str:
        return self.get("CF_SERVICE_NAME", "chat")

    @property
    def host(self) -> str:
        return self.get("CF_HOST", "127.0.0.1")

    @property
    def port(self) -> int:
        return self.get_int("CF_PORT", 4000)

    @property
    def log_level(self) -> str:
        return self.get("CF_LOG_LEVEL", "INFO").upper()

    @property
    def allowed_origin_regex(self) -> str:
        # Subdomains (chat./account./portal./provider./staff.) AND the apex
        # http://accofinder.localhost origin from docs/ARCHITECTURE.md.
        return self.get(
            "CF_ALLOWED_ORIGIN_REGEX",
            r"https?://([a-z0-9.-]+\.accofinder\.localhost|accofinder\.localhost)(:[0-9]+)?",
        )

    def __repr__(self) -> str:  # pragma: no cover - debug helper, never logs secrets
        return (
            f"Config(env_file={str(self.env_file)!r}, db={self.db.host}:{self.db.port}/{self.db.dbname}, "
            f"port={self.port}, cookie={self.cookie_name!r})"
        )
