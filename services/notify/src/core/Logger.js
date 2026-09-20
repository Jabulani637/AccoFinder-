'use strict';
const fs = require('fs');
const path = require('path');

/**
 * Logger — `[notify] LEVEL msg` on stdout/stderr (docs/CONVENTIONS.md "Errors &
 * logging") AND an append-only copy in logs/notify.log.
 *
 * The file matters for this service specifically: the dev email/SMS transports
 * ARE the delivery mechanism, so a console send has to leave a durable trace the
 * Phase 5 success criteria can be checked against ("an email is sent").
 */
class Logger {
  constructor(service = 'notify', level = 'info', opts = {}) {
    this.service = service;
    this.level = level;
    this.levels = { debug: 10, info: 20, warn: 30, error: 40 };
    this.file = opts.file === undefined ? null : opts.file;
    this.fileBroken = false;
  }

  /** Child logger — same sink, prefixed scope (e.g. `mail`, `sms`, `identity`). */
  child(scope) {
    const kid = new Logger(`${this.service}:${scope}`, this.level, { file: this.file });
    kid.parent = this;
    return kid;
  }

  write(level, msg, extra) {
    if (this.levels[level] < (this.levels[this.level] || 20)) return;
    const line = `[${this.service}] ${level.toUpperCase()} ${msg}`;
    const full = extra ? `${line} ${Logger.safe(extra)}` : line;
    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    stream.write(`${full}\n`);
    this.toFile(`${new Date().toISOString()} ${full}`);
  }

  /** Append to logs/notify.log — never let logging break a delivery. */
  toFile(line) {
    if (!this.file || this.fileBroken) return;
    if (this.parent) { this.parent.toFile(line); return; }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${line}\n`);
    } catch (err) {
      this.fileBroken = true;
      process.stderr.write(`[${this.service}] WARN cannot write ${this.file}: ${err.message}\n`);
    }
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
