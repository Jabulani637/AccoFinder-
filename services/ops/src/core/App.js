'use strict';
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { HttpError } = require('./HttpError');
const { ViewHelpers } = require('./ViewHelpers');

/**
 * App — framework layer: the Express instance, shared middlewares (cookies, body
 * parsers, /static design system served from shared/ui, session identification,
 * view locals) and the platform error contract {"error":{"code","message"}} for
 * /api routes / HTML error pages elsewhere.
 *
 * Route registration lives in Router; this class owns no business rules.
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
     * deployment, so `SessionAuth`'s `?next=` names a URL the browser only reaches through a 301, and an
     * address in a log line is the frontend's rather than the visitor's.
     * Same line, same reason as `services/web/src/WebApp.js`.
     */
    this.http.set('trust proxy', 1);
    /**
     * …and because `trust proxy` alone is not enough on Azure, the scheme is declared.
     *
     * Measured on `https://ops.accofinder.com`: App Service's frontend terminates the browser's TLS,
     * forwards plain HTTP to 8080, and sends **no `x-forwarded-proto` at all** — so the line above has
     * nothing to believe, `req.protocol` stays `http`, and `SessionAuth` handed the account service
     * `?next=http%3A%2F%2Fops.accofinder.com%2F`. Adding that header by hand flipped the redirect to
     * https, which is what pinned the cause to the missing header rather than to this code.
     *
     * The authority is therefore what this deployment was configured to serve (`CF_SELF_URL`: https on
     * Azure, http on the desk), not a header a client can write. The host is still the request's own, so
     * a LAN preview keeps naming its IP, and on the desk this middleware is never mounted.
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
    /*
     * Two view roots, and the order is the whole mechanism. `shared/ui/views` holds the screens more than one
     * service renders — today the three lease-desk pages, which the portal's host desk shows with the markup this
     * console shows. A template found there still resolves its own `include('partials/header')` against this list,
     * so it falls through to *this* service's partial and wears this console's chrome: one copy of the desk, two
     * different sites around it. Verified rather than assumed — the fall-through was measured on a running Express
     * instance before the views were moved (docs/ops-lease-signing.md §6).
     */
    this.http.set('views', [path.join(__dirname, '..', 'views'), path.join(this.config.sharedUiDir, 'views')]);

    this.http.use(cookieParser());
    /**
     * The JSON ceiling is `Config.jsonLimitBytes`, not a literal, because the signing desk is what set it: a drawn
     * signature is a PNG in a data URL, and 64 KB rejected a real one from a phone about as often as it accepted it.
     * See the comment on that key for the measurements and for what still bounds a body after this line.
     */
    this.http.use(express.json({ limit: Number(this.config.jsonLimitBytes) || 327680 }));
    this.http.use(express.urlencoded({ extended: false, limit: '256kb' }));

    this.http.use('/static', express.static(config.sharedUiDir, { maxAge: '5m', index: false }));
    this.http.use('/assets', express.static(config.publicDir, { maxAge: '5m', index: false }));

    this.http.use(this.auth.identify());
    this.http.use(this.viewLocals());
    this.http.use(this.accessLog());
  }

  get expressApp() { return this.http; }

  use(...args) {
    this.http.use(...args);
    return this;
  }

  viewLocals() {
    return (req, res, next) => {
      res.locals.fmt = this.fmt;
      res.locals.config = this.config;
      res.locals.app = 'ops';
      res.locals.path = req.path;
      res.locals.query = req.query;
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
   * The request line, in the form that is allowed into an access log.
   *
   * `req.originalUrl` is the obvious thing to write here and, on this desk, the wrong one. The
   * operations user register is searched with `?q=<name, email or phone>`: a reviewer looking up one
   * member would otherwise copy that member's address or number into a file that outlives the request
   * and is readable by anyone holding the deployment slot. A couple of routes also carry a live
   * credential in the path itself — an invitation is `/invite/<48 hex>` — so a long opaque run is
   * cut to six characters, which is still enough to tie two lines about the same link together.
   *
   * What survives is the path and the *names* of the query parameters, which is everything the log is
   * actually read for: which screen answered, to whom, with what status, and how slowly.
   */
  static safeUrl(req) {
    const path = String(req.path || '/').replace(/\b[A-Za-z0-9]{32,}\b/g, (run) => `${run.slice(0, 6)}...`);
    const keys = Object.keys(req.query || {});
    return keys.length ? `${path}?${keys.join(',')}` : path;
  }

  /** State-changing API calls must carry X-Requested-With: fetch (docs/CONVENTIONS.md). */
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

  /** The form-post counterpart: Origin/Referer must name this host. */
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
      return next(new HttpError(403, 'invalid_request', 'This form must be submitted from the ops site itself'));
    };
  }

  wantsJson(req) {
    return req.path.startsWith('/api/') || String(req.get('accept') || '').includes('application/json');
  }

  notFound() {
    return (req, res, next) => {
      next(new HttpError(404, 'not_found', `No ops route for ${req.method} ${req.path}`));
    };
  }

  errorHandler() {
    // eslint-disable-next-line no-unused-vars
    return (err, req, res, next) => {
      /**
       * body-parser rejects an oversize body with a plain Error carrying `type: 'entity.too.large'` and
       * `status: 413`, not an HttpError. Left alone it fell into the 500 branch below, so a signer whose drawn
       * PNG crossed `Config.jsonLimitBytes` was told "Something went wrong on our side. Try again." — and would
       * have retried the same stroke forever. 413 is the client's answer to give, and the desk can name it.
       */
      const tooLarge = !!err && (err.type === 'entity.too.large' || err.status === 413);
      const error = err instanceof HttpError
        ? err
        : (tooLarge
          ? new HttpError(413, 'body_too_large', 'That signature or file is too large to send. Try drawing smaller, or attach a smaller document.')
          : new HttpError(err && err.status === 400 && err.type === 'entity.parse.failed' ? 400 : 500, 'internal_error', (err && err.message) || 'Unexpected server error'));
      if (error.status >= 500) this.logger.error(`${req.method} ${App.safeUrl(req)} → ${error.stack || error.message}`);
      if (res.headersSent) return;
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
        this.logger.info(`ops portal up ${this.config.summary()}`);
        resolve(this.server);
      });
    });
  }

  async close() {
    if (this.server) await new Promise((r) => this.server.close(r));
  }
}

module.exports = { App };
