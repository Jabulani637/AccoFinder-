'use strict';

/**
 * Controller — tiny shared base for the page/API controllers: the render() and
 * json() conveniences plus the query-param readers controllers keep repeating.
 *
 * Controllers stay thin on purpose: they translate HTTP ↔ service calls and pick
 * the presentation data. Business rules live in src/services, SQL in
 * src/repositories.
 */
class Controller {
  /** @param {{template, config, logger?, sessionAuth?, urls?}} deps */
  constructor({ template, config, logger, sessionAuth, urls } = {}) {
    this.template = template;
    this.config = config;
    this.logger = logger;
    this.sessionAuth = sessionAuth;
    this.urls = urls;
  }

  /** Renders a view into the layout and sends it. */
  async render(req, res, view, data = {}) {
    const locals = { ...res.locals, ...data };
    const html = await this.template.render(view, locals);
    if (!res.headersSent) res.status(data.status || 200).type('html').send(html);
    return html;
  }

  json(res, payload, status = 200) {
    if (res.headersSent) return res;
    return res.status(status).json(payload);
  }

  /** @returns {number|null} */
  static intParam(value, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return n;
  }

  static idParam(value) { return Controller.intParam(value, { min: 1, max: Number.MAX_SAFE_INTEGER }); }

  /** Where to send the browser after a POST, if it is a safe same-site path. */
  static safeNext(value, fallback = '/') {
    const raw = String(value || '');
    // A leading `/` alone is not proof of a local path: browsers normalise `\` to `/`,
    // so `/\evil.com` and `//evil.com` resolve to another origin. Parse against a fixed
    // base and keep the target only when the origin did not change.
    if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return fallback;
    let parsed;
    try {
      parsed = new URL(raw, 'http://accofinder.invalid');
    } catch {
      return fallback;
    }
    if (parsed.origin !== 'http://accofinder.invalid') return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`.slice(0, 200);
  }

  /** Cookie text to forward to a peer service. */
  cookieHeader(req) {
    const name = this.config ? this.config.cookie.name : 'cf_session';
    if (req.cookies && req.cookies[name]) return `${name}=${req.cookies[name]}`;
    return (req.headers && req.headers.cookie) || '';
  }
}

module.exports = Controller;
