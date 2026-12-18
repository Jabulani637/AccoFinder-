'use strict';
const express = require('express');
const cookieParser = require('cookie-parser');
const { HttpError } = require('./HttpError');
const { ViewHelpers } = require('./ViewHelpers');

/**
 * App — framework layer for pay.accofinder.test: the Express instance, shared
 * middlewares (cookies, body parsers with RAW-BODY capture, /static design system from
 * shared/ui, view locals), the CSRF header rule and the platform error pipeline
 * (`{"error":{"code","message"}}` for /api + /internal, HTML pages elsewhere).
 *
 * The one thing this App has that the other Node services do not: `req.rawBody`.
 * A Paystack webhook is authenticated as HMAC-SHA512 over the EXACT bytes it sent, so
 * the body must survive parsing untouched — re-serialising the JSON to verify the
 * signature would pass on our machine and fail against the real gateway.
 *
 * Route registration lives in Router; no money rules live here.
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
     * reaches through a 301, and `WebhookController` would log Paystack's callback as arriving over
     * plain http from an address that is the frontend's, not the sender's.
     * Same line, same reason as `services/web/src/WebApp.js`.
     */
    this.http.set('trust proxy', 1);
    /**
     * …and because `trust proxy` alone is not enough on Azure, the scheme is declared.
     *
     * Measured on `https://ops.accofinder.com` — the same frontend serves every app in the estate:
     * App Service terminates the browser's TLS, forwards plain HTTP to 8080, and sends **no
     * `x-forwarded-proto` at all**, so the line above has nothing to believe, `req.protocol` stays
     * `http`. Here that would put an `http://pay.accofinder.com/…` into the `?next=` `BillingAuth`
     * builds and into the `return_url` handed to Paystack, and `WebhookController` would log the
     * gateway's callback as arriving over plain http from an address that is the frontend's, not the
     * sender's. Writing the header by hand flipped the redirect, which is what pinned the cause to the
     * missing header rather than to this code.
     *
     * The authority is what this deployment was configured to serve (`CF_PUBLIC_URL`/
     * `CF_PUBLIC_SCHEME`: https on Azure, http on the desk), not a header a client can write. It is
     * mounted ahead of the body parsers and writes one request header, so it cannot disturb
     * `req.rawBody` — the bytes the webhook HMAC is taken over stay exactly as Paystack sent them. On
     * the desk this middleware is never mounted.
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
    this.http.use(express.json({
      limit: '128kb',
      verify: (req, res, buf) => { App.captureRaw(req, buf); },
    }));
    this.http.use(express.urlencoded({
      extended: false,
      limit: '128kb',
      verify: (req, res, buf) => { App.captureRaw(req, buf); },
    }));

    // Design system (the gateway also serves /static/*; mounting here keeps
    // http://127.0.0.1:3500 usable without the gateway) + this service's own CSS/JS.
    this.http.use('/static', express.static(config.sharedUiDir, { maxAge: '5m', index: false }));
    this.http.use('/assets', express.static(config.publicDir, { maxAge: '5m', index: false }));

    this.http.use(this.auth.readToken());
    this.http.use(this.viewLocals());
    this.http.use(this.accessLog());
  }

  get expressApp() { return this.http; }

  /** Signature verification needs the bytes, not the object — keep both. */
  static captureRaw(req, buf) {
    if (buf && buf.length) {
      req.rawBody = buf;
      req.rawBodyText = buf.toString('utf8');
    }
  }

  /** Locals every view may rely on (never trust query values straight from the URL). */
  viewLocals() {
    return (req, res, next) => {
      res.locals.fmt = this.fmt;
      res.locals.config = this.config;
      res.locals.app = 'payments';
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
        if (req.path.startsWith('/static') || req.path.startsWith('/assets')) return;
        // Amounts and gateway payloads never appear here — ids and status codes only.
        this.logger.info(`${req.method} ${App.safeUrl(req)} ${res.statusCode} ${Date.now() - started}ms user=${req.user ? req.user.id : '-'}`);
      });
      next();
    };
  }

  /**
   * The request line as an access log may hold it: the path, with a long opaque run cut to six
   * characters, plus the *names* of the query parameters and none of their values.
   *
   * On the money rail the rule matters twice over. A gateway's redirect comes back with its own
   * reference and signature in the query, and a payment reference is a string that identifies a
   * person's transaction to anyone who can read the file. Keeping the path and the parameter names
   * still answers the question this log is opened for — which call, by whom, at what status, in how
   * long — without storing a paper trail of live references next to the member ids.
   */
  static safeUrl(req) {
    const path = String(req.path || '/').replace(/\b[A-Za-z0-9]{32,}\b/g, (run) => `${run.slice(0, 6)}...`);
    const keys = Object.keys(req.query || {});
    return keys.length ? `${path}?${keys.join(',')}` : path;
  }

  /**
   * CSRF per docs/CONVENTIONS.md: state-changing calls from a browser must carry
   * `X-Requested-With: fetch` (a cross-site <form> post cannot set it).
   * `/internal/*` and `/api/webhooks/*` are machine callers, so they are exempt here
   * and carry their own auth instead (shared secret / gateway signature).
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
   * JSON in / JSON out paths. `/internal/` is a machine caller (CONTRACTS §8) and a
   * webhook delivery is read by a gateway, so both get `{"error":{"code","message"}}`
   * — never an HTML page they cannot parse.
   */
  wantsJson(req) {
    const path = req.path || '';
    return path.startsWith('/api/') || path.startsWith('/internal/')
      || String(req.get('accept') || '').includes('application/json');
  }

  /** Registered last: unmatched route → the same 404 pipeline (page or JSON). */
  notFound() {
    return (req, res, next) => {
      next(new HttpError(404, 'not_found', `No payments route for ${req.method} ${req.path}`));
    };
  }

  /** Terminal error middleware: JSON for APIs, HTML pages elsewhere. */
  errorHandler() {
    // eslint-disable-next-line no-unused-vars
    return (err, req, res, next) => {
      const parseFailure = err && err.status === 400 && err.type === 'entity.parse.failed';
      const error = err instanceof HttpError
        ? err
        : new HttpError(
          parseFailure ? 400 : 500,
          parseFailure ? 'bad_json' : 'internal_error',
          (err && err.message) || 'Unexpected server error',
          err && err.details
        );
      if (error.status >= 500) this.logger.error(`${req.method} ${App.safeUrl(req)} → ${error.stack || error.message}`);
      if (res.headersSent) return;

      // A gateway/peer outage is a 424 we explain, not a 500 we hide (ARCHITECTURE §9).
      const explain = ['identity_unavailable', 'gateway_unavailable', 'peer_unavailable', 'notify_unavailable'];
      const publicError = (error.status >= 500 && !explain.includes(error.code))
        ? new HttpError(500, 'internal_error', 'Something went wrong on our side. Try again.')
        : error;

      if (this.wantsJson(req)) {
        const body = publicError.toJSON();
        if (publicError.details && !body.error.details) body.error.details = publicError.details;
        return res.status(publicError.status).json(body);
      }
      try {
        const view = publicError.code === 'identity_unavailable' ? 'errors/identity_down'
          : (publicError.status === 404 ? 'errors/not_found' : 'errors/error');
        res.status(publicError.status).render(view, {
          title: publicError.code === 'identity_unavailable'
            ? 'Identity service unavailable'
            : `${publicError.status} ${publicError.code}`,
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
        this.logger.info(`payments engine up ${this.config.summary()}`);
        resolve(this.server);
      });
    });
  }

  async close() {
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
  }
}

module.exports = { App };
