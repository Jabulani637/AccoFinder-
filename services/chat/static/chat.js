/* AccoFinder messenger client — vanilla JS, no build step.
 *
 * Talks to this service only: REST for the thread list / history, WS (/ws) for realtime.
 * Rules honoured from the platform brief:
 *   • every piece of DB-supplied text reaches the DOM through textContent (never innerHTML),
 *   • auto-reconnect with a 2 s backoff, resubscribing to known conversations,
 *   • optimistic send keyed by a client_ref UUID, settled by chat.message.ack,
 *   • 'read' is marked only while the thread is open AND the window has focus,
 *   • 'delivered' is marked for anything received but not shown.
 */
(() => {
  'use strict';

  const TICKS = { pending: '…', sent: '✓', delivered: '✓✓', read: '✓✓' };
  const RECONNECT_MS = 2000;
  const PING_MS = 25000;

  /* ------------------------------------------------------------------ helpers */
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const uuid = () => (window.crypto && crypto.randomUUID
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    }));
  const initials = (name) => String(name || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const avClass = (seed) => {
    let h = 0;
    const s = String(seed || '');
    for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
    return `cf-av-${Math.abs(h) % 8}`;
  };
  const clock = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };
  const dayLabel = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const today = new Date();
    const same = (a, b) => a.toDateString() === b.toDateString();
    if (same(d, today)) return 'Today';
    const y = new Date(today.getTime() - 86400000);
    if (same(d, y)) return 'Yesterday';
    return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  };

  /* -------------------------------------------------------------------- fetch */
  class Api {
    async json(path, options) {
      const res = await fetch(path, Object.assign({
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      }, options || {}));
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error((data && data.error && data.error.message) || `HTTP ${res.status}`);
        err.status = res.status;
        err.code = data && data.error && data.error.code;
        throw err;
      }
      return data;
    }

    get(path) { return this.json(path); }

    post(path, body) { return this.json(path, { method: 'POST', body: JSON.stringify(body || {}) }); }
  }

  /* --------------------------------------------------------------- websocket */
  class MessengerSocket {
    constructor({ onFrame, onState, path = '/ws' }) {
      this.onFrame = onFrame;
      this.onState = onState;
      this.path = path;
      this.socket = null;
      this.timer = null;
      this.pingTimer = null;
      this.closedByUser = false;
      this.open = false;
    }

    connect(query) {
      this.stop();
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${scheme}://${location.host}${this.path}${query ? `?${query}` : ''}`;
      this.onState('connecting');
      let socket;
      try {
        socket = new WebSocket(url);
      } catch (err) {
        this.scheduleReconnect();
        return;
      }
      this.socket = socket;
      socket.onopen = () => {
        this.open = true;
        this.onState('online');
        this.pingTimer = setInterval(() => this.send({ type: 'presence.ping' }), PING_MS);
      };
      socket.onmessage = (event) => {
        let frame;
        try {
          frame = JSON.parse(event.data);
        } catch (err) {
          return;
        }
        this.onFrame(frame);
      };
      socket.onclose = (event) => {
        this.open = false;
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        if (event.code === 4401 || event.code === 4403) {
          this.closedByUser = true;
          this.onState('unauthorized', event.code);
          return;
        }
        this.onState('offline');
        this.scheduleReconnect();
      };
      socket.onerror = () => this.onState('offline');
    }

    scheduleReconnect() {
      if (this.closedByUser || this.timer) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.connect(this.query || '');
      }, RECONNECT_MS);
    }

    send(frame) {
      if (!this.open || !this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
      this.socket.send(JSON.stringify(frame));
      return true;
    }

    stop() {
      clearTimeout(this.timer);
      clearInterval(this.pingTimer);
      this.timer = null;
      this.pingTimer = null;
      this.closedByUser = true;
      if (this.socket) {
        this.socket.onclose = null;
        try { this.socket.close(); } catch (err) { /* already gone */ }
      }
      this.socket = null;
      this.open = false;
    }
  }

  /* --------------------------------------------------------------------- app */
  class MessengerApp {
    constructor() {
      this.api = new Api();
      this.me = null;
      this.threads = new Map();      // conversation_id -> thread record
      this.order = [];               // conversation ids, most recent first
      this.activeId = null;
      this.filter = '';
      this.seq = 0;
      this.ws = new MessengerSocket({
        onFrame: (frame) => this.onFrame(frame),
        onState: (state, code) => this.onSocketState(state, code),
      });
      this.nodes = {
        gate: $('cf-gate'),
        login: $('cf-gate-login'),
        messenger: $('cf-messenger'),
        list: $('cf-thread-list'),
        empty: $('cf-thread-empty'),
        search: $('cf-thread-search'),
        head: $('cf-thread-head'),
        body: $('cf-thread-body'),
        compose: $('cf-compose'),
        input: $('cf-compose-input'),
        peerName: $('cf-peer-name'),
        peerStatus: $('cf-peer-status'),
        peerAvatar: $('cf-peer-avatar'),
        listing: $('cf-listing-link'),
        placeholder: $('cf-thread-placeholder'),
        conn: $('cf-conn'),
        connText: $('cf-conn-text'),
        back: $('cf-back'),
        refresh: $('cf-refresh'),
        summary: $('cf-thread-summary'),
      };
    }

    async start() {
      this.bindUi();
      try {
        const me = await this.api.get('/api/me');
        this.me = me.user;
      } catch (err) {
        if (err.status === 401 || err.code === 'unauthorized') return this.showGate();
        if (err.code === 'account_not_verified') return this.showGate('Verify your account to use Messages.');
        return this.showGate(err.message || 'Chat is unavailable right now.');
      }
      this.nodes.gate.hidden = true;
      this.nodes.messenger.hidden = false;
      try {
        await this.loadThreads();
      } catch (err) {
        this.toast(err.message || 'Could not load your conversations');
      }
      this.openSocket();
      const deepLink = document.body.dataset.conversation;
      const target = deepLink && this.threads.has(String(deepLink)) ? String(deepLink) : (this.order[0] || null);
      this.selectThread(target);
      return this;
    }

    showGate(message) {
      this.nodes.messenger.hidden = true;
      this.nodes.gate.hidden = false;
      if (this.nodes.login) {
        const base = this.nodes.login.dataset.login || 'http://account.accofinder.test';
        this.nodes.login.href = `${base}/login?next=${encodeURIComponent(location.href)}`;
      }
      if (message) this.nodes.gate.querySelector('.cf-auth-tag').textContent = message;
    }

    bindUi() {
      this.nodes.compose.addEventListener('submit', (event) => {
        event.preventDefault();
        this.sendCurrent();
      });
      this.nodes.search.addEventListener('input', () => {
        this.filter = this.nodes.search.value.trim().toLowerCase();
        this.renderList();
      });
      this.nodes.refresh.addEventListener('click', () => this.loadThreads().catch(() => this.toast('Refresh failed')));
      this.nodes.back.addEventListener('click', () => {
        this.nodes.messenger.dataset.pane = 'list';
        this.activeId = null;
        this.selectThread(null);
      });
      window.addEventListener('focus', () => this.markActiveRead());
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this.markActiveRead(); });
    }

    /* ----------------------------------------------------------- conversations */
    async loadThreads() {
      const data = await this.api.get('/api/conversations');
      (data.conversations || []).forEach((row) => this.upsertThread(row, true));
      this.order = (data.conversations || []).map((row) => String(row.id));
      this.renderList();
      return data;
    }

    upsertThread(row, replace) {
      const id = String(row.id);
      const existing = this.threads.get(id);
      const counterpart = row.counterpart || (existing && existing.counterpart) || null;
      const thread = existing && !replace ? existing : Object.assign({
        messages: existing ? existing.messages : [],
        loaded: existing ? existing.loaded : false,
        unread: 0,
      }, {
        id,
        listing_id: row.listing_id,
        counterpart,
        listing: row.listing || (existing && existing.listing),
        last_message: row.last_message !== undefined ? row.last_message : (existing && existing.last_message),
        last_seq: row.last_seq || (existing && existing.last_seq) || 0,
        unread: row.unread_count !== undefined ? row.unread_count : (existing ? existing.unread : 0),
      });
      this.threads.set(id, thread);
      return thread;
    }

    threadOrEmpty(id) {
      return this.threads.get(String(id)) || null;
    }

    renderList() {
      const list = this.nodes.list;
      while (list.firstChild) list.removeChild(list.firstChild);
      const ids = this.order.filter((id) => {
        if (!this.filter) return true;
        const thread = this.threads.get(id) || {};
        const name = ((thread.counterpart || {}).full_name || '');
        const preview = ((thread.last_message || {}).body || '');
        return `${name} ${preview}`.toLowerCase().includes(this.filter);
      });
      ids.forEach((id) => {
        const thread = this.threads.get(id);
        if (!thread) return;
        const row = el('li', 'cf-threadrow');
        row.dataset.id = id;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(id === String(this.activeId)));

        const avatar = el('div', `cf-avatar ${avClass((thread.counterpart || {}).avatar_seed)}`);
        avatar.appendChild(el('span', null, initials((thread.counterpart || {}).full_name)));
        const dot = el('span', `cf-dot${(thread.counterpart || {}).online ? ' online' : ''}`);
        dot.title = (thread.counterpart || {}).online ? 'Active now' : 'Offline';
        avatar.appendChild(dot);
        row.appendChild(avatar);

        const main = el('div', 'cf-thread-main');
        main.appendChild(el('div', 'cf-thread-name', (thread.counterpart || {}).full_name || 'Conversation'));
        const last = thread.last_message;
        const preview = last ? `${last.sender_id === (this.me && this.me.id) ? 'You: ' : ''}${last.body}` : 'No messages yet';
        main.appendChild(el('div', `cf-thread-preview${thread.unread ? ' unread' : ''}`, preview));
        row.appendChild(main);

        const meta = el('div', 'cf-thread-meta');
        meta.appendChild(el('span', 'cf-thread-time', clock(last && last.created_at)));
        if (thread.unread) meta.appendChild(el('span', 'cf-unread', thread.unread));
        row.appendChild(meta);

        row.addEventListener('click', () => this.selectThread(id));
        list.appendChild(row);
      });
      this.nodes.empty.hidden = ids.length > 0;
      this.renderSummary();
    }

    /** "3 conversations · 5 unread" beside the heading, plus the unread count in the tab title. */
    renderSummary() {
      let unread = 0;
      let unreadThreads = 0;
      this.order.forEach((id) => {
        const thread = this.threads.get(id);
        if (thread && thread.unread) { unread += thread.unread; unreadThreads += 1; }
      });
      const count = this.order.length;
      if (this.nodes.summary) {
        if (!count) {
          this.nodes.summary.textContent = 'No conversations yet';
        } else {
          const noun = count === 1 ? 'conversation' : 'conversations';
          const people = unreadThreads === 1 ? 'person' : 'people';
          this.nodes.summary.textContent = unread > 0
            ? `${count} ${noun} · ${unread} unread from ${unreadThreads} ${people}`
            : `${count} ${noun} · all read`;
        }
      }
      document.title = unread > 0 ? `(${unread}) Messages · AccoFinder` : 'Messages · AccoFinder';
    }

    /* ------------------------------------------------------------------ thread */
    selectThread(id) {
      this.activeId = id;
      this.nodes.messenger.dataset.pane = id ? 'thread' : 'list';
      const thread = id ? this.threadOrEmpty(id) : null;
      this.nodes.head.hidden = !thread;
      this.nodes.compose.hidden = !thread;
      this.nodes.placeholder.hidden = Boolean(thread);
      if (!thread) {
        this.clearBody();
        this.renderList();
        return;
      }
      const peer = thread.counterpart || {};
      this.nodes.peerName.textContent = peer.full_name || 'Conversation';
      this.nodes.peerAvatar.className = `cf-avatar ${avClass(peer.avatar_seed)}`;
      this.nodes.peerAvatar.textContent = initials(peer.full_name);
      this.nodes.peerStatus.textContent = peer.online ? 'Active now' : 'Offline';
      if (thread.listing && thread.listing.title) {
        this.nodes.listing.hidden = false;
        this.nodes.listing.textContent = thread.listing.title;
        this.nodes.listing.href = `http://accofinder.test/listing/${thread.listing.id}`;
        this.nodes.listing.classList.add('cf-listing-chip');
      } else {
        this.nodes.listing.hidden = true;
      }
      this.renderList();
      this.loadHistory(thread).finally(() => {
        this.renderThread(thread);
        this.markActiveRead();
      });
      if (this.ws.open) this.ws.send({ type: 'conversations.subscribe', conversation_ids: [Number(id)] });
    }

    async loadHistory(thread) {
      if (thread.loaded) return thread;
      const data = await this.api.get(`/api/conversations/${thread.id}/messages?after_seq=0&limit=100`);
      thread.messages = (data.messages || []).map((m) => this.normalize(m));
      thread.loaded = true;
      thread.unread = 0;
      return thread;
    }

    normalize(message) {
      return Object.assign({ pending: false, client_ref: null }, message);
    }

    clearBody() {
      const body = this.nodes.body;
      while (body.firstChild) body.removeChild(body.firstChild);
      body.appendChild(this.nodes.placeholder);
    }

    renderThread(thread) {
      this.clearBody();
      let lastDay = '';
      thread.messages.forEach((message) => {
        const day = dayLabel(message.created_at);
        if (day && day !== lastDay) {
          this.nodes.body.appendChild(el('div', 'cf-daysep', day));
          lastDay = day;
        }
        this.nodes.body.appendChild(this.bubble(message));
      });
      this.scrollToEnd();
    }

    bubble(message) {
      const mine = message.sender_id === (this.me && this.me.id);
      const row = el('div', `cf-row${mine ? ' mine' : ''}`);
      row.dataset.messageId = String(message.id || message.client_ref || (++this.seq));
      if (!mine) {
        const avatar = el('div', `cf-avatar ${avClass(message.sender_seed)}`);
        avatar.textContent = initials(message.sender_name);
        row.appendChild(avatar);
      }
      const bubble = el('div', `cf-bubble${message.pending ? ' pending' : ''}${message.failed ? ' failed' : ''}`, message.body);
      bubble.title = clock(message.created_at);
      row.appendChild(bubble);
      if (mine) {
        const status = message.pending ? 'pending' : (message.status || 'sent');
        row.appendChild(el('span', `cf-ticks${status === 'read' ? ' read' : ''}`, TICKS[status] || TICKS.sent));
      }
      return row;
    }

    appendMessage(thread, message) {
      thread.messages.push(message);
      if (String(this.activeId) !== String(thread.id)) return;
      const row = this.bubble(message);
      this.nodes.body.appendChild(row);
      this.scrollToEnd();
    }

    scrollToEnd() {
      const body = this.nodes.body;
      body.scrollTop = body.scrollHeight;
    }

    findMessage(thread, predicate) {
      return thread.messages.filter(predicate)[0] || null;
    }

    rerenderRow(message) {
      if (String(this.activeId) !== String(message.conversation_id)) return;
      const key = String(message.id);
      const row = this.nodes.body.querySelector(`[data-message-id="${key}"]`);
      if (!row) return;
      this.nodes.body.replaceChild(this.bubble(message), row);
    }

    /* ------------------------------------------------------------------ sending */
    sendCurrent() {
      const input = this.nodes.input;
      const body = input.value.trim();
      const thread = this.activeId ? this.threadOrEmpty(this.activeId) : null;
      if (!body || !thread) return;
      const clientRef = uuid();
      const optimistic = {
        id: null,
        client_ref: clientRef,
        conversation_id: thread.id,
        sender_id: this.me.id,
        seq: null,
        body,
        status: 'sent',
        pending: true,
        created_at: new Date().toISOString(),
      };
      const sent = this.ws.send({
        type: 'chat.message.send', conversation_id: Number(thread.id), body, client_ref: clientRef,
      });
      if (!sent) {
        optimistic.failed = true;
        optimistic.pending = false;
        this.toast('Not connected — your message was not sent');
      }
      this.appendMessage(thread, optimistic);
      thread.last_message = optimistic;
      input.value = '';
      input.focus();
      this.renderList();
    }

    /* ------------------------------------------------------------- status marks */
    markActiveRead() {
      const thread = this.activeId ? this.threadOrEmpty(this.activeId) : null;
      if (!thread || !this.ws.open) return;
      if (document.hidden || !document.hasFocus()) return;
      let changed = false;
      thread.messages.slice(-60).forEach((message) => {
        if (message.sender_id === this.me.id || message.pending) return;
        if (message.status === 'read') return;
        this.ws.send({ type: 'chat.status.mark', message_id: message.id, status: 'read' });
        message.status = 'read';
        changed = true;
      });
      if (changed && thread.unread) {
        thread.unread = 0;
        this.renderList();
      }
    }

    markDelivered(message) {
      if (!this.ws.open || message.sender_id === this.me.id) return;
      this.ws.send({ type: 'chat.status.mark', message_id: message.id, status: 'delivered' });
    }

    /* ------------------------------------------------------------------- frames */
    onSocketState(state, code) {
      const banner = this.nodes.conn;
      const text = this.nodes.connText;
      if (state === 'online') {
        banner.hidden = true;
        banner.dataset.state = 'online';
      } else if (state === 'connecting') {
        banner.hidden = false;
        banner.dataset.state = 'connecting';
        text.textContent = 'Connecting…';
      } else if (state === 'unauthorized') {
        banner.hidden = true;
        this.showGate(code === 4403 ? 'Verify your account to use Messages.' : 'Your session expired — log in again.');
      } else {
        banner.hidden = false;
        banner.dataset.state = 'offline';
        text.textContent = 'Disconnected — retrying in 2 s…';
      }
    }

    openSocket() {
      const ids = this.order.join(',');
      this.ws.query = ids ? `conversations=${ids}` : '';
      this.ws.closedByUser = false;
      this.ws.connect(this.ws.query);
    }

    onFrame(frame) {
      if (!frame || typeof frame.type !== 'string') return;
      if (frame.v !== undefined && Number(frame.v) !== 1) {
        this.toast('Unsupported event envelope version');
        return;
      }
      const payload = frame.payload || {};
      switch (frame.type) {
        case 'chat.message.new': this.onNewMessage(payload, frame); break;
        case 'chat.message.ack': this.onAck(payload); break;
        case 'chat.message.status': this.onStatus(payload, frame); break;
        case 'chat.presence': this.onPresence(payload); break;
        case 'chat.typing': this.onTyping(payload); break;
        case 'connection.ready': this.onReady(payload); break;
        case 'presence.pong': break;
        case 'error': this.onErrorFrame(payload); break;
        default: break;
      }
    }

    onNewMessage(payload, frame) {
      const thread = this.threadOrEmpty(payload.conversation_id);
      if (!thread) {
        // Conversation created elsewhere (web app / portal): pull the list, then replay.
        this.loadThreads()
          .then(() => {
            const known = this.threadOrEmpty(payload.conversation_id);
            if (known) this.onNewMessage(payload, frame);
          })
          .catch(() => this.toast('Could not refresh conversations'));
        return;
      }
      if (thread.messages.some((m) => m.id && m.id === payload.message_id)) return;
      const mine = payload.sender_id === this.me.id;
      const viewing = String(this.activeId) === String(thread.id) && !document.hidden && document.hasFocus();
      const message = {
        id: payload.message_id,
        client_ref: null,
        conversation_id: payload.conversation_id,
        sender_id: payload.sender_id,
        sender_name: mine ? this.me.full_name : (thread.counterpart || {}).full_name,
        sender_seed: mine ? this.me.avatar_seed : (thread.counterpart || {}).avatar_seed,
        seq: payload.seq,
        body: payload.body,
        status: 'sent',
        created_at: (frame && frame.ts) || new Date().toISOString(),
        delivered_at: null,
        read_at: null,
      };
      if (viewing && !mine) {
        message.status = 'read';
        thread.unread = 0;
      } else if (!mine) {
        thread.unread += 1;
      }
      thread.last_message = message;
      thread.last_seq = Math.max(thread.last_seq || 0, payload.seq || 0);
      this.appendMessage(thread, message);
      this.renderList();
      if (!mine && !viewing) this.markDelivered(message);
      if (typeof window.cfToast === 'function' && !mine && !viewing) {
        window.cfToast(`New message from ${(thread.counterpart || {}).full_name || 'someone'}`);
      }
    }

    onAck(payload) {
      const thread = this.threadOrEmpty(payload.conversation_id);
      if (!thread) return;
      const pending = this.findMessage(thread, (m) => m.client_ref && m.client_ref === payload.client_ref);
      if (pending) {
        pending.id = payload.message_id;
        pending.seq = payload.seq;
        pending.status = payload.status || 'sent';
        pending.created_at = payload.created_at || pending.created_at;
        pending.pending = false;
      } else {
        thread.messages.push(this.normalize(Object.assign({ pending: false, client_ref: null }, {
          id: payload.message_id,
          conversation_id: payload.conversation_id,
          sender_id: this.me.id,
          sender_name: this.me.full_name,
          sender_seed: this.me.avatar_seed,
          seq: payload.seq,
          body: payload.body,
          status: payload.status || 'sent',
          created_at: payload.created_at,
        })));
      }
      thread.last_message = pending || thread.messages[thread.messages.length - 1];
      thread.last_seq = Math.max(thread.last_seq || 0, payload.seq || 0);
      if (String(this.activeId) === String(thread.id)) {
        this.renderThread(thread);
      }
      this.renderList();
    }

    onStatus(payload, frame) {
      const at = payload.at || (frame && frame.ts);
      let touched = false;
      this.threads.forEach((thread) => {
        thread.messages.forEach((message) => {
          if (message.id !== payload.message_id) return;
          const rank = { sent: 0, delivered: 1, read: 2 };
          if ((rank[payload.status] || 0) >= (rank[message.status] || 0)) {
            message.status = payload.status;
            if (payload.status === 'delivered') message.delivered_at = at;
            if (payload.status === 'read') message.read_at = at;
            touched = true;
            this.rerenderRow(message);
          }
        });
        if (thread.last_message && thread.last_message.id === payload.message_id) {
          thread.last_message.status = payload.status;
        }
      });
      if (touched) this.renderList();
    }

    onPresence(payload) {
      this.threads.forEach((thread) => {
        if (!thread.counterpart) return;
        if (String(thread.counterpart.user_id) !== String(payload.user_id)) return;
        thread.counterpart.online = Boolean(payload.online);
        if (String(this.activeId) === String(thread.id)) {
          this.nodes.peerStatus.textContent = payload.online ? 'Active now' : 'Offline';
        }
      });
      this.renderList();
    }

    onTyping(payload) {
      const thread = this.threadOrEmpty(payload.conversation_id);
      if (!thread || String(this.activeId) !== String(thread.id)) return;
      const peer = thread.counterpart || {};
      this.nodes.peerStatus.textContent = payload.typing ? `${peer.full_name || 'They'} is typing…`
        : (peer.online ? 'Active now' : 'Offline');
    }

    onReady(payload) {
      if (!payload || !payload.subscribed) return;
      this.nodes.conn.hidden = true;
    }

    onErrorFrame(payload) {
      if (payload && payload.client_ref) {
        const thread = Array.from(this.threads.values()).filter((t) => t.messages.some((m) => m.client_ref === payload.client_ref))[0];
        if (thread) {
          const pending = this.findMessage(thread, (m) => m.client_ref === payload.client_ref);
          if (pending) {
            pending.pending = false;
            pending.failed = true;
            this.renderThread(thread);
          }
        }
      }
      this.toast((payload && payload.message) || 'The message was rejected');
    }

    toast(message) {
      if (typeof window.cfToast === 'function') window.cfToast(message);
      else if (window.console) console.warn('[chat]', message);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { window.cfChat = new MessengerApp().start(); });
  } else {
    window.cfChat = new MessengerApp().start();
  }
})();
