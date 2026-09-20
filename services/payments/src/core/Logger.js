'use strict';

/**
 * Logger — `[payments] LEVEL msg` on stdout/stderr (docs/CONVENTIONS.md "Errors &
 * logging"). Money calls are logged with ids only — never card data, never full
 * gateway payloads (see LedgerRepo.sanitise); this class adds nothing to that rule
 * but it is the reason a plain stdout logger is enough here.
 */
class Logger {
  constructor(service = 'payments', level = process.env.CF_LOG_LEVEL || 'info') {
    this.service = service;
    this.level = level;
    this.levels = { debug: 10, info: 20, warn: 30, error: 40 };
  }

  write(level, msg, extra) {
    if (this.levels[level] < (this.levels[this.level] || 20)) return;
    const line = `[${this.service}] ${level.toUpperCase()} ${msg}`;
    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    stream.write(extra ? `${line} ${Logger.safe(extra)}\n` : `${line}\n`);
  }

  static safe(value) {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch (err) {
      return String(value);
    }
  }

  debug(msg, extra) { this.write('debug', msg, extra); }
  info(msg, extra) { this.write('info', msg, extra); }
  warn(msg, extra) { this.write('warn', msg, extra); }
  error(msg, extra) { this.write('error', msg, extra); }

  /** Namespaced sub-logger, e.g. logger.child('webhook') → `[payments] webhook …`. */
  child(scope) {
    const wrapped = new Logger(`${this.service}/${scope}`, this.level);
    return wrapped;
  }
}

module.exports = { Logger };
