'use strict';
const express = require('express');
const cookieParser = require('cookie-parser');
const { Logger } = require('./Logger');
const { Http } = require('./Http');
const { HttpError } = require('./HttpError');
const { Validators } = require('./Validators');

/**
 * Framework wrapper: builds the Express app (views + escaping helpers, static mounts,
 * parsers, request logging, error pages) and exposes use()/mountErrorHandling()/listen().
 */
class App {
  constructor(config, { flash }) {
    this.config = config;
    this.flash = flash;
    this.server = express();
    this.#configure();
    this.#locals();
    this.#statics();
  }

  get express() { return this.server; }

  #configure() {
    const app = this.server;
    app.disable('x-powered-by');
    app.set('view engine', 'ejs');
    app.set('views', this.config.paths.views);
    app.use(express.json({ limit: '128kb' }));
    app.use(express.urlencoded({ extended: true, limit: '256kb' }));
    app.use(cookieParser());
    app.use(this.flash.middleware());
    app.use(App.#requestLog);
  }

  /**
   * The page formatters, reachable without an Express app so a test can render a real view with the
   * portal's own money and date rules (`test/rent-page.test.js`) instead of testing a copy of them.
   */
  static formatters() {
    return {
      money(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return 'R 0';
        return `R ${n.toLocaleString('en-ZA', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
      },
      date(value) {
        if (!value) return '—';
        const d = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(d.getTime())) return String(value);
        // Validators.dateOnly, not toISOString: pg hands a DATE back as a Date at local midnight,
        // so a UTC read reports the day before for anyone east of Greenwich.
        return Validators.dateOnly(d);
      },
      datetime(value) {
        if (!value) return '—';
        const d = value instanceof Date ? value : new Date(value);
        return Number.isNaN(d.getTime()) ? String(value) : `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
      },
      ago(value) {
        if (!value) return '';
        const d = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(d.getTime())) return '';
        const mins = Math.round((Date.now() - d.getTime()) / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return `${mins} min ago`;
        const hours = Math.round(mins / 60);
        if (hours < 24) return `${hours} h ago`;
        const days = Math.round(hours / 24);
        if (days < 30) return `${days} d ago`;
        return d.toISOString().slice(0, 10);
      },
      truncate(value, max = 160) {
        const text = String(value ?? '');
        return text.length > max ? `${text.slice(0, max - 1)}…` : text;
      },
    };
  }

  #locals() {
    const config = this.config;
    const fmt = App.formatters();
    Object.assign(this.server.locals, {
      fmt,
      serviceName: config.service,
      selfUrl: config.urls.self,
      accountUrl: config.urls.account,
      chatWebUrl: config.urls.chatWeb,
      opsUrl: config.urls.opsWeb,
      webUrl: config.urls.web,
      LISTING_STATUSES: ['draft', 'submitted', 'live', 'rejected', 'deactivated'],
    });
  }

  #statics() {
    const { paths } = this.config;
    const cache = this.config.isProd ? { maxAge: '1h' } : { etag: false, lastModified: false };
    this.server.use('/static', express.static(paths.sharedUi, cache));
    this.server.use('/assets', express.static(paths.public, cache));
    // Only the disk backend keeps the bytes here; with blob the URLs point at the
    // storage origin and mounting an empty directory would only hide a misconfig.
    if (this.config.media.backend === 'disk') {
      this.server.use(this.config.uploads.publicPrefix, express.static(paths.storage, { maxAge: this.config.isProd ? '7d' : 0 }));
    }
  }

  static #requestLog(req, res, next) {
    const started = Date.now();
    res.on('finish', () => {
      if (/^\/(media|static|assets)\//.test(req.path)) return;
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      const who = req.user ? `user=${req.user.id}:${req.user.role}` : 'anon';
      Logger[level](`${req.method} ${App.#safeUrl(req)} ${res.statusCode} ${Date.now() - started}ms ${who}`);
    });
    next();
  }

  /**
   * The request line as it may be written to the log: the path, with any long opaque run cut to six
   * characters, followed by the *names* of the query parameters and none of their values.
   *
   * A host searches this desk for a tenant by name, and the search is a query value. Writing
   * `req.originalUrl` would therefore copy a member's name — and on the allocation screens an ID
   * number or phone — out of a request that was legitimate and into a file that is read for weeks by
   * anyone holding the slot. The path and the parameter names answer the only question an access log
   * is kept for, which is which screen did what, to whom, and how slowly.
   */
  static #safeUrl(req) {
    const path = String(req.path || '/').replace(/\b[A-Za-z0-9]{32,}\b/g, (run) => `${run.slice(0, 6)}...`);
    const keys = Object.keys(req.query || {});
    return keys.length ? `${path}?${keys.join(',')}` : path;
  }

  /** Register a router (all portal routes funnel through here). */
  use(router) {
    this.server.use(router);
    return this;
  }

  /** 404 catch-all + JSON/HTML error rendering. */
  mountErrorHandling() {
    this.server.use((req, res, next) => next(HttpError.notFound(`No portal route for ${req.method} ${req.path}`)));

    this.server.use((err, req, res, next) => {
      const isHttpError = err instanceof HttpError;
      const status = isHttpError ? err.status : Number(err.status || err.statusCode) || 500;
      const code = isHttpError ? err.code : (err.type === 'entity.parse.failed' ? 'invalid_json' : 'server_error');
      const message = status >= 500 && !isHttpError ? 'Something went wrong on our side' : (err.message || 'Unexpected error');
      if (status >= 500) Logger.error(`${req.method} ${App.#safeUrl(req)} -> ${status}`, err.stack || err.message);
      else Logger.debug(`${req.method} ${App.#safeUrl(req)} -> ${status} ${code}`);

      if (res.headersSent) return next(err);
      if (Http.wantsJson(req)) return Http.fail(res, status, code, message, err.details);
      return res.status(status).render(status === 403 ? 'errors/forbidden' : 'errors/error', {
        title: code.replace(/_/g, ' '),
        status,
        reason: status === 403 ? String(err.role || code) : undefined,
        role: err.role || null,
        message,
        details: err.details,
        loginUrl: `${this.config.urls.account}/login?next=${encodeURIComponent(this.config.urls.self)}`,
        // Not `registerUrl`: this is an application for the host desk, which is a different act from signing up
        // (brief §2.5) and the page has to say so.
        applyUrl: this.config.urls.hostApply,
      });
    });
    return this;
  }

  listen() {
    return new Promise((resolve, reject) => {
      const server = this.server.listen(this.config.port, () => {
        Logger.info(`listening on http://portal${this.config.cookie.domain}:${this.config.port} (env ${this.config.env})`);
        resolve(server);
      });
      server.on('error', (err) => {
        Logger.error(err.code === 'EADDRINUSE' ? `port ${this.config.port} already in use` : `server error ${err.message}`);
        reject(err);
      });
    });
  }
}

module.exports = { App };
