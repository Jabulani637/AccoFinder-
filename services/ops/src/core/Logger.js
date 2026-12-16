'use strict';

/**
 * Logger — single stdout format for the whole platform:
 *   [staff] LEVEL message
 * (docs/CONVENTIONS.md "Errors & logging").
 */
class Logger {
  constructor(service = 'staff') {
    this.service = service;
  }

  emit(level, msg, extra) {
    const tail = extra === undefined ? '' : ` ${Logger.safeJson(extra)}`;
    const line = `[${this.service}] ${level} ${msg}${tail}`;
    if (level === 'ERROR') process.stderr.write(line + '\n');
    else process.stdout.write(line + '\n');
  }

  debug(msg, extra) { this.emit('DEBUG', msg, extra); }
  info(msg, extra) { this.emit('INFO', msg, extra); }
  warn(msg, extra) { this.emit('WARN', msg, extra); }
  error(msg, extra) { this.emit('ERROR', msg, extra); }

  static safeJson(value) {
    try {
      return JSON.stringify(value);
    } catch (e) {
      return '"<unserialisable>"';
    }
  }
}

module.exports = { Logger };
