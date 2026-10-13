'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

/**
 * AccoFinder edge router (facebook.com-style): one listener on :80 that maps
 * subdomains of accofinder.localhost to the independent services. Also serves
 * /static/* from the shared UI design system. Zero dependencies on purpose.
 */
class Gateway {
  constructor({ port = 80, routes = {}, staticDirs = {} } = {}) {
    this.port = port;
    this.routes = routes;
    this.staticDirs = staticDirs;
    this.mime = { '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };
  }

  resolveTarget(host) {
    const sub = String(host || '').split('.')[0].toLowerCase();
    return this.routes[sub] || this.routes.apex;
  }

  serveStatic(req, res) {
    const rel = req.url.replace(/^\/static\//, '');
    const root = path.normalize(this.staticDirs.ui);
    const file = path.normalize(path.join(root, ...rel.replace(/^ui\//, '').split('/')));
    if (file.startsWith(root) && fs.existsSync(file) && !fs.statSync(file).isDirectory()) {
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
    const opts = { host: '127.0.0.1', port: target.port, path: req.url, method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${target.port}`, 'x-forwarded-host': req.headers.host || '' } };
    if (target.prefix) opts.path = req.url.replace(/^\//, '/' + target.prefix.replace(/^\//, ''));
    const upstream = http.request(opts, (up) => {
      res.writeHead(up.statusCode, { ...up.headers, 'x-acco-service': target.name });
      up.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }); res.end(`${target.name} is not running (port ${target.port}). Start the services it needs with tools\\phone-preview.cmd`); });
    req.pipe(upstream);
  }

  listen() {
    this.server = http.createServer((req, res) => {
      if (req.url.startsWith('/static/')) { this.serveStatic(req, res); return; }
      this.proxy(req, res);
    });
    // WebSocket tunnel: chat.accofinder.localhost/ws -> chat service, raw byte pipe.
    this.server.on('upgrade', (req, clientSocket, head) => {
      const target = this.resolveTarget(req.headers.host);
      const upstream = net.connect(target.port, '127.0.0.1', () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        lines.push(`X-Forwarded-Host: ${req.headers.host || ''}`);
        upstream.write(lines.join('\r\n') + '\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket); clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    this.server.listen(this.port, () => console.log(`[gateway] :${this.port} ->`, Object.entries(this.routes).map(([s, t]) => `${s}.${'accofinder.localhost'}:${t.port}`).join(', ')));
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
};

if (require.main === module) {
  new Gateway({
    port: Number(process.env.CF_PORT || 80),
    routes: ROUTES,
    staticDirs: { ui: path.join(__dirname, '..', '..', '..', 'shared', 'ui') },
  }).listen();
}
module.exports = { Gateway };
