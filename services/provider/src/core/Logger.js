'use strict';

/**
 * Logger — `[service] LEVEL msg` on stdout/stderr (docs/CONVENTIONS.md "Errors &
 * logging"). Kept tiny on purpose: the dev runner pipes stdout, Azure streams it.
 */
class Logger {
  constructor(service = 'provider', level = 'info') {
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
}

module.exports = { Logger };
