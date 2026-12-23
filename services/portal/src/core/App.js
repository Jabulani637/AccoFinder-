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
    /**
     * Two view roots, own pages first.
     *
     * The lease desk is one markup (`shared/ui/views/leases/`) rendered by two services: ops at `/agreements` and
     * this console at `/leases`. A second copy here would drift the first time a box moved, and a host who signed a
     * lease off a page two teams maintain separately is a dispute waiting for a witness. So the templates live with
     * the script and sheet that drive them (`shared/ui/signing/`), and this array is what lets a view that says
     * `include('partials/header')` find *this* service's partial rather than ops'.
     *
     * EJS resolves an include against the including file's directory first and then down the `views` list, which is
     * the whole mechanism: `shared/ui/views/leases/desk.ejs` has no `partials/` beside it, so its header resolves
     * to `services/portal/src/views/partials/header.ejs` and the page wears portal's chrome. Measured on a running
     * Express instance (docs/ops-lease-signing.md §6), not inferred from EJS's documentation.
     *
     * Portal's own root stays first so a shared name can never shadow a page this service already owns.
     */
    app.set('views', [this.config.paths.views, this.config.paths.sharedViews]);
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
      /**
       * `fmt.dateTime` with a capital T — the name the shared lease views call.
       *
       * The portal's house word has always been `datetime`, and thirty pages use it. Rather than fork the views or
       * rewrite their timestamps, the second spelling points at the first, and the difference in output is the one
       * worth keeping: this service prints `2026-12-20 14:07 UTC` where ops prints server-local. On an audit trail
       * that answers "who opened this lease, from where, when", a zone named in the string beats a zone assumed, and
       * a signature dispute is exactly the case where a host's clock and the platform's must not be quietly merged.
       * One formatter, two spellings, so the two desks cannot drift into two facts.
       */
      dateTime(value) {
        return this.datetime(value);
      },
      /**
       * A query string from the parameters that matter, dropping the empty ones.
       *
       * `shared/ui/views/leases/list.ejs` builds its status chips with this. It returns the `?…` tail and no path,
       * which is what lets one template make a working link for a console mounted at `/agreements` and a desk
       * mounted at `/leases`: the browser keeps the path it is already on. Same rule as ops'
       * `core/ViewHelpers.qs`, including the part where an empty value is removed rather than sent as `?status=`,
       * because a chip that reads `?status=` is a filter that no longer says what it filters.
       */
      qs(params = {}) {
        const usp = new URLSearchParams();
        for (const [key, value] of Object.entries(params)) {
          if (value === undefined || value === null || value === '') continue;
          usp.append(key, String(value));
        }
        const out = usp.toString();
        return out ? `?${out}` : '';
      },
      /**
       * JSON for a `<script type="application/json">` block the page's own script reads back — the desk's seed.
       *
       * This is the one place `<%=` must not be used: inside a script element the browser takes the text raw, so
       * EJS's entity escaping would reach `JSON.parse` as `&quot;` and throw. What does have to happen is
       * neutralising what can end the element early. A lease title is typed by a host, and a title containing
       * `</script>` would otherwise close the block and run the rest of the page as code — on the page that places
       * signature boxes on a lease. `<` and `>` become JSON unicode escapes, which parse back to the same
       * characters, and U+2028/U+2029 go the same way because an engine that reads them as a line break reports the
       * whole block as a syntax error instead of handing over data. Ops' `ViewHelpers.scriptJson` is word for word
       * this rule; two implementations of an escape is one too many, and this is the reason the desk script lives in
       * `shared/ui` rather than being rewritten per service.
       */
      scriptJson(value) {
        let out = '';
        try {
          out = JSON.stringify(value === undefined ? null : value);
        } catch {
          return 'null';
        }
        return out
          .replace(/[<>]/g, (c) => (c === '<' ? '\\u003c' : '\\u003e'))
          .split(String.fromCharCode(0x2028)).join('\\u2028')
          .split(String.fromCharCode(0x2029)).join('\\u2029');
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
      /**
       * Whether this deployment offers the lease desk at all, read by `partials/sidebar.ejs` so a host on a
       * signing-off install is not offered a tile that lands on a 404. It lives here rather than on each render
       * because the rail is drawn by every page in the service, and a switch the nav reads has to be a property of
       * the service rather than of the thirty controllers that draw it. `Portal.js` refuses the routes themselves;
       * this only stops the console advertising a door it has shut.
       */
      signingEnabled: config.signing.enabled,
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
