'use strict';
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { HttpError } = require('./HttpError');
const { ViewHelpers } = require('./ViewHelpers');

/**
 * App — framework layer: the Express instance, shared middlewares (cookies, body
 * parsers, /static design system served from shared/ui, session identification,
 * view locals) and the platform error contract
 * {"error":{"code","message"}} for /api routes / HTML error pages elsewhere.
 *
 * Route *registration* lives in Router; this class owns no business rules.
 */
class App {
  constructor({ config, logger, auth }) {
    this.config = config;
    this.logger = logger;
    this.auth = auth;
    this.fmt = new ViewHelpers(config);

    this.http = express();
    /**
     * Exactly one hop is trusted, and it is whoever put the request on the wire: the gateway on this
     * PC (`services/gateway` sets `x-forwarded-proto`), or App Service's frontend in production, which
     * terminates the TLS the browser actually spoke. Left unset, `req.protocol` is `http` behind every
     * deployment, so the `?next=` this service hands the account service names a URL the browser only
     * reaches through a 301, and an address in a log line is the frontend's rather than the visitor's.
     * Same line, same reason as `services/web/src/WebApp.js`.
     */
    this.http.set('trust proxy', 1);
    /**
     * …and because `trust proxy` alone is not enough on Azure, the scheme is declared.
     *
     * Measured on `https://ops.accofinder.com` — the same frontend serves every app in the estate:
     * App Service terminates the browser's TLS, forwards plain HTTP to 8080, and sends **no
     * `x-forwarded-proto` at all**, so the line above has nothing to believe, `req.protocol` stays
     * `http`, and `SessionAuth` would hand the account service `?next=http://staff.accofinder.com/…`.
     * Writing that header by hand flipped the redirect, which is what pinned the cause to the missing
     * header rather than to this code.
     *
     * The authority is what this deployment was configured to serve (`CF_SELF_URL`: https on Azure,
     * http on the desk), not a header a client can write. The host stays the request's own, so a LAN
     * preview keeps naming its IP, and on the desk this middleware is never mounted.
     */
    if (/^https:\/\//i.test(String(config.selfUrl || config.publicUrl || ''))) {
      this.http.use((req, res, next) => {
        req.headers['x-forwarded-proto'] = 'https';
        next();
      });
    }
    this.http.disable('x-powered-by');
    this.http.set('etag', false);
    this.http.set('view engine', 'ejs');
    this.http.set('views', path.join(__dirname, '..', 'views'));

    this.http.use(cookieParser());
    this.http.use(express.json({ limit: '64kb' }));
    this.http.use(express.urlencoded({ extended: false, limit: '64kb' }));

    // shared design system (gateway also serves /static/*; mounting here keeps
    // direct :3200 access working when developing without the gateway)
    this.http.use('/static', express.static(config.sharedUiDir, { maxAge: '5m', index: false }));
    this.http.use('/assets', express.static(config.publicDir, { maxAge: '5m', index: false }));

    this.http.use(this.auth.identify());
    this.http.use(this.viewLocals());
    this.http.use(this.accessLog());
  }

  get expressApp() { return this.http; }

  /** Mount a router/paths (used by Router). */
  use(...args) {
    this.http.use(...args);
    return this;
  }

  /** Locals every view may rely on. */
  viewLocals() {
    return (req, res, next) => {
      res.locals.fmt = this.fmt;
      res.locals.config = this.config;
      res.locals.app = 'staff';
      res.locals.path = req.path;
      res.locals.query = req.query;
      res.locals.statuses = ['all', 'submitted', 'live', 'rejected', 'draft', 'deactivated'];
      next();
    };
  }

  accessLog() {
    return (req, res, next) => {
      const started = Date.now();
      res.on('finish', () => {
        if (req.path === '/healthz' || req.path.startsWith('/static')) return;
        this.logger.info(`${req.method} ${App.safeUrl(req)} ${res.statusCode} ${Date.now() - started}ms user=${req.user ? req.user.id : '-'}`);
      });
      next();
    };
  }

  /**
   * The request line as an access log may hold it: the path, with a long opaque run cut to six
   * characters, plus the *names* of the query parameters and none of their values.
   *
   * Most of what arrives here is a redirect from a retired URL, and the URLs this desk used to serve
   * were the back-office ones — a member searched by email, a listing reviewed by token. The rule is
   * the one every sibling desk now applies, so a log line means the same thing on all ten.
   */
  static safeUrl(req) {
    const path = String(req.path || '/').replace(/\b[A-Za-z0-9]{32,}\b/g, (run) => `${run.slice(0, 6)}...`);
    const keys = Object.keys(req.query || {});
    return keys.length ? `${path}?${keys.join(',')}` : path;
  }

  /**
   * CSRF per docs/CONVENTIONS.md: state-changing API calls must carry the
   * `X-Requested-With: fetch` header (a cross-site <form> post cannot set it).
   * Safe methods pass through, so reads work for plain API clients too.
   */
  xhrOnly() {
    const SAFE = ['GET', 'HEAD', 'OPTIONS'];
    return (req, res, next) => {
      if (SAFE.includes(String(req.method).toUpperCase())) return next();
      const header = String(req.get('x-requested-with') || '').toLowerCase();
      if (header !== 'fetch') {
        return next(new HttpError(403, 'invalid_request', 'State-changing API calls must send the X-Requested-With: fetch header'));
      }
      next();
    };
  }

  /**
   * The form-post counterpart of `xhrOnly`. A plain HTML `<form>` cannot set a request header,
   * so the same "this is not a blind cross-site POST" rule is answered by the browser's own
   * Origin — or, for the older agents that omit it on same-origin posts, Referer. Either must
   * name the host that served the page; a cross-site form can set neither. Compare hosts only,
   * because the gateway terminates TLS and this service sees a plain-http peer.
   */
  formCsrf() {
    const SAFE = ['GET', 'HEAD', 'OPTIONS'];
    return (req, res, next) => {
      if (SAFE.includes(String(req.method).toUpperCase())) return next();
      const stated = String(req.get('origin') || req.get('referer') || '');
      let statedHost = '';
      try {
        statedHost = stated ? new URL(stated).host : '';
      } catch (err) {
        statedHost = '';
      }
      const host = String(req.get('host') || '');
      if (statedHost && host && statedHost === host) return next();
      return next(new HttpError(403, 'invalid_request', 'This form must be submitted from the staff site itself'));
    };
  }

  wantsJson(req) {
    return req.path.startsWith('/api/') || String(req.get('accept') || '').includes('application/json');
  }

  /** Registered last: unmatched route → the same 404 pipeline (page or JSON). */
  notFound() {
    return (req, res, next) => {
      next(new HttpError(404, 'not_found', `No staff route for ${req.method} ${req.path}`));
    };
  }

  /** Terminal error middleware: JSON for APIs, HTML pages elsewhere. */
  errorHandler() {
    // eslint-disable-next-line no-unused-vars
    return (err, req, res, next) => {
      const error = err instanceof HttpError
        ? err
        : new HttpError(err && err.status === 400 && err.type === 'entity.parse.failed' ? 400 : 500, 'internal_error', (err && err.message) || 'Unexpected server error');
      if (error.status >= 500) this.logger.error(`${req.method} ${App.safeUrl(req)} → ${error.stack || error.message}`);
      if (res.headersSent) return;
      // Unexpected faults keep their detail in the log; the degradation codes this
      // portal raises itself (peer_error, service_unavailable,
      // identity_action_unsupported) are operator information and stay visible.
      const publicError = error.code === 'internal_error'
        ? new HttpError(500, 'internal_error', 'Something went wrong on our side. Try again.')
        : error;
      if (this.wantsJson(req)) {
        return res.status(publicError.status).json(publicError.toJSON());
      }
      try {
        const view = publicError.status === 404 ? 'not_found' : 'error';
        res.status(publicError.status).render(view, { title: `${publicError.status} ${publicError.code}`, error: publicError, user: req.user });
      } catch (renderErr) {
        this.logger.error(`error page render failed: ${renderErr.message}`);
        if (!res.headersSent) res.status(publicError.status).type('text/plain').send(`${publicError.status} ${publicError.message}`);
      }
    };
  }

  listen() {
    return new Promise((resolve) => {
      this.server = this.http.listen(this.config.port, '0.0.0.0', () => {
        this.logger.info(`staff review portal up ${this.config.summary()}`);
        resolve(this.server);
      });
    });
  }

  async close() {
    if (this.server) await new Promise((r) => this.server.close(r));
  }
}

module.exports = { App };
