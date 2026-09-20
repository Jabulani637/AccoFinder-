'use strict';

const Template = require('../core/Template');

/**
 * RequestLocals — wires the per-request view context so no controller has to
 * remember to pass `user`, `urls`, `h`, flashes or the canonical URL.
 *
 * Also attaches `req.flash(level, message)`, the writer side of FlashStore, so
 * POST handlers can leave a note for the page they redirect to.
 */
class RequestLocals {
  /** @param {{config, urls, flashes, sessionAuth?}} deps */
  constructor({ config, urls, flashes, sessionAuth } = {}) {
    this.config = config;
    this.urls = urls;
    this.flashes = flashes;
    this.sessionAuth = sessionAuth || null;
  }

  middleware() {
    return (req, res, next) => {
      const user = req.user || null;
      const path = (req.path || '/').replace(/\/+$/, '') || '/';

      req.flash = (level, message) => {
        if (!req.tokenHash) return null;
        return this.flashes.push(req.tokenHash, message, level);
      };

      res.locals.user = user;
      res.locals.identityUnavailable = Boolean(req.identityUnavailable) && !user;
      res.locals.urls = this.urls;
      res.locals.config = this.config;
      res.locals.h = Template.helpers;
      res.locals.currentPath = path;
      res.locals.currentUrl = `${this.config.publicUrl}${req.originalUrl || path}`;
      res.locals.canonical = this.config.publicUrl + path;
      res.locals.query = req.query || {};
      res.locals.fixturesActive = Boolean(res.locals.fixturesActive);
      res.locals.appName = 'AccoFinder';
      res.locals.loginUrl = this.config.loginUrl(req.originalUrl || '/');
      res.locals.registerUrl = this.config.registerUrl(req.originalUrl || '/');
      next();
    };
  }
}

module.exports = RequestLocals;
