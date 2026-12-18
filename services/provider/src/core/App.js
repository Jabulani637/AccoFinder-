'use strict';
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { HttpError } = require('./HttpError');
const { ViewHelpers } = require('./ViewHelpers');

/**
 * App — framework layer: the Express instance, shared middlewares (cookies, body
 * parsers, /static design system served from shared/ui, view locals), the CSRF
 * header rule and the platform error pipeline (JSON `{"error":{…}}` for /api,
 * HTML pages elsewhere). Route registration lives in Router; no business rules here.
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
     * `http`, and `ProviderAuth` would send a visitor who signs in from `provider.accofinder.com` back
     * to `http://provider.accofinder.com/…` — an address that only works through a 301, and a 301 is
     * where a `Secure` cookie goes missing. Writing the header by hand flipped the redirect, which is
     * what pinned the cause to the missing header rather than to this code.
     *
     * The authority is what this deployment was configured to serve (`CF_PROVIDER_PUBLIC`/
     * `CF_PUBLIC_SCHEME`: https on Azure, http on the desk), not a header a client can write. The host
     * stays the request's own, so a LAN preview keeps naming its IP, and on the desk this middleware is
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
    this.http.use(express.json({ limit: '64kb' }));
    this.http.use(express.urlencoded({ extended: false, limit: '64kb' }));

    // Design system (the gateway also serves /static/*; mounting here keeps
    // http://127.0.0.1:3300 usable without the gateway) + this portal's own CSS/JS.
    this.http.use('/static', express.static(config.sharedUiDir, { maxAge: '5m', index: false }));
    this.http.use('/assets', express.static(config.publicDir, { maxAge: '5m', index: false }));
    /**
     * Job photos, from the directory MediaStore writes into (design R8). This root is
     * `storage/media` and nothing else — a provider's paperwork goes to a directory outside it,
     * so "we never publish the documents" is a fact about the layout rather than a rule to
     * remember. Names are uuids, so the bytes never change once a browser has them.
     *
     * One prefix is deliberately not served here: `issue-media` is the inside of somebody's home,
     * photographed by the person living there and shared with three people. A static mount cannot
     * ask who is calling, so those files fall through to the authorised route in Router, which
     * reads the attachment row and applies the same party rule the thread itself uses.
     */
    const serveMedia = express.static(config.storageDir, { maxAge: '7d', index: false, dotfiles: 'deny' });
    /** Inside a mount, `req.url` is relative to it: `/issue-media/<uuid>.jpg`. */
    const threadPrefix = `/${String(config.uploads.issuePrefix || 'issue-media').replace(/^\/+|\/+$/g, '')}/`;
    this.http.use(config.uploads.publicPrefix, (req, res, next) => {
      if (String(req.url).startsWith(threadPrefix)) return next();
      return serveMedia(req, res, next);
    });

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
      res.locals.app = 'provider';
      res.locals.path = req.path;
      res.locals.user = req.user || null;
      res.locals.state = 'open';
      next();
    };
  }

  accessLog() {
    return (req, res, next) => {
      const started = Date.now();
      res.on('finish', () => {
        const media = this.config.uploads.publicPrefix;
        if (req.path.startsWith('/static') || req.path.startsWith('/assets') || req.path.startsWith(media)) return;
        this.logger.info(`${req.method} ${App.safeUrl(req)} ${res.statusCode} ${Date.now() - started}ms user=${req.user ? req.user.id : '-'}`);
      });
      next();
    };
  }

  /**
   * The request line in the form an access log may hold: the path, with a long opaque run cut to six
   * characters, plus the *names* of the query parameters and none of their values.
   *
   * This desk filters its job list by suburb, status and free text, and a vendor pasting a client's
   * reference or address into that box would otherwise have it written into a file that outlives the
   * request. The path and the parameter names still answer what the log is kept for: which screen,
   * which member, what status, how slowly.
   */
  static safeUrl(req) {
    const path = String(req.path || '/').replace(/\b[A-Za-z0-9]{32,}\b/g, (run) => `${run.slice(0, 6)}...`);
    const keys = Object.keys(req.query || {});
    return keys.length ? `${path}?${keys.join(',')}` : path;
  }

  /**
   * CSRF per docs/CONVENTIONS.md: state-changing API calls must carry
   * `X-Requested-With: fetch` (a cross-site <form> post cannot set it).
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
   * JSON in / JSON out paths. `/internal/` is a machine caller (CONTRACTS §8), so it
   * gets `{"error":{"code","message"}}` too — never an HTML page it cannot parse.
   */
  wantsJson(req) {
    const path = req.path || '';
    return path.startsWith('/api/') || path.startsWith('/internal/')
      || String(req.get('accept') || '').includes('application/json');
  }

  /** Registered last: unmatched route → the same 404 pipeline (page or JSON). */
  notFound() {
    return (req, res, next) => {
      next(new HttpError(404, 'not_found', `No provider route for ${req.method} ${req.path}`));
    };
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

      const identityDown = error.status === 503 && error.code === 'identity_unavailable';
      // 5xx detail stays in the log, except the identity outage we must explain.
      const publicError = (error.status >= 500 && !identityDown)
        ? new HttpError(500, 'internal_error', 'Something went wrong on our side. Try again.')
        : error;

      if (this.wantsJson(req)) {
        return res.status(publicError.status).json(publicError.toJSON());
      }
      try {
        const view = identityDown ? 'errors/identity_down' : (publicError.status === 404 ? 'errors/not_found' : 'errors/error');
        res.status(publicError.status).render(view, {
          title: identityDown ? 'Identity service unavailable' : `${publicError.status} ${publicError.code}`,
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
        this.logger.info(`provider portal up ${this.config.summary()}`);
        resolve(this.server);
      });
    });
  }

  async close() {
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
  }
}

module.exports = { App };
