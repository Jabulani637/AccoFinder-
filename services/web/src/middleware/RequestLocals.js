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
      /**
       * Whether this response is an entry into the site and should open under the branded
       * cover. A click inside the site already has a page behind it, and covering that reads as
       * the site getting slower. Full-page navigations carry a same-host Referer; a cold start,
       * a deep link or a handoff from another app does not.
       */
      let fromThisSite = false;
      const referer = req.headers.referer;
      if (referer) {
        // The gateway rewrites `Host` to the upstream socket address and moves the public
        // hostname to X-Forwarded-Host, and this service sets no `trust proxy`, so comparing
        // the referrer against `req.headers.host` would call every in-site click an entry.
        const publicHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
          .split(',')[0].trim().toLowerCase();
        try {
          fromThisSite = new URL(referer).host.toLowerCase() === publicHost;
        } catch {
          fromThisSite = false;
        }
      }
      res.locals.bootSplash = !fromThisSite;
      /**
       * What a page needs to draw a map: the public-scope token and the branded style.
       * `enabled` is false without a `pk.` token, and the mount then keeps the panel it was
       * given server-side — so a view never has to know whether the platform has a map.
       */
      res.locals.map = {
        enabled: this.config.hasBrowserMap,
        token: this.config.hasBrowserMap ? this.config.mapboxAccessToken : '',
        style: this.config.mapboxStyle,
      };
      res.locals.loginUrl = this.config.loginUrl(req.originalUrl || '/');
      res.locals.registerUrl = this.config.registerUrl(req.originalUrl || '/');
      /**
       * Hybrid pricing (brief §10): may this unit be offered on, as far as a *card* can tell?
       * `pricing_mode` is a column on the listing row and the two rollout keys are read from the
       * environment, so twenty search results answer this without one call to portal. The answer is
       * only ever used to draw a button: when a seeker presses it, the offer page asks portal, and
       * `NegotiationService.open()` re-checks the mode, the allowlist and the floor before a number
       * is written — so a card that is momentarily wrong cannot put a wrong number on the table.
       */
      res.locals.canOffer = (listing) => Boolean(listing && !listing.isFixture
        && listing.takesOffers && this.config.hybridPricingFor(listing.landlordId));
      next();
    };
  }
}

module.exports = RequestLocals;
