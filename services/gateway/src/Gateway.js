'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

/**
 * AccoFinder edge router (facebook.com-style): one listener on :80 that maps
 * subdomains of accofinder.test to the independent services. Also serves
 * /static/* from the shared UI design system. Zero dependencies on purpose.
 *
 * An unknown subdomain is a 404, not a silent trip to the web app: serving one
 * service under another's name looks healthy while the page, its cookie and its
 * links are all wrong. Only a bare or IP Host (a probe, a LAN address) falls back.
 */

/** RFC 7230 §6.1: connection-specific headers belong to one hop, never the next. */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

class Gateway {
  constructor({ port = 80, routes = {}, staticDirs = {}, upstreamTimeoutMs = 30000, trustProxyProto = false, domain = 'accofinder.test' } = {}) {
    this.port = port;
    this.routes = routes;
    this.staticDirs = staticDirs;
    this.upstreamTimeoutMs = upstreamTimeoutMs;
    this.trustProxyProto = trustProxyProto;
    this.domain = String(domain || '').toLowerCase();
    this.mime = { '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };
  }

  /**
   * The service a Host header names, or null for a name nobody owns.
   *
   * The apex is the whole domain, not a first label, so it is recognised before
   * the subdomain lookup. A bare name, `localhost` or an IP is a probe rather
   * than a service (the platform has no Host-less tenant), so those keep
   * answering from the apex too.
   */
  resolveTarget(host) {
    const name = String(host || '').split(':')[0].toLowerCase();
    if (name === this.domain) {
      return this.routes.apex;
    }
    const sub = name.split('.')[0];
    if (sub === '' || sub === 'localhost' || /^\d+$/.test(sub)) {
      return this.routes.apex;
    }
    return this.routes[sub] || null;
  }

  /**
   * Paths that belong between services rather than to a browser: the §8 machine surface, and the
   * outbox pull that only a consumer with a cursor and a token ever calls.
   *
   * Matched on the raw request line the way Node gives it, so `/internal` and `/internal/` are both
   * caught while `/api/internal-notes` is not. A request whose path was written with encoded slashes
   * (`%2Finternal`) is answered by the services themselves and not routed here at all — this is an
   * edge rule, and every path below it is already token-guarded behind it.
   */
  static isMachinePath(url) {
    const path = String(url || '').split('?')[0];
    return path === '/internal' || path.startsWith('/internal/') || path === '/api/events' || path.startsWith('/api/events/');
  }

  /**
   * The headers a service receives. The original Host is kept: the connection
   * target is `opts.host`/`opts.port`, so rewriting Host to 127.0.0.1:<port> is
   * not needed to route — and it is actively harmful, because account, web and
   * portal derive the cookie domain and the handoff-ticket audience from it.
   * X-Forwarded-For is replaced, not appended: the client's copy is unverified.
   */
  forwardedHeaders(req) {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower.startsWith('x-forwarded-')) { continue; }
      headers[name] = value;
    }
    headers['x-forwarded-for'] = req.socket.remoteAddress || '';
    headers['x-forwarded-host'] = req.headers.host || '';
    headers['x-forwarded-proto'] = this.forwardedProto(req);

    return headers;
  }

  /**
   * The scheme the browser used. Behind a TLS terminator this socket is plain
   * http, so the only source of "https" is the ingress's own header — trusted
   * only when the operator says an ingress strips the client's copy. Off by
   * default, because an untrusted header would let a client claim https.
   */
  forwardedProto(req) {
    if (this.trustProxyProto) {
      const value = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      if (value === 'https' || value === 'http') { return value; }
    }
    return req.socket.encrypted ? 'https' : 'http';
  }

  fail(res, target, error) {
    if (error && error.code !== 'ECONNRESET') {
      console.error(`[gateway] ${target.name} upstream failed: ${error.code || error.message}`);
    }
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded) {
      res.end(`${target.name} is not running (port ${target.port}). Start the services it needs with tools\\phone-preview.cmd`);
    }
  }

  serveStatic(req, res) {
    const rel = req.url.replace(/^\/static\//, '');
    const root = path.normalize(this.staticDirs.ui);
    const file = path.normalize(path.join(root, ...rel.replace(/^ui\//, '').split('/')));
    // A prefix test would accept a sibling such as shared/ui2 when the request is
    // /static/../ui2/x; only this directory and its descendants are ours to serve.
    const inside = file === root || file.startsWith(root + path.sep);
    if (inside && fs.existsSync(file) && !fs.statSync(file).isDirectory()) {
      res.writeHead(200, { 'content-type': this.mime[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      fs.createReadStream(file).pipe(res);
      return;
    }
    // Not in the design system — each service mounts its own public/ under
    // /static too, so let the upstream answer it.
    this.proxy(req, res);
  }

  proxy(req, res) {
    const target = this.resolveTarget(req.headers.host);
    const opts = {
      host: '127.0.0.1',
      port: target.port,
      path: req.url,
      method: req.method,
      headers: this.forwardedHeaders(req),
    };
    if (target.prefix) opts.path = req.url.replace(/^\//, '/' + target.prefix.replace(/^\//, ''));

    const upstream = http.request(opts, (up) => {
      // An IncomingMessage has its own error channel: a reset mid-body used to
      // throw here, outside every try/catch, and take the whole gateway down.
      up.on('error', (error) => this.fail(res, target, error));
      up.on('aborted', () => res.destroy());
      res.writeHead(up.statusCode, { ...up.headers, 'x-acco-service': target.name });
      up.pipe(res);
    });

    upstream.setTimeout(this.upstreamTimeoutMs, () => {
      upstream.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' }));
    });
    upstream.on('error', (error) => this.fail(res, target, error));
    // A hung backend must not hold the client's socket, and a client that walks
    // away must not leave the upstream request running.
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => {
      if (!res.writableEnded) { upstream.destroy(); }
    });
    req.pipe(upstream);
  }

  listen() {
    this.server = http.createServer((req, res) => {
      if (!this.resolveTarget(req.headers.host)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Unknown host.');
        return;
      }
      /**
       * Service-to-service paths never cross this edge.
       *
       * `/internal/…` is CONTRACTS §8: the caller is another AccoFinder service holding
       * `CF_INTERNAL_SECRET`, and every one of those routes is token-guarded in its own service. This
       * line is not the authorisation — it is the refusal to route the request at all, so that a
       * browser, a scanner, or a desk that one day forgets its guard cannot reach a state machine whose
       * actor header (`X-Acting-User`) is a peer's assertion rather than a session. Answering 404 here
       * also keeps the routes undiscoverable from the public hostnames instead of merely denied.
       */
      if (Gateway.isMachinePath(req.url)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not found.');
        return;
      }
      if (req.url.startsWith('/static/')) { this.serveStatic(req, res); return; }
      this.proxy(req, res);
    });
    // WebSocket tunnel: only chat has one. The client's forwarding headers are
    // dropped and replaced, and Host is written once — copying rawHeaders and
    // appending a second X-Forwarded-Host produced two conflicting values.
    this.server.on('upgrade', (req, clientSocket, head) => {
      const target = this.resolveTarget(req.headers.host);
      /**
       * The same edge rule as the request line, stated again because `upgrade` does not pass through
       * it: a socket that tunnels is not a page asking for a file. Chat's own `/ws` is the only
       * upgrade this gateway serves, and `/internal` on that host is a machine route — the reason the
       * check sits before the connection is made rather than inside it.
       */
      if (!target || target.name !== 'chat' || Gateway.isMachinePath(req.url)) {
        clientSocket.destroy();
        return;
      }
      const upstream = net.connect(target.port, '127.0.0.1', () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const lower = req.rawHeaders[i].toLowerCase();
          if (lower === 'host' || lower.startsWith('x-forwarded-')) { continue; }
          lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        lines.push(`Host: ${req.headers.host || `127.0.0.1:${target.port}`}`);
        lines.push(`X-Forwarded-Host: ${req.headers.host || ''}`);
        lines.push(`X-Forwarded-For: ${req.socket.remoteAddress || ''}`);
        upstream.write(lines.join('\r\n') + '\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket); clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    this.server.listen(this.port, () => console.log(`[gateway] :${this.port} ->`, Object.entries(this.routes).map(([s, t]) => `${s}.${this.domain}:${t.port}`).join(', ')));
  }
}

const ROUTES = {
  apex:   { name: 'web',    port: 3020 },
  www:    { name: 'web',    port: 3020 },
  account:{ name: 'account',port: 8000 },
  chat:   { name: 'chat',   port: 4000 },
  portal: { name: 'portal', port: 3100 },
  staff:  { name: 'staff',  port: 3200 },
  provider: { name: 'provider', port: 3300 },
  notify: { name: 'notify', port: 3400 },
  pay:    { name: 'payments', port: 3500 },
  maps:   { name: 'maps',   port: 3600 },
  ops:    { name: 'ops',    port: 3700 },
};

if (require.main === module) {
  new Gateway({
    port: Number(process.env.CF_PORT || 80),
    routes: ROUTES,
    staticDirs: { ui: path.join(__dirname, '..', '..', '..', 'shared', 'ui') },
    upstreamTimeoutMs: Number(process.env.CF_GATEWAY_TIMEOUT_MS || 30000),
    trustProxyProto: /^(1|true|yes)$/i.test(String(process.env.CF_GATEWAY_TRUST_PROTO || '').trim()),
    domain: process.env.CF_DEV_DOMAIN || 'accofinder.test',
  }).listen();
}
module.exports = { Gateway };
