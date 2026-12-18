'use strict';
const express = require('express');
const cookieParser = require('cookie-parser');
const { HttpError } = require('./HttpError');
const { ViewHelpers } = require('./ViewHelpers');

/**
 * App — framework layer: the Express instance, shared middlewares (cookies, body
 * parsers, /static design system served from shared/ui, view locals), the CSRF
 * header rule and the platform error pipeline (JSON `{"error":{…}}` for /api,
 * HTML pages elsewhere). Route registration lives in Router; no business rules here.
 *
 * Error mapping is where this service's fault isolation becomes visible
 * (docs/ARCHITECTURE.md §9.3): a dead account service or a dead notify database is
 * a named 503 with a friendly page, never an unhandled crash.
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
     * reaches through a 301 — and `InternalAuth` logs the peer that failed a token check, which would
     * otherwise record the frontend's address as if it were the caller's.
     * Same line, same reason as `services/web/src/WebApp.js`.
     */
    this.http.set('trust proxy', 1);
    /**
     * …and because `trust proxy` alone is not enough on Azure, the scheme is declared.
     *
     * Measured on `https://ops.accofinder.com` — the same frontend serves every app in the estate:
     * App Service terminates the browser's TLS, forwards plain HTTP to 8080, and sends **no
     * `x-forwarded-proto` at all**, so the line above has nothing to believe, `req.protocol` stays
     * `http`. That reaches two things here: `NotifyAuth` would aim a login `?next=` at the http copy of
     * a page that is only ever served over https, and the peer address logged by the internal token
     * check would read as the frontend's. Writing the header by hand flipped the redirect, which is what
     * pinned the cause to the missing header rather than to this code.
     *
     * The authority is what this deployment was configured to serve (`CF_SELF_URL`/`CF_PUBLIC_SCHEME`:
     * https on Azure, http on the desk), not a header a client can write. On the desk this middleware is
     * never mounted.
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
    this.http.set('views', config.viewsDir);
    this.http.locals.cache = false; // templates read fresh — dev-friendly

    this.http.use(cookieParser());
    this.http.use(express.json({ limit: '32kb' }));
    this.http.use(express.urlencoded({ extended: false, limit: '32kb' }));

    // Design system (the gateway also serves /static/*; mounting here keeps
    // http://127.0.0.1:3400 usable without the gateway) + this service's own CSS/JS.
    this.http.use('/static', express.static(config.sharedUiDir, { maxAge: '5m', index: false }));
    this.http.use('/assets', express.static(config.publicDir, { maxAge: '5m', index: false }));

    this.http.use(this.auth.readToken());
    this.http.use(this.viewLocals());
    this.http.use(this.accessLog());
  }

  get expressApp() { return this.http; }

  /** Locals every view may rely on (never trust query values straight from the URL). */
  viewLocals() {
    return (req, res, next) => {
      res.locals.fmt = this.fmt;
      res.locals.config = this.config;
      res.locals.app = 'notify';
      res.locals.path = req.path;
      res.locals.user = req.user || null;
      next();
    };
  }

  accessLog() {
    return (req, res, next) => {
      const started = Date.now();
      res.on('finish', () => {
        if (req.path.startsWith('/static') || req.path.startsWith('/assets')) return;
        this.logger.info(`${req.method} ${App.safeUrl(req)} ${res.statusCode} ${Date.now() - started}ms user=${req.user ? req.user.id : '-'}`);
      });
      next();
    };
  }

  /**
   * The request line as the access log may hold it: the path, with a long opaque run cut to six
   * characters, plus the *names* of the query parameters and none of their values.
   *
   * This desk exists to address messages at people, so it is the service where a log line most easily
   * becomes a list of members' email addresses and phone numbers — a `?to=` or a `?q=` typed once would
   * sit in the file long after the send it described was answered. The transports already redact the
   * recipient for the same reason (`transports/Transport.js`); this closes the other door.
   */
  static safeUrl(req) {
    const path = String(req.path || '/').replace(/\b[A-Za-z0-9]{32,}\b/g, (run) => `${run.slice(0, 6)}...`);
    const keys = Object.keys(req.query || {});
    return keys.length ? `${path}?${keys.join(',')}` : path;
  }

  /**
   * CSRF per docs/CONVENTIONS.md: state-changing browser API calls must send
   * `X-Requested-With: fetch` (a cross-site <form> post cannot set it). Internal
   * machine routes are guarded by X-Internal-Token instead (see Router).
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

  wantsJson(req) {
    return req.path.startsWith('/api/') || req.path.startsWith('/internal/') || String(req.get('accept') || '').includes('application/json');
  }

  /** Registered last: unmatched route → the same 404 pipeline (page or JSON). */
  notFound() {
    return (req, res, next) => {
      next(new HttpError(404, 'not_found', `No notify route for ${req.method} ${req.path}`));
    };
  }

  /** Which friendly 503 page explains this outage to a browser visitor. */
  static outageView(error) {
    if (error.status !== 503) return null;
    if (error.code === 'identity_unavailable') return 'errors/identity_down';
    if (error.code === 'database_unavailable') return 'errors/store_down';
    return 'errors/error';
  }

  /** Terminal error middleware: JSON for APIs, HTML pages elsewhere. */
  errorHandler() {
    // eslint-disable-next-line no-unused-vars
    return (err, req, res, next) => {
      const error = err instanceof HttpError
        ? err
        : new HttpError(
          err && err.status === 400 && err.type === 'entity.parse.failed' ? 400 : 500,
          err && err.status === 400 && err.type === 'entity.parse.failed' ? 'bad_json' : 'internal_error',
          (err && err.message) || 'Unexpected server error',
          err && err.details
        );
      if (error.status >= 500) this.logger.error(`${req.method} ${App.safeUrl(req)} → ${error.stack || error.message}`);
      if (res.headersSent) return;

      const explained = error.status === 503 && ['identity_unavailable', 'database_unavailable'].includes(error.code);
      // 5xx detail stays in the log, except the outages we must explain to the user.
      const publicError = (error.status >= 500 && !explained)
        ? new HttpError(500, 'internal_error', 'Something went wrong on our side. Try again.')
        : error;

      if (this.wantsJson(req)) {
        return res.status(publicError.status).json(publicError.toJSON());
      }
      try {
        const view = App.outageView(publicError) || (publicError.status === 404 ? 'errors/not_found' : 'errors/error');
        res.status(publicError.status).render(view, {
          title: view === 'errors/identity_down' ? 'Identity service unavailable'
            : view === 'errors/store_down' ? 'Notification store unavailable' : `${publicError.status} ${publicError.code}`,
          error: publicError,
          user: req.user,
          accountUrl: this.config.accountUrl,
        });
      } catch (renderErr) {
        this.logger.error(`error page render failed: ${renderErr.message}`);
        if (!res.headersSent) res.status(publicError.status).type('text/plain').send(`${publicError.status} ${publicError.message}`);
      }
    };
  }

  listen() {
    return new Promise((resolve) => {
      this.server = this.http.listen(this.config.port, '0.0.0.0', () => {
        this.logger.info(`notification engine up ${this.config.summary()}`);
        resolve(this.server);
      });
    });
  }

  async close() {
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
  }
}

module.exports = { App };
