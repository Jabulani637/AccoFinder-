'use strict';

/**
 * Upstream — one way to ask a map vendor for JSON, used by every provider.
 *
 * It never throws. A failed call comes back as a reason the caller can act on and a
 * sentence that names one cause, because "the map is not working" has three different
 * fixes (nobody configured a key, the vendor said no, the vendor did not answer) and
 * an operator has to be able to tell them apart from the log alone.
 */
const REASONS = {
  NOT_CONFIGURED: 'not_configured',
  NO_QUERY: 'no_address',
  REFUSED: 'refused',
  TIMEOUT: 'timeout',
  UNREACHABLE: 'unreachable',
  NO_ANSWER: 'no_answer',
  BAD_ANSWER: 'bad_answer',
};

class Upstream {
  /**
   * @param {string} url
   * @param {{timeoutMs: number, headers?: object, logger?: object, name?: string}} opts
   * @returns {Promise<{ok: boolean, status?: number, json?: any, reason?: string, message?: string}>}
   */
  static async json(url, { timeoutMs, headers = {}, logger = null, name = 'upstream' }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || 3000));
    if (timer.unref) timer.unref();
    const started = Date.now();
    try {
      const res = await fetch(url, { signal: controller.signal, headers, redirect: 'follow' });
      if (!res.ok) {
        if (logger) logger.warn(`${name} refused (${res.status})`, { url: Upstream.stripKey(url) });
        return { ok: false, status: res.status, reason: REASONS.REFUSED, message: `${name} answered ${res.status}` };
      }
      let json = null;
      try {
        json = await res.json();
      } catch {
        if (logger) logger.warn(`${name} answered non-JSON`, { url: Upstream.stripKey(url) });
        return { ok: false, status: res.status, reason: REASONS.BAD_ANSWER, message: `${name} did not answer JSON` };
      }
      if (logger) logger.debug(`${name} answered in ${Date.now() - started}ms`, { url: Upstream.stripKey(url) });
      return { ok: true, status: res.status, json };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || controller.signal.aborted);
      const reason = aborted ? REASONS.TIMEOUT : REASONS.UNREACHABLE;
      const message = aborted
        ? `${name} timed out after ${Math.max(200, Number(timeoutMs) || 3000)}ms`
        : `${name} could not be reached (${String(err && err.message || err).slice(0, 120)})`;
      if (logger) logger.warn(message, { url: Upstream.stripKey(url) });
      return { ok: false, reason, message };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A credential in a log line is a credential in a log file. */
  static stripKey(url) {
    return String(url).replace(/([?&])(access_token|key|token)=[^&]*/gi, '$1$2=****');
  }

  static query(params) {
    const usp = new URLSearchParams();
    for (const [key, value] of Object.entries(params || {})) {
      if (value === undefined || value === null || value === '') continue;
      usp.set(key, String(value));
    }
    return usp.toString();
  }
}

module.exports = { Upstream, REASONS };
