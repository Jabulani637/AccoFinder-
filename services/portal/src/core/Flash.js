'use strict';

/**
 * One-shot, cookie-backed flash messages (no express-session dependency).
 * Incoming messages are exposed to the view as `flashes`; `req.flash(text, type)` queues a
 * message that is written to the cookie just before any res.redirect() (or at response end).
 */
class Flash {
  static MAX_BYTES = 1024;
  static TTL_MS = 60_000;

  constructor(config, cookies) {
    this.name = config.cookie.flashName;
    this.cookies = cookies;
  }

  middleware() {
    return (req, res, next) => {
      const incoming = this.#read(req);
      res.locals.flashes = incoming;
      if (incoming.length) this.#clear(res, req);

      const queue = [];
      req.flash = (text, type = 'info') => {
        queue.push({ type, text: String(text).slice(0, 300) });
        return queue;
      };
      const flush = () => {
        // Once the response is on the wire there is no header left to add, and writing a cookie
        // anyway is an `ERR_HTTP_HEADERS_SENT` that arrives as an uncaught exception and takes the
        // whole portal down for the sake of one sentence. A message that belongs on the page being
        // rendered is a local, not a flash (see PropertyController's pin note); a flash is for the
        // page after a redirect, where this guard never trips.
        if (res.headersSent || res.finished) return;
        if (queue.length) this.#write(res, req, queue.splice(0, queue.length));
      };
      const redirect = res.redirect.bind(res);
      res.redirect = (...args) => { flush(); return redirect(...args); };
      res.on('finish', flush);
      next();
    };
  }

  #read(req) {
    const raw = this.cookies.read(req, this.name);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
      return Array.isArray(parsed) ? parsed.filter((m) => m && typeof m.text === 'string') : [];
    } catch { return []; }
  }

  #write(res, req, list) {
    let payload = Buffer.from(JSON.stringify(list), 'utf8').toString('base64');
    if (payload.length > Flash.MAX_BYTES) {
      payload = Buffer.from(JSON.stringify(list.slice(0, 2)), 'utf8').toString('base64');
    }
    res.cookie(this.name, payload, this.cookies.options(req.headers.host, { maxAge: Flash.TTL_MS }));
  }

  #clear(res, req) {
    res.clearCookie(this.name, this.cookies.options(req.headers.host));
  }
}

module.exports = { Flash };
