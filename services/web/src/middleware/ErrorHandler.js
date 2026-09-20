'use strict';

const HttpError = require('../core/HttpError');
const RoleGate = require('./RoleGate');

/**
 * ErrorHandler — the single exit door for failures.
 *
 * `/api/*` and fetch calls get the platform envelope
 * `{"error": {"code", "message"}}` (CONTRACTS §4); page requests get the
 * rendered 403 / 404 / 500 views. Unknown errors are logged with their real
 * message but never leaked to the browser.
 */
class ErrorHandler {
  /** @param {{template: import('../core/Template'), logger?: object}} deps */
  constructor({ template, logger }) {
    this.template = template;
    this.logger = logger;
  }

  middleware() {
    return (err, req, res, _next) => {
      const error = ErrorHandler.normalise(err);
      const status = error.status;

      if (status === 503 && error.code === 'identity_unavailable' && this.logger) {
        // A known, self-healing degraded state: one warn per request, not an error stack.
        this.logger.warn(`${req.method} ${req.originalUrl} → 503 identity_unavailable`);
      } else if (status >= 500 && this.logger) {
        this.logger.error(`${req.method} ${req.originalUrl} → ${status}`, {
          code: error.code, message: error.rawMessage || error.message, stack: error.stack,
        });
      } else if (this.logger && status >= 400) {
        this.logger.info(`${req.method} ${req.originalUrl} → ${status}`, { code: error.code });
      }

      if (res.headersSent) return res.end();
      if (RoleGate.wantsJson(req) || RoleGate.isXmlHttpRequest(req) || req.accepts(['html', 'json']) === 'json') {
        return res.status(status).json(error.toJSON());
      }

      const view = status === 403 ? 'error-403'
        : status === 404 ? 'error-404'
          : status === 502 ? 'error-502'
            : status === 503 ? 'error-503'
              : 'error-500';
      return this.template.render(view, {
        ...res.locals,
        title: ErrorHandler.titles[status] || 'Something went wrong — AccoFinder',
        status,
        error: { code: error.code, message: error.expose ? error.message : 'Unexpected error.' },
      }).then((html) => res.status(status).type('html').send(html))
        .catch((renderErr) => {
          if (this.logger) this.logger.error('error view failed', { message: renderErr.message, view });
          return res.status(status).type('html').send(
            `<!doctype html><meta charset="utf-8"><title>${status}</title>`
            + `<body style="font-family:system-ui;padding:32px"><h1>${status}</h1><p>${TemplateEscape.html(error.code)}</p>`,
          );
        });
    };
  }

  /** 404 for unmatched routes: thrown into the same pipeline as everything else. */
  notFound() {
    return (req, res, next) => next(new HttpError(404, 'not_found', 'That page does not exist.'));
  }

  static normalise(err) {
    if (err instanceof HttpError) return err;
    if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600) {
      const mapped = new HttpError(err.status, err.code || 'bad_request', err.expose ? err.message : 'Bad request');
      mapped.rawMessage = err.message;
      mapped.stack = err.stack;
      return mapped;
    }
    const code = err && (err.code || err.type);
    if (code === 'entity.parse.failed') return new HttpError(400, 'invalid_json', 'Request body is not valid JSON.');
    if (code === 'ECONNREFUSED' || code === '53300' || code === 'ETIMEDOUT') {
      return new HttpError(502, 'database_unavailable', 'The database is not reachable. Start PostgreSQL or run scripts\\db-init.ps1.');
    }
    const wrapped = new HttpError(500, 'internal', 'Something went wrong on our side.');
    wrapped.rawMessage = err ? err.message : 'unknown';
    wrapped.stack = err ? err.stack : wrapped.stack;
    return wrapped;
  }

  static titles = {
    403: 'Not allowed — AccoFinder',
    404: 'Page not found — AccoFinder',
    502: 'A neighbour service is down — AccoFinder',
    503: 'Sign-in is unavailable — AccoFinder',
    500: 'Something went wrong — AccoFinder',
  };
}

/** Local escape used only by the last-resort string fallback. */
const TemplateEscape = {
  html(value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  },
};

module.exports = ErrorHandler;
