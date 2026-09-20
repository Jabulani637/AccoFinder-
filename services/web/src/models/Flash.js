'use strict';

/**
 * Flash — a one-shot message carried from a POST to the page it redirects to.
 *
 * A value object only: level ∈ success|error|info, and `isReadable` guards the
 * store against junk that might have been hand-crafted.
 */
class Flash {
  static LEVELS = ['success', 'error', 'info'];

  constructor(message, level = 'info') {
    this.message = String(message || '').slice(0, 400);
    this.level = Flash.LEVELS.includes(level) ? level : 'info';
    this.at = new Date().toISOString();
  }

  get isReadable() { return this.message.length > 0; }

  /** Render-ready attributes for the view partial. */
  toView() { return { message: this.message, level: this.level, cssClass: `cf-flash cf-flash-${this.level}` }; }

  static fromRow(row) {
    if (!row || typeof row.message !== 'string') return null;
    const f = new Flash(row.message, row.level);
    f.at = row.at || f.at;
    return f;
  }
}

module.exports = Flash;
