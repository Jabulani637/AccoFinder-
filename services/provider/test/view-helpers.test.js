'use strict';

/**
 * 5-delta-vs-provider-today C3: the seeded desk printed "Average rating 4,5" because every
 * rating went through `toLocaleString('en-ZA')`, whose decimal separator is a comma. A star
 * rating is a fixed-point numeral, so it formats with `toFixed`; `money()` is the other side
 * of the same line and keeps its locale grouping (ZAR amounts are quantities).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ViewHelpers } = require('../src/core/ViewHelpers');

const fmt = new ViewHelpers({});

test('ratings use a dot decimal separator, amounts keep locale grouping', () => {
  assert.equal(fmt.decimal('4.5', 1), '4.5');
  assert.equal(fmt.decimal(4.256, 2), '4.26');
  assert.equal(fmt.decimal('abc'), '—');

  assert.equal(fmt.stars(4.3), '★★★★☆ 4.3');
  assert.equal(fmt.stars(4.5), '★★★★★ 4.5');
  assert.equal(fmt.stars(0), 'not rated yet');

  const amount = fmt.money(1850).replace(/[\u00a0\u202f]/g, ' ');
  assert.equal(amount, 'R 1 850');
  // The asymmetry is the point: a rating is a numeral, an amount is a localized quantity,
  // and en-ZA writes ZAR with a comma separator and a space group ("R 1 850,5").
  assert.equal(fmt.money(1850.5).replace(/[\u00a0\u202f]/g, ' '), 'R 1 850,5');
});

// The 14 slugs seeded at db/schema.sql:491-497. A `<use href="#i-…">` that names a symbol
// the sprite does not carry renders as a blank square, which is the failure R12 forbids.
test('every trade glyph is a real symbol in the shared sprite', () => {
  const svg = fs.readFileSync(path.join(__dirname, '../../../shared/ui/icons.svg'), 'utf8');
  for (const slug of ['plumbing', 'electrical', 'roofing', 'locksmith', 'pest', 'cleaning',
    'appliance', 'painting', 'water', 'gas', 'hvac', 'general', 'gardening', 'security']) {
    const id = fmt.tradeGlyph(slug);
    assert.ok(svg.includes(`id="${id}"`), `${slug} maps to #${id}, which shared/ui/icons.svg does not have`);
  }
});
