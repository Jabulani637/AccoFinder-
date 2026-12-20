"""Environment-driven configuration.

Reads ``services/chat/.env`` (KEY=VALUE, ``#`` comments) once at import time and
lets the real process environment override it, so a launcher can point the
service at another DB without editing files.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping
from urllib.parse import urlsplit, urlunsplit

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
    #: libpq's ``sslmode``. Empty means "do not say", which libpq reads as ``prefer``.
    sslmode: str = ""

    def dsn(self) -> str:
        parts = [
            f"host={self.host}",
            f"port={self.port}",
            f"dbname={self.dbname}",
            f"user={self.user}",
            f"password={self.password}",
            f"connect_timeout={self.connect_timeout}",
        ]
        if self.sslmode:
            parts.append(f"sslmode={self.sslmode}")
        return " ".join(parts)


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
        """The repository checkout during development, else the copy CI bundles inside the
        deployed service — an app deployed on its own has no repository above it."""
        repo = self.service_root.parents[1] / "shared" / "ui"
        return repo if repo.exists() else self.service_root / "shared" / "ui"

    # ------------------------------------------------------------------ identity
    @property
    def cookie_name(self) -> str:
        return self.get("CF_SESSION_COOKIE", "cf_session")

    @property
    def cookie_domain(self) -> str:
        return self.get("CF_COOKIE_DOMAIN", ".accofinder.test")

    @property
    def identity_cache_ttl(self) -> int:
        return self.get_int("CF_IDENTITY_CACHE_TTL", 60)

    @property
    def account_api_url(self) -> str:
        """Server-to-server origin of the account service (CONTRACTS §1 identity calls).

        Distinct from ``account_url``, which is the *browser* login origin: internal
        calls are loopback by convention (CONVENTIONS §"Service boundaries"), so machine
        traffic dials the process directly instead of round-tripping through the gateway.
        """
        return self.get("CF_ACCOUNT_INTERNAL", "http://127.0.0.1:8000").rstrip("/")

    @property
    def is_production(self) -> bool:
        """Whether this process may assume production rules.

        A declared ``CF_ENV`` wins; with none declared the shared cookie domain is the honest
        reading, since ``*.accofinder.test`` is a suffix only the dev stack runs on. Reading an
        unset ``CF_ENV`` as ``development`` made the forgotten-App-Setting case the unsafe one:
        the desk then authenticated its internal calls with the token printed in this
        repository, which is the thing ``internal_secret`` below exists to refuse.
        """
        declared = self.get("CF_ENV", "").strip().lower()
        if declared:
            return declared == "production"
        return not self.cookie_domain.lstrip(".").lower().endswith(".test")

    @property
    def docs_enabled(self) -> bool:
        """Whether ``/docs``, ``/redoc`` and ``/openapi.json`` exist on this process.

        Off in production, on everywhere else, and ``CF_CHAT_DOCS`` decides either way. The surface
        is a development tool: it enumerates every route, every parameter and the header name the
        internal endpoints are guarded by, and it was answered to any anonymous caller -- measured on
        the live desk on 2026-12-20, ``/docs``, ``/redoc`` and ``/openapi.json`` all returned 200.
        That is a map of the service handed to whoever asks for it.

        The default follows :attr:`is_production` rather than an environment name, for the reason
        written there: a forgotten ``CF_ENV`` must not be the case that opens something.
        """
        declared = self.get("CF_CHAT_DOCS", "").strip().lower()
        if declared in {"1", "true", "yes", "y", "on"}:
            return True
        if declared in {"0", "false", "no", "n", "off"}:
            return False
        return not self.is_production

    @property
    def internal_secret(self) -> str:
        """``X-Internal-Token`` value shared with the account service (CONTRACTS §1/§8).

        There is no committed default. A literal printed in a public repository is not a secret,
        and the one that used to be the fallback here was a working credential on every host that
        forgot the setting. An environment that does not set ``CF_INTERNAL_SECRET`` gets an empty
        string, and :func:`app.core.internal.is_internal_caller` answers ``False`` on empty, so the
        internal surface locks instead of opening for whoever read GitHub.
        """
        return self.get("CF_INTERNAL_SECRET", "")

    @property
    def identity_timeout_seconds(self) -> float:
        raw = self.get_int("CF_IDENTITY_TIMEOUT_MS", 2000) / 1000.0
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
        """CONVENTIONS.md asks for ``X-Requested-With: fetch`` on state-changing calls — on by default.

        It used to be off, because ``POST /api/conversations`` is also called server-to-server and
        SameSite=Lax already blocks a cross-site cookie post. Both halves of that reasoning failed an
        audit: every caller does send the header (services/web ConversationService and services/portal
        ChatService, plus scripts/ws_test.py), so the exemption bought nothing; and Lax is a browser
        default that a future session cookie, a same-site attacker page or a browser change can undo,
        whereas a header a cross-origin <form> cannot set is a check this service controls. The one
        route it guards is a browser route — the machine surface lives in ``app/api/internal.py`` and
        is gated by ``CF_INTERNAL_SECRET`` instead.
        """
        return self.get_bool("CF_REQUIRE_CSRF_HEADER", True)

    @property
    def send_limit(self) -> int:
        """Messages one member may send per ``send_window_seconds`` (brief §7, flood guard).

        A chat service with no rate is a spam tool that happens to deliver. The number is a
        typing rate rather than a reading rate: twelve messages in ten seconds is somebody
        excited about a move-in date, and a hundred is a script. It is deliberately not per
        socket — three tabs are still one person.
        """
        return max(1, self.get_int("CF_SEND_LIMIT", 12))

    @property
    def send_window_seconds(self) -> float:
        """The window ``send_limit`` is counted over. ``CF_SEND_WINDOW_SECONDS``."""
        return max(1.0, float(self.get_int("CF_SEND_WINDOW_SECONDS", 10)))

    @property
    def account_url(self) -> str:
        return self.get("CF_ACCOUNT_URL", "http://account.accofinder.test")

    @property
    def web_url(self) -> str:
        """Where a listing page lives, for the chip in a conversation header.

        The chat service has no idea what a listing looks like; it only knows the id the
        conversation was opened on, so it hands the browser an origin to build against.
        ``CF_WEB_URL`` is the honest answer when it is set. When it is not, the apex the
        account desk sits under is a good one: the estate puts web at ``accofinder.com``
        and account at ``account.accofinder.com``, so dropping the ``account.`` label lands
        on the right host in development and in Azure alike. Anything that does not match
        that shape yields "" rather than a guessed host — the page then renders the chip
        with no link, which is worse than a correct one and far better than pointing a
        member at somebody else's domain.
        """
        explicit = self.get("CF_WEB_URL", "").strip().rstrip("/")
        if explicit:
            return explicit
        account = self.account_url.strip().rstrip("/")
        if not account:
            return ""
        try:
            parsed = urlsplit(account)
        except ValueError:
            return ""
        host = (parsed.hostname or "").lower()
        if not host.startswith("account."):
            return ""
        if not parsed.scheme or not parsed.netloc:
            return ""
        netloc = host[len("account."):]
        if parsed.port:
            netloc = f"{netloc}:{parsed.port}"
        return urlunsplit((parsed.scheme, netloc, parsed.path.rstrip("/"), "", ""))

    # ------------------------------------------------------------------ database
    SSLMODES = ("disable", "allow", "prefer", "require", "verify-ca", "verify-full")

    @classmethod
    def db_sslmode(cls, mode: str, host: str) -> str:
        """libpq's ``sslmode`` for a ``CF_DB_SSL`` value, in the vocabulary the other services use.

        Unset is decided by where the server is rather than by taste: this machine's development
        cluster has no certificate, so a loopback host stays plaintext, while anything beyond
        loopback is reached over a network and gets TLS. Azure Database for PostgreSQL -- Flexible
        Server enforces TLS, so a service that asks without it is refused at connect time.
        """
        asked = (mode or "").strip().lower()
        loopback = (host or "").strip() in ("127.0.0.1", "localhost", "::1")
        value = asked or ("disable" if loopback else "verify-full")
        if value not in cls.SSLMODES:
            raise ValueError(f'CF_DB_SSL "{mode}" is not one of {", ".join(cls.SSLMODES)}')
        return value

    @property
    def db(self) -> DatabaseConfig:
        host = self.get("CF_DB_HOST", "127.0.0.1")
        return DatabaseConfig(
            host=host,
            port=self.get_int("CF_DB_PORT", 5433),
            dbname=self.get("CF_DB_NAME", "accofinder"),
            user=self.get("CF_DB_USER", "acco_service"),
            # No compiled-in password. The literal that stood here was this repository's development login:
            # it sat in six service configs in a public repo and was never the live value -- acco-chat-588
            # carries its own 32-character CF_DB_PASSWORD (measured through Azure App Settings on
            # 2026-12-20 by name and length; values were not read). Unset now means an empty password, which
            # is what a desk with a missing setting should send: a refusal at connect time, not a guess that
            # happens to open someone's development cluster. The old value is not quoted here because
            # tools/deploy/scan-staged-secrets.mjs matches staged text against the local .env files.
            password=self.get("CF_DB_PASSWORD", ""),
            pool_max=self.get_int("CF_DB_POOL_MAX", 8),
            connect_timeout=self.get_int("CF_DB_CONNECT_TIMEOUT", 5),
            sslmode=self.db_sslmode(self.get("CF_DB_SSL", ""), host),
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
        """``CF_PORT`` wins, then the port the platform hands the container.

        Azure App Service puts the only routable port in ``PORT``; a service that binds its own
        default there answers nothing. This reads ``os.environ`` directly because the merged view
        only carries ``CF_`` keys, and 4000 stands when neither is set (the local stack).
        """
        explicit = self.get("CF_PORT", "")
        if explicit:
            return self.get_int("CF_PORT", 4000)
        try:
            return int(os.environ.get("PORT") or "") or 4000
        except ValueError:
            return 4000

    @property
    def log_level(self) -> str:
        return self.get("CF_LOG_LEVEL", "INFO").upper()

    @property
    def presence_reset_minutes(self) -> int:
        """How old a `chat.presence` row must be before startup may clear it.

        Sockets heartbeat every 25 s, so a live row on another replica is far newer than this.
        A crashed process's rows age past it. ``0`` disables the startup reset entirely, which
        is the honest setting on a deployment that runs more than one replica and cleans up by
        other means.
        """
        return max(0, self.get_int("CF_PRESENCE_RESET_MINUTES", 5))

    @property
    def allowed_origin_regex(self) -> str:
        # Subdomains (chat./account./portal./provider./staff.) AND the apex
        # http://accofinder.test origin from docs/ARCHITECTURE.md.
        return self.get(
            "CF_ALLOWED_ORIGIN_REGEX",
            r"https?://([a-z0-9.-]+\.accofinder.test|accofinder.test)(:[0-9]+)?",
        )

    def __repr__(self) -> str:  # pragma: no cover - debug helper, never logs secrets
        return (
            f"Config(env_file={str(self.env_file)!r}, db={self.db.host}:{self.db.port}/{self.db.dbname}, "
            f"port={self.port}, cookie={self.cookie_name!r})"
        )
