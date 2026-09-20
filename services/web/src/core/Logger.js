'use strict';

/**
 * Logger — the tiny `[service] LEVEL msg` convention from docs/CONVENTIONS.md.
 * Everything services/web prints goes through here so the log prefix is uniform
 * and stdout stays greppable when dev-up.ps1 merges six services into one console.
 */
class Logger {
  /**
   * @param {{service?: string, silent?: boolean}} opts
   */
  constructor({ service = 'web', silent = false } = {}) {
    this.service = service;
    this.silent = silent;
  }

  line(level, msg, extra) {
    if (this.silent) return;
    const suffix = extra === undefined ? '' : ` ${Logger.safe(extra)}`;
    const out = level === 'ERROR' ? process.stderr : process.stdout;
    out.write(`[${this.service}] ${level} ${msg}${suffix}\n`);
  }

  debug(msg, extra) { this.line('DEBUG', msg, extra); }
  info(msg, extra) { this.line('INFO', msg, extra); }
  warn(msg, extra) { this.line('WARN', msg, extra); }
  error(msg, extra) { this.line('ERROR', msg, extra); }

  /** Child logger with an extra tag, e.g. logger.child('session'). */
  child(tag) {
    return new Logger({ service: `${this.service}:${tag}`, silent: this.silent });
  }

  static safe(value) {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return '[unserialisable]';
    }
  }
}

module.exports = Logger;
