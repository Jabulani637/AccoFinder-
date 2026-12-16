'use strict';

const TokenHash = require('../core/TokenHash');

/**
 * SigninHandoff — spends the one-time ticket the account service redirects with.
 *
 * Why this exists (docs/auth-account-recovery.md §6): `acco-account` and `acco-web` are two
 * hosts under `*.azurewebsites.net`, which is a public suffix, so no browser will ever store a
 * cookie for a domain both can read (RFC 6265 §5.2.3). A sign-in on the account host therefore
 * produced a session this host could not see, and the member landed on a page that said they had
 * not signed in. The account host detects that and redirects with `?signin=<ticket>`; this
 * middleware turns that ticket into a session cookie of our own, over the internal channel.
 *
 * Three rules the middleware exists to keep:
 *   • The ticket is a credential, so it must not survive the request. It is stripped from
 *     `req.url` and `req.originalUrl` before anything downstream runs — the error log reads
 *     `originalUrl`, a template could render it, and the redirect Location carries only the
 *     clean path.
 *   • A ticket is single-use and bound to one audience, so a refusal (spent, expired, minted
 *     for another host) is not retried and not turned into a 500. The visitor continues to the
 *     page they were going to, as a guest.
 *   • The session cookie written here is this host's own: it is minted by the account service
 *     for the audience we name, and stored host-only unless the configured shared domain
 *     actually covers the host answering.
 */
class SigninHandoff {
  /** @param {{config, logger?, identity}} deps */
  constructor({ config, logger, identity }) {
    if (!config) throw new Error('SigninHandoff needs config');
    if (!identity) throw new Error('SigninHandoff needs the identity client');
    this.config = config;
    this.logger = logger ? logger.child('handoff') : null;
    this.identity = identity;
  }

  /** Express middleware. Runs before SessionAuth: the cookie it reads is written here. */
  middleware() {
    return async (req, res, next) => {
      const found = SigninHandoff.readTicket(req.url);
      if (!found.hasParam) return next();

      req.url = found.clean;
      req.originalUrl = found.clean;

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // Never redirect a POST: the browser would lose the body. The ticket goes unspent,
        // which is what an unspent ticket is for — it expires on its own.
        return next();
      }
      if (!found.ticket) {
        // A junk value in the query is somebody's typo, not a sign-in. Clean URL, carry on.
        return next();
      }

      const target = SigninHandoff.target(found.clean);
      let answer = null;
      try {
        answer = await this.identity.exchange(
          found.ticket,
          req.hostname || this.config.publicUrl,
          (req.headers && req.headers['user-agent']) || '',
        );
      } catch (err) {
        // exchange() swallows transport failures; this is the belt, since a thrown error here
        // would land the member on a 500 instead of the page they were sent to.
        if (this.logger) this.logger.error('handoff threw', { message: err.message });
        answer = null;
      }

      if (!answer || !answer.token) {
        res.set('Cache-Control', 'no-store');
        return res.redirect(302, target);
      }

      this.writeSession(res, answer.token, answer.expiresIn, req.hostname || '');
      res.set('Cache-Control', 'no-store');
      return res.redirect(302, target);
    };
  }

  /**
   * The session cookie for THIS host. No Domain= unless the configured shared domain legally
   * covers the answering host — the same rule that made the account service's cookie work.
   */
  writeSession(res, token, expiresIn, host) {
    const { name, sameSite, secure } = this.config.cookie;
    const options = {
      httpOnly: true,
      sameSite: sameSite || 'lax',
      secure: Boolean(secure),
      path: this.config.cookie.path || '/',
    };
    if (Number.isFinite(expiresIn) && expiresIn > 0) options.maxAge = expiresIn * 1000;
    const domain = SigninHandoff.domainFor(this.config.cookie.domain, host);
    if (domain) options.domain = domain;
    res.cookie(name, token, options);
  }

  /**
   * The configured shared domain, but only where a browser may legally store it.
   *
   * Browsers special-case the name `localhost`: `*.localhost` cookies are host-only whatever
   * Domain= says, so writing it is a lie that also fails the next host. No domain is the honest
   * answer, and the cookie this middleware writes is then host-only for this host.
   */
  static domainFor(configured, host) {
    const wanted = String(configured || '').replace(/^\.+/, '').toLowerCase();
    const here = String(host || '').toLowerCase();
    if (!wanted || !here || !wanted.includes('.')) return '';
    const tld = wanted.slice(wanted.lastIndexOf('.') + 1);
    if (tld === 'localhost') return '';
    return here === wanted || here.endsWith(`.${wanted}`) ? String(configured) : '';
  }

  /** A root-relative path only: '//' would be a protocol-relative redirect off-site. */
  static target(clean) {
    const value = String(clean || '/');
    return value.startsWith('/') && !value.startsWith('//') ? value : '/';
  }

  /**
   * Reads and removes `signin` from a raw request URL.
   * @returns {{hasParam: boolean, ticket: string|null, clean: string}}
   */
  static readTicket(url) {
    const text = String(url || '/');
    const mark = text.indexOf('?');
    const path = mark < 0 ? text : text.slice(0, mark);
    const query = mark < 0 ? '' : text.slice(mark + 1);
    const params = new URLSearchParams(query);
    if (!params.has('signin')) return { hasParam: false, ticket: null, clean: text };

    const raw = String(params.get('signin') || '');
    params.delete('signin');
    const rest = params.toString();
    return {
      hasParam: true,
      ticket: TokenHash.looksValid(raw) ? raw : null,
      clean: rest ? `${path}?${rest}` : path,
    };
  }
}

module.exports = SigninHandoff;
