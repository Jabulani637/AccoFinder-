"""Composition root for the AccoFinder chat service (``python -m uvicorn app.main:app``).

Wires, in dependency order: Config → Database → Repositories → AuthService → ChatHub →
ChatService → routers. Everything hangs off ``app.state`` so the API modules stay thin,
and the JSON error shape from CONTRACTS §4 is produced by the handlers registered here.
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import AsyncIterator

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api import internal, pages, rest, ws
from app.core.config import Config
from app.core.db import Database
from app.core.errors import ApiError
from app.core.identity_client import IdentityClient
from app.core.log import Logger
from app.repositories.conversation_repo import ConversationRepository
from app.repositories.message_repo import MessageRepository
from app.repositories.presence_repo import PresenceRepository
from app.services.auth import AuthService
from app.services.chat_hub import ChatHub
from app.services.chat_service import ChatService

log = logging.getLogger("chat")

SERVICE_TITLE = "AccoFinder chat"
SERVICE_VERSION = "1.0.0"


# The header set this desk answers with, on every HTTP response. It is deliberately not a general
# ``default-src``/``script-src`` CSP: ``app/api/pages.py`` renders the login and error pages with
# inline ``<script>`` blocks (passkey and CSRF wiring), so a script-source policy added here would
# break sign-in on the strength of a header nobody audited. What is here cannot break anything and
# still closes real holes: the desk refuses to be framed, stops MIME sniffing, keeps the referrer off
# peer desks, and forbids ``object``/``base``/cross-origin form targets.
SECURITY_HEADERS = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "content-security-policy": "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
}


class ChatApplication:
    """Builds the FastAPI app; kept as a class so tests can re-assemble the graph."""

    def __init__(self, config: Config | None = None) -> None:
        self.config = config or Config.load()
        Logger.configure(self.config.service_name, self.config.log_level)

    # ------------------------------------------------------------------ plumbing
    def build_repos(self, db: Database, identity: IdentityClient) -> dict[str, object]:
        """SQL-only repositories; identity is a separate HTTP collaborator (CONTRACTS §1)."""
        return {
            "conversations": ConversationRepository(db, identity),
            "messages": MessageRepository(db),
            "presence": PresenceRepository(db),
        }

    def build_app(self) -> FastAPI:
        config = self.config
        db = Database(config.db)
        identity = IdentityClient(config)
        repos = self.build_repos(db, identity)
        conversations: ConversationRepository = repos["conversations"]  # type: ignore[assignment]
        messages: MessageRepository = repos["messages"]  # type: ignore[assignment]
        presence: PresenceRepository = repos["presence"]  # type: ignore[assignment]

        auth = AuthService(identity, config)
        hub = ChatHub(config, auth, conversations, messages, presence)
        chat = ChatService(conversations, messages, presence, identity, hub=hub)

        @asynccontextmanager
        async def lifespan(app: FastAPI) -> AsyncIterator[None]:
            await hub.reset_presence_on_startup()
            log.info("%s %s listening on http://%s:%s (db %s:%s/%s, cookie %s, verified=%s, "
                     "identity=%s ttl=%ss)",
                     SERVICE_TITLE, SERVICE_VERSION, config.host, config.port, config.db.host,
                     config.db.port, config.db.dbname, config.cookie_name, config.require_verified,
                     config.account_api_url, config.identity_cache_ttl)
            yield
            hub.sockets.clear()
            hub.connections.clear()
            db.close()
            log.info("%s stopped", SERVICE_TITLE)

        docs = config.docs_enabled
        app = FastAPI(
            title=SERVICE_TITLE,
            version=SERVICE_VERSION,
            description="Real-time seeker ↔ landlord messaging (chat.accofinder.test).",
            lifespan=lifespan,
            # None is FastAPI's "do not mount this route at all", so a production caller gets the same
            # 404 it gets for any path the desk never had, rather than a 401 that advertises a door.
            docs_url="/docs" if docs else None,
            redoc_url="/redoc" if docs else None,
            openapi_url="/openapi.json" if docs else None,
        )
        app.state.config = config
        app.state.db = db
        app.state.identity = identity
        app.state.conversations = conversations
        app.state.messages = messages
        app.state.presence = presence
        app.state.auth = auth
        app.state.hub = hub
        app.state.chat = chat

        app.add_middleware(
            CORSMiddleware,
            allow_origin_regex=config.allowed_origin_regex,
            allow_credentials=True,
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
            allow_headers=["*"],
        )

        # Added after CORS so this wrapper sits outside it and its headers travel on the responses CORS
        # produced too. ``setdefault`` rather than assignment, so a route that states its own value
        # still wins. Websocket traffic is untouched: BaseHTTPMiddleware only sees http scopes, which
        # matters here because the socket is the service.
        @app.middleware("http")
        async def add_security_headers(request: Request, call_next):
            response = await call_next(request)
            for name, value in SECURITY_HEADERS.items():
                response.headers.setdefault(name, value)
            if config.is_production:
                # One day, not a year: docs/deploy-azure.md §11K's http-scheme defect is six days old,
                # and a long pin is a trap for a host that is still reached over plain http somewhere.
                # No includeSubDomains and no preload, for the same reason.
                response.headers.setdefault("strict-transport-security", "max-age=86400")
            return response

        self.register_error_handlers(app)
        self.mount_static(app)
        app.include_router(rest.router)
        app.include_router(internal.router)
        app.include_router(pages.router)
        app.include_router(ws.router)
        return app

    # ------------------------------------------------------------------- errors
    @staticmethod
    def register_error_handlers(app: FastAPI) -> None:
        @app.exception_handler(ApiError)
        async def _api_error(_: Request, exc: ApiError) -> JSONResponse:
            log.info("request rejected %s %s: %s", exc.status, exc.code, exc.message)
            return JSONResponse(exc.to_dict(), status_code=exc.status)

        @app.exception_handler(RequestValidationError)
        async def _validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
            first = (exc.errors() or [{}])[0]
            loc = ".".join(str(part) for part in first.get("loc", [])[1:]) or "body"
            return JSONResponse(
                {"error": {"code": "invalid_request",
                           "message": f"{loc}: {first.get('msg', 'invalid request')}"}}
                if loc else {"error": {"code": "invalid_request", "message": "Invalid request"}},
                status_code=400,
            )

        @app.exception_handler(StarletteHTTPException)
        async def _http_error(_: Request, exc: StarletteHTTPException) -> JSONResponse:
            if exc.status_code in (401, 403, 404):
                codes = {401: "unauthorized", 403: "forbidden", 404: "not_found"}
                return JSONResponse(
                    {"error": {"code": codes[exc.status_code],
                               "message": str(exc.detail or codes[exc.status_code])}},
                    status_code=exc.status_code,
                )
            return JSONResponse({"error": {"code": "http_error", "message": str(exc.detail)}},
                                status_code=exc.status_code)

        @app.exception_handler(Exception)
        async def _unexpected(_: Request, exc: Exception) -> JSONResponse:
            log.exception("unhandled error: %s", exc)
            return JSONResponse({"error": {"code": "internal_error",
                                           "message": "Chat service error"}},
                                status_code=500)

    # ------------------------------------------------------------------- static
    @staticmethod
    def mount_static(app: FastAPI) -> None:
        """``/static`` = the shared design system, ``/assets`` = this service's own files."""
        config: Config = app.state.config
        shared_ui = config.shared_ui_dir
        if shared_ui.is_dir():
            app.mount("/static", StaticFiles(directory=str(shared_ui)), name="shared-ui")
        else:  # pragma: no cover - only when the repo layout moved
            log.warning("shared UI directory missing: %s", shared_ui)
        if config.static_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=str(config.static_dir)), name="chat-assets")


def create_app(config: Config | None = None) -> FastAPI:
    return ChatApplication(config).build_app()


app = create_app()


__all__ = ["ChatApplication", "app", "create_app"]
