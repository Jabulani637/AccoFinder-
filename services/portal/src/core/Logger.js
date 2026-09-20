'use strict';

/** stdout logging, format per CONVENTIONS.md: `[service] LEVEL msg`. */
class Logger {
  static #service = 'portal';
  static #levels = { debug: 10, info: 20, warn: 30, error: 40 };
  static #threshold = Logger.#levels.info;

  static boot(service, env = 'development') {
    Logger.#service = service;
    Logger.#threshold = env === 'production' ? Logger.#levels.info : Logger.#levels.debug;
  }

  static #write(level, msg, extra) {
    if (Logger.#levels[level] < Logger.#threshold) return;
    let line = `[${Logger.#service}] ${level.toUpperCase()} ${msg}`;
    if (extra !== undefined) {
      try { line += ` ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`; }
      catch { line += ' [unserialisable]'; }
    }
    const stream = level === 'error' ? process.stderr : process.stdout;
    stream.write(line + '\n');
  }

  static debug(msg, extra) { Logger.#write('debug', msg, extra); }
  static info(msg, extra) { Logger.#write('info', msg, extra); }
  static warn(msg, extra) { Logger.#write('warn', msg, extra); }
  static error(msg, extra) { Logger.#write('error', msg, extra); }
}

module.exports = { Logger };
