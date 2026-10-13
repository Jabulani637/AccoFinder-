#!/usr/bin/env node
'use strict';

/**
 * Builds the sprite the app actually reads (`shared/ui/icons.svg`) from the handoff icon
 * pack (`shared/ui/icons/web/icons.json`), so the pack is the source of truth for its 31
 * glyphs instead of a folder nothing references.
 *
 * The views ask for `#i-*` names and several are written by other hands, so this never
 * renames or drops a symbol: a pack glyph is published under every app name that is that
 * glyph, and a symbol the pack has no equivalent for is carried over untouched.
 *
 *   node tools/build-icon-sprite.js           write the sprite
 *   node tools/build-icon-sprite.js --check   print drift, change nothing, exit 1 if stale
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PACK_FILE = path.join('shared', 'ui', 'icons', 'web', 'icons.json');
const SPRITE_FILE = path.join('shared', 'ui', 'icons.svg');

/** A stroke the pack has no glyph for, drawn on its 24 grid at 2px with round joins. */
const stroke = (value) => ({ d: value });

/** app symbol name -> the pack key(s) it is, spelled the way `icons.json` spells them. */
const FROM_PACK = {
  'i-home': ['home'],
  'i-house': ['house'],
  'i-search': ['search'],
  'i-find': ['search'],
  'i-community': ['comm'],
  'i-messages': ['chat'],
  'i-applications': ['doc'],
  'i-file': ['doc'],
  'i-bell': ['bell'],
  'i-person': ['user'],
  'i-profile': ['user'],
  'i-filter': ['filter'],
  'i-chevron-right': ['chev'],
  'i-chevron-left': ['back'],
  'i-chevron-down': ['down'],
  'i-heart': ['heart'],
  'i-card': ['card'],
  'i-wallet': ['card', stroke('M16 14h2')],
  'i-check': ['check'],
  'i-close': ['close'],
  'i-shield-check': ['shield', stroke('M9 12l2 2 4-4')],
  'i-pin': ['pin'],
  'i-share': ['share'],
  'i-wrench': ['wrench'],
  'i-phone': ['phone'],
  'i-back': ['back'],
  'i-plus': ['plus'],
  'i-minus': ['minus'],
  'i-cal': ['cal'],
  'i-sort': ['sort'],
  'i-cam': ['cam'],
  'i-key': ['key'],
  'i-refresh': ['refresh'],
  'i-alert': ['alert'],
  'i-send': ['send'],
  'i-trash': ['trash'],
};

/**
 * Names the code asks for that the pack has no glyph for. `i-gear` and `i-briefcase` are
 * what shared/ui/navbar.js hangs the staff and provider entries on, and a `<use>` pointing
 * at a symbol that is not in the sprite draws nothing, so those two must exist somewhere.
 */
const APP_OWNED = {
  'i-gear': { sameAs: 'i-settings' },
  'i-briefcase': {
    markup: '<rect x="2" y="7" width="20" height="14" rx="2"/>'
      + '<path d="M16 7V5a2 2 0 00-2-2h-4a2 2 0 00-2 2v2"/>',
  },
};

const check = process.argv.includes('--check');
const pack = JSON.parse(fs.readFileSync(path.join(ROOT, PACK_FILE), 'utf8'));
const spritePath = path.join(ROOT, SPRITE_FILE);
const existing = fs.readFileSync(spritePath, 'utf8');

const ATTRS = `viewBox="${pack.viewBox}" fill="none" stroke="currentColor"`
  + ` stroke-width="${pack.strokeWidth}" stroke-linecap="${pack.strokeLinecap}"`
  + ` stroke-linejoin="${pack.strokeLinejoin}"`;

/** Every `<symbol>` line already in the sprite, in order, as [name, inner markup]. */
function readSymbols(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^<symbol id="([^"]+)"[^>]*>(.*)<\/symbol>$/);
    if (m) out.push([m[1], m[2]]);
  }
  return out;
}

const fromPack = (parts) => parts.map((part) => (typeof part === 'string'
  ? pack.icons[part].map((d) => `<path d="${d}"/>`).join('')
  : `<path d="${part.d}"/>`)).join('');

const current = readSymbols(existing);
const byName = new Map(current);
const notes = [];
const lines = [];

const symbol = (name, markup) => `<symbol id="${name}" ${ATTRS}>${markup}</symbol>`;
const note = (name, before, after, why) => {
  if (before === after) return;
  notes.push(before === undefined ? `${name}: added (${why})` : `${name}: ${why}`);
};

for (const [name, inner] of current) {
  let markup = inner;
  if (FROM_PACK[name]) {
    markup = fromPack(FROM_PACK[name]);
    note(name, inner, markup, `rebuilt from the pack as ${FROM_PACK[name].map((part) => (typeof part === 'string' ? part : 'one added stroke')).join(' + ')}`);
  } else if (APP_OWNED[name]) {
    markup = APP_OWNED[name].markup || byName.get(APP_OWNED[name].sameAs) || inner;
    note(name, inner, markup, `now the declared app-owned art`);
  }
  lines.push(symbol(name, markup));
}

for (const [name, own] of Object.entries(APP_OWNED)) {
  if (byName.has(name)) continue;
  const markup = own.markup || byName.get(own.sameAs);
  if (!markup) throw new Error(`${name} copies ${own.sameAs}, which the sprite does not have`);
  lines.push(symbol(name, markup));
  notes.push(`${name}: added, code asks for it and the sprite did not have it (${own.markup ? 'app-owned art' : `same drawing as ${own.sameAs}`})`);
}

const used = new Set(Object.values(FROM_PACK).flat().filter((part) => typeof part === 'string'));
const unused = Object.keys(pack.icons).filter((key) => !used.has(key));

const bom = existing.startsWith('﻿') ? '﻿' : '';
const built = `${bom}<svg xmlns="http://www.w3.org/2000/svg" style="display:none">\n`
  + `<!-- Generated by tools/build-icon-sprite.js from ${PACK_FILE.split(path.sep).join('/')}`
  + `: change the pack, not these symbols. -->\n`
  + `${lines.join('\n')}\n</svg>`;

console.log(`${lines.length} symbols in the sprite: ${Object.keys(FROM_PACK).length} drawn from`
  + ` the pack, ${lines.length - Object.keys(FROM_PACK).length} app-owned`);
if (unused.length) console.log(`pack glyphs nothing asks for yet: ${unused.join(', ')}`);
for (const line of notes) console.log('  ' + line);
if (!notes.length) console.log('  every symbol already matches the pack');

if (built === existing) {
  console.log(`${SPRITE_FILE} is exactly what the pack says. Nothing written.`);
  process.exit(0);
}
if (check) {
  console.log(`STALE: ${SPRITE_FILE} does not match the pack. Run: node tools/build-icon-sprite.js`);
  process.exit(1);
}

fs.writeFileSync(spritePath, built, 'utf8');
console.log(`wrote ${SPRITE_FILE} (${Buffer.byteLength(built)} bytes, was ${Buffer.byteLength(existing)})`);
