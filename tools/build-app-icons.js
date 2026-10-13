#!/usr/bin/env node
'use strict';

/**
 * tools/build-app-icons.js — renders `shared/ui/app-icons/*.png` from the brand SVG.
 *
 * The icons used to be committed binaries with nothing in the repo that could produce them, so
 * changing the mark meant an image editor and a hope. This tool is that producer: it reads the
 * same source `tools/build-app-assets.js` reads (`shared/ui/logos/accofinder-mark-on-dark.svg`),
 * rasterises it here, and writes every size the PWA manifest, the iOS home screen and the Expo
 * app ask for.
 *
 * Zero dependencies, because the rest of `tools/` is: the path is flattened to polygons, filled
 * by scanline with the nonzero rule SVG defaults to, and anti-aliased by sub-rows. The disc is
 * sampled on a grid instead. The PNG is assembled by hand around `node:zlib`.
 *
 * The artwork sits on a full-bleed brand-blue ground and the disc is drawn at 70 % of the canvas
 * rather than edge to edge, because both surfaces that show it mask the icon to a circle: the
 * phone's launch splash and the Android adaptive tile. Filling the canvas made the mark read as a
 * slab; the margin is what makes it read as a logo.
 *
 *   node tools/build-app-icons.js            write every size
 *   node tools/build-app-icons.js --check    report drift, write nothing
 */

const fs = require('fs');
const path = require('path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const MARK_SRC = path.join(ROOT, 'shared', 'ui', 'logos', 'accofinder-mark-on-dark.svg');
const OUT_DIR = path.join(ROOT, 'shared', 'ui', 'app-icons');
const GROUND = '#0B5FD1';
/** Radius of the white disc as a fraction of the canvas, for big and small targets. */
const DISC = { large: 0.35, small: 0.47 };

const SIZES = [
  ['app-icon-48.png', 48], ['app-icon-96.png', 96], ['app-icon-120.png', 120],
  ['app-icon-152.png', 152], ['app-icon-167.png', 167], ['app-icon-180.png', 180],
  ['app-icon-192.png', 192], ['app-icon-512.png', 512], ['app-icon-1024.png', 1024],
  ['favicon-16.png', 16], ['favicon-32.png', 32], ['favicon-48.png', 48],
];

const CHECK = process.argv.includes('--check');

/* ---------------------------------------------------------------- the source */

/** Reads the mark's disc and glyph out of the SVG, the same three facts build-app-assets.js parses. */
function readMark() {
  const svg = fs.readFileSync(MARK_SRC, 'utf8');
  const box = /viewBox="([\d.\s-]+)"/.exec(svg);
  const disc = /<circle[^>]*cx="([\d.]+)"[^>]*cy="([\d.]+)"[^>]*r="([\d.]+)"[^>]*fill="([^"]+)"/.exec(svg);
  const glyph = /<path[^>]*d="([^"]+)"[^>]*fill="([^"]+)"/.exec(svg);
  if (!box || !disc || !glyph) {
    throw new Error(`${MARK_SRC} must hold one viewBox, one <circle> and one <path>`);
  }
  const [, x, y, w, h] = box[1].trim().split(/\s+/).map(Number);
  return {
    origin: [x, y],
    size: [w, h],
    disc: { cx: Number(disc[1]), cy: Number(disc[2]), r: Number(disc[3]), fill: disc[4] },
    glyph: { d: glyph[1], fill: glyph[2] },
  };
}

/**
 * Absolute M/L/H/V/Q/Z only — which is all this mark uses. Anything else throws rather than
 * quietly drawing the wrong shape, because a silently-wrong icon ships.
 */
function flatten(d) {
  const subpaths = [];
  let cur = null;
  let pen = [0, 0];
  let start = [0, 0];
  const tokens = d.match(/[MmLlHhVvQqZz]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || [];
  const num = () => Number(tokens.shift());

  const move = (p) => {
    if (cur && cur.length > 1) subpaths.push(cur);
    cur = [p];
    start = p;
    pen = p;
  };
  const line = (p) => { cur.push(p); pen = p; };

  while (tokens.length) {
    const cmd = tokens.shift();
    switch (cmd) {
      case 'M': move([num(), num()]); while (tokens.length && !isNaN(Number(tokens[0]))) line([num(), num()]); break;
      case 'L': line([num(), num()]); while (tokens.length && !isNaN(Number(tokens[0]))) line([num(), num()]); break;
      case 'H': line([num(), pen[1]]); while (tokens.length && !isNaN(Number(tokens[0]))) line([num(), pen[1]]); break;
      case 'V': line([pen[0], num()]); while (tokens.length && !isNaN(Number(tokens[0]))) line([pen[0], num()]); break;
      case 'Q': {
        const c = [num(), num()];
        const to = [num(), num()];
        // 24 segments per quadratic: the glyph's two curves are the only bends in the mark.
        for (let i = 1; i <= 24; i += 1) {
          const t = i / 24;
          const mt = 1 - t;
          line([mt * mt * pen[0] + 2 * mt * t * c[0] + t * t * to[0], mt * mt * pen[1] + 2 * mt * t * c[1] + t * t * to[1]]);
        }
        pen = to;
        break;
      }
      case 'Z': case 'z':
        if (cur && start) cur.push(start);
        pen = start;
        break;
      default:
        throw new Error(`path command "${cmd}" is not supported by this renderer`);
    }
  }
  if (cur && cur.length > 1) subpaths.push(cur);
  return subpaths;
}

/* ---------------------------------------------------------------- rasterising */

/** Nonzero-winding scanline fill, anti-aliased across `ss` sub-rows and fractionally along x. */
function pathCoverage(subpaths, size, ss) {
  const acc = new Float32Array(size * size);
  const edges = [];
  for (const poly of subpaths) {
    for (let i = 0; i < poly.length - 1; i += 1) {
      const [x0, y0] = poly[i];
      const [x1, y1] = poly[i + 1];
      if (y0 !== y1) edges.push([x0, y0, x1, y1]);
    }
  }
  const xs = [];
  for (let j = 0; j < size * ss; j += 1) {
    const y = (j + 0.5) / ss;
    xs.length = 0;
    for (const [x0, y0, x1, y1] of edges) {
      if ((y0 <= y && y < y1) || (y1 <= y && y < y0)) {
        xs.push([x0 + ((y - y0) / (y1 - y0)) * (x1 - x0), y1 > y0 ? 1 : -1]);
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a[0] - b[0]);
    const row = Math.floor(j / ss);
    let winding = 0;
    let open = 0;
    for (const [x, dir] of xs) {
      winding += dir;
      if (winding !== 0 && open === 0) { open = x; } else if (winding === 0 && open !== 0) {
        span(acc, size, row, open, x, ss);
        open = 0;
      }
    }
  }
  return acc;
}

function span(acc, size, row, x0, x1, ss) {
  const from = Math.max(0, Math.floor(x0));
  const to = Math.min(size - 1, Math.ceil(x1) - 1);
  for (let col = from; col <= to; col += 1) {
    const lo = Math.max(x0, col);
    const hi = Math.min(x1, col + 1);
    if (hi > lo) acc[row * size + col] += (hi - lo) / ss;
  }
}

/** Supersampled disc coverage — cheap enough to do per sample, exact enough at 4x4. */
function discCoverage(cx, cy, r, size, ss) {
  const out = new Float32Array(size * size);
  const rr = r * r;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let hit = 0;
      for (let sy = 0; sy < ss; sy += 1) {
        const dy = py + (sy + 0.5) / ss - cy;
        for (let sx = 0; sx < ss; sx += 1) {
          const dx = px + (sx + 0.5) / ss - cx;
          if (dx * dx + dy * dy <= rr) hit += 1;
        }
      }
      if (hit) out[py * size + px] = hit / (ss * ss);
    }
  }
  return out;
}

function rgb(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Paints one icon: blue ground, white disc, blue glyph, each alpha-blended over what is under it. */
function render(mark, size) {
  const fit = size <= 64 ? DISC.small : DISC.large;
  // The mark is authored with its disc touching the viewBox edge, so `fit / 0.5` is how much of
  // the artwork survives into the canvas, and the centre stays put.
  const k = (size / 100) * (fit / 0.5);
  const px = (v) => (v - mark.disc.cx) * k + size / 2;
  const py = (v) => (v - mark.disc.cy) * k + size / 2;

  const glyph = flatten(mark.glyph.d).map((poly) => poly.map(([x, y]) => [px(x), py(y)]));
  const disc = discCoverage(px(mark.disc.cx), py(mark.disc.cy), mark.disc.r * k, size, 4);
  const cover = pathCoverage(glyph, size, 4);

  const ground = rgb(GROUND);
  const white = rgb(mark.disc.fill);
  const ink = rgb(mark.glyph.fill);
  const buf = Buffer.alloc(size * size * 4);

  for (let i = 0, p = 0; i < size * size; i += 1, p += 4) {
    let [r, g, b] = ground;
    const d = Math.min(1, disc[i]);
    if (d) { r += (white[0] - r) * d; g += (white[1] - g) * d; b += (white[2] - b) * d; }
    const c = Math.min(1, cover[i]);
    if (c) { r += (ink[0] - r) * c; g += (ink[1] - g) * c; b += (ink[2] - b) * c; }
    buf[p] = Math.round(r); buf[p + 1] = Math.round(g); buf[p + 2] = Math.round(b); buf[p + 3] = 255;
  }
  return buf;
}

/* ---------------------------------------------------------------- PNG assembly */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    const from = y * (size * 4 + 1);
    raw[from] = 0; // filter: none
    pixels.copy(raw, from + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------------------------------------------------------- main */

function main() {
  const mark = readMark();
  const stale = [];
  for (const [name, size] of SIZES) {
    const target = path.join(OUT_DIR, name);
    const png = encodePng(size, render(mark, size));
    const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
    if (before && before.equals(png)) {
      console.log(`  ok      ${name} (${size}x${size})`);
      continue;
    }
    stale.push(name);
    if (CHECK) { console.log(`  STALE   ${name} (${size}x${size})`); continue; }
    fs.writeFileSync(target, png);
    console.log(`  wrote   ${name} (${size}x${size}, ${png.length} bytes)`);
  }
  if (CHECK && stale.length) {
    console.error(`\n${stale.length} icon(s) in shared/ui/app-icons are not what ${path.relative(ROOT, MARK_SRC)} renders. Run: node tools/build-app-icons.js`);
    process.exitCode = 1;
  }
}

main();
