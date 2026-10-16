'use strict';

/**
 * Money on a payments page is rendered from two different units, and a page that gets them mixed lies in
 * the most expensive way possible.
 *
 * `Money.cents()` reads its input as RANDS (it is the NUMERIC-string normaliser, so "6100.00" → 610000).
 * `money()`'s `asCents` branch once routed integer cents through it anyway, which multiplied every cent
 * figure by 100: `moneyCents(600000)` — a R 6 000.00 rent — rendered as "R 600 000,00" on the billing page,
 * the stat cards, every pay button and every period total. The database, the ledger and the API were all
 * correct; only the page was wrong, which is exactly the class of defect a unit test on the formatter is
 * for, because no amount check through the JSON doors would ever see it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { ViewHelpers } = require('../src/core/ViewHelpers');
const { Money } = require('../src/core/Money');

const fmt = new ViewHelpers();

// en-ZA groups with a non-breaking space (U+00A0) and separates decimals with a comma. `plain()` swaps the
// grouping character for an ordinary space so the assertions below are readable; the locale itself is
// pinned by these lines — changing it should mean editing this file, not silently changing every page.
const GROUP = String.fromCharCode(0x00a0); // the en-ZA grouping character, spelled out rather than pasted
const plain = (value) => String(value).split(GROUP).join(' ');

test('integer cents render as the rand amount they are, not a hundred times it', () => {
  assert.equal(plain(fmt.moneyCents(600000)), 'R 6 000,00');
  assert.equal(plain(fmt.moneyCents(610000)), 'R 6 100,00');
  assert.equal(plain(fmt.moneyCents(505161)), 'R 5 051,61');
  assert.equal(plain(fmt.moneyCents(100)), 'R 1,00');
  assert.equal(plain(fmt.moneyCents(99)), 'R 0,99');
  assert.equal(plain(fmt.moneyCents(0)), 'R 0,00');
});

test('the two units a page holds agree with each other', () => {
  // The bill's own NUMERIC string and the cents the API carries must not render as different money.
  assert.equal(fmt.moneyCents(610000), fmt.money('6100.00'));
  assert.equal(fmt.moneyCents(Money.centsOf('5800.00')), fmt.money('5800.00'));
  assert.equal(fmt.moneyCents(Money.centsOf('0.00')), fmt.money('0.00'));
  assert.equal(fmt.moneyCents(Money.centsOf('17251.61')), fmt.money('17251.61'));
});

test('a rand value still renders as rands', () => {
  assert.equal(plain(fmt.money('1234.56')), 'R 1 234,56');
  assert.equal(plain(fmt.money(1234.56)), 'R 1 234,56');
  assert.equal(plain(fmt.money('1234.56', { withUnit: false })), '1 234,56');
});

test('nothing that is not money becomes "R 0,00" quietly', () => {
  // A page that shows R 0,00 for a value it could not read tells a guest they owe nothing.
  for (const junk of [null, undefined, '', 'abc', NaN, Infinity]) {
    assert.equal(fmt.moneyCents(junk), '—', `moneyCents(${String(junk)})`);
    assert.equal(fmt.money(junk), '—', `money(${String(junk)})`);
  }
});

test('exact() keeps the NUMERIC string the ledger wrote, without re-rounding it', () => {
  assert.equal(fmt.exact(610000), '6100.00');
  assert.equal(fmt.exact(505161), '5051.61');
  assert.equal(fmt.exact('nonsense'), '—');
});

test('a negative amount keeps its sign', () => {
  // Refunds and reversals travel through the same helper; "R -100,00" must not become R 100,00 paid.
  assert.equal(plain(fmt.moneyCents(-10000)), 'R -100,00');
  assert.equal(fmt.exact(-10000), '-100.00');
});
