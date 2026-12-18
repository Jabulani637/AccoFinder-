"""The messenger page: ``GET /`` as a single server-rendered HTML document.

Kept intentionally dumb — it emits the shell only (navbar mount point, two panes, compose
box) and lets ``/assets/chat.js`` do everything over REST + ``/ws``. Design-system CSS comes
from the ``/static`` mount of ``shared/ui``; page CSS/JS come from ``/assets`` so no page
carries inline styles (CONVENTIONS.md).
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse

router = APIRouter(tags=["ui"])

PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Messages &middot; AccoFinder</title>
<link rel="stylesheet" href="/static/accofinder.css">
<link rel="stylesheet" href="/assets/chat.css">
<link rel="icon" href="data:,">
</head>
<body class="cf-chat-body" data-account-url="{account_url}" data-web-url="{web_url}" data-ws-close-unauthorized="{ws_unauthorized}" data-conversation="{conversation}">
<div id="cf-nav" data-app="chat"></div>

<div id="cf-conn" class="cf-conn" hidden><span class="cf-conn-dot"></span><span id="cf-conn-text">Connecting…</span></div>

<!-- signed-out gate (navbar.js style login card) -->
<div id="cf-gate" class="cf-auth-wrap" hidden>
  <div class="cf-auth-card">
    <div class="cf-auth-brand">accofinder</div>
    <div class="cf-auth-tag">Messages are signed in with your AccoFinder account.</div>
    <div class="cf-card"><div class="cf-card-body">
      <p class="muted">Log in once and every AccoFinder subdomain — including this one — shares the session.</p>
      <a id="cf-gate-login" class="cf-btn cf-btn-primary cf-btn-block" data-login="{account_url}">Log in</a>
    </div></div>
  </div>
</div>

<main id="cf-messenger" class="cf-messenger" hidden>
  <!-- left: conversation list -->
  <aside class="cf-threads" aria-label="Conversations">
    <header class="cf-threads-head">
      <div class="cf-threads-title">
        <h1>Chats</h1>
        <div id="cf-thread-summary" class="small muted" aria-live="polite">Loading…</div>
      </div>
      <button id="cf-refresh" class="cf-icon-btn" type="button" title="Refresh">&#8635;</button>
    </header>
    <div class="cf-search"><input id="cf-thread-search" class="cf-input" type="search" placeholder="Search chats" autocomplete="off"></div>
    <ul id="cf-thread-list" class="cf-threadlist" role="listbox" aria-label="Conversations"></ul>
    <div id="cf-thread-empty" class="cf-empty" hidden>
      <p>No conversations yet.</p>
      <p class="small muted">Open a listing on AccoFinder and message the accommodation provider about it.</p>
    </div>
  </aside>

  <!-- right: thread -->
  <section class="cf-pane" aria-label="Conversation">
    <header id="cf-thread-head" class="cf-pane-head" hidden>
      <button id="cf-back" class="cf-icon-btn cf-back" type="button" title="Back">&#8249;</button>
      <div id="cf-peer-avatar" class="cf-avatar cf-av-0" aria-hidden="true"></div>
      <div class="grow">
        <div id="cf-peer-name" class="cf-peer-name"></div>
        <div id="cf-peer-status" class="cf-peer-status small muted"></div>
      </div>
      <a id="cf-listing-link" class="cf-chip" href="/?#listing" hidden></a>
    </header>

    <div id="cf-thread-body" class="cf-thread-body">
      <div id="cf-thread-placeholder" class="cf-empty">
        <h2>AccoFinder Messages</h2>
        <p class="muted">Pick a conversation to start.</p>
      </div>
    </div>

    <form id="cf-compose" class="cf-compose" autocomplete="off" hidden>
      <input id="cf-compose-input" class="cf-input cf-compose-input" type="text"
             placeholder="Aa" maxlength="4000" aria-label="Message">
      <button class="cf-btn cf-btn-primary cf-send" type="submit" title="Send">
        <span aria-hidden="true">&#10148;</span><span class="cf-send-label">Send</span>
      </button>
    </form>
  </section>
</main>

<noscript><p class="cf-empty">AccoFinder Messages needs JavaScript.</p></noscript>
<script src="/static/navbar.js"></script>
<script src="/assets/chat.js"></script>
</body>
</html>
"""


class MessengerPage:
    """Renders the messenger shell with service-specific links injected."""

    def __init__(self, account_url: str, ws_unauthorized: int = 4401, web_url: str = "") -> None:
        self.account_url = account_url.rstrip("/")
        self.web_url = (web_url or "").rstrip("/")
        self.ws_unauthorized = ws_unauthorized

    def render(self, conversation: str = "") -> str:
        return PAGE.format(
            account_url=self.account_url,
            web_url=self.web_url,
            ws_unauthorized=self.ws_unauthorized,
            conversation=conversation,
        )


@router.get("/", response_class=HTMLResponse, include_in_schema=False)
def messenger(request: Request) -> HTMLResponse:
    config = request.app.state.config
    return HTMLResponse(MessengerPage(config.account_url, web_url=config.web_url).render())


@router.get("/conversation/{conversation_id}", response_class=HTMLResponse, include_in_schema=False)
def conversation_page(request: Request, conversation_id: str) -> HTMLResponse:
    """The deep link portal and web send their users to; the shell opens that thread."""
    if not conversation_id.isdigit():
        raise HTTPException(status_code=404, detail="No such conversation")
    config = request.app.state.config
    page = MessengerPage(config.account_url, web_url=config.web_url)
    return HTMLResponse(page.render(conversation=conversation_id))


@router.get("/messages", response_class=HTMLResponse, include_in_schema=False)
def messages_alias(request: Request) -> HTMLResponse:
    """Navbar links to ``/messages``; the messenger lives at ``/``."""
    return messenger(request)


__all__ = ["MessengerPage", "router"]
