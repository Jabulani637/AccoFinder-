#!/usr/bin/env node
'use strict';

/**
 * Builds the ZIP deployment artefact for services/account (the PHP identity service).
 *
 * The account service now deploys as a container — services/account/Dockerfile, built and pushed by
 * .github/workflows/account.yml — because that settles the one thing this repository could not
 * verify about the built-in App Service PHP runtime: whether it has pdo_pgsql. This script is no
 * longer the deploy path. It stays for two reasons: it is the way to get a PHP site onto Azure
 * without a registry in fifteen minutes, and stage 6.3 of docs/deploy-azure.md still describes the
 * runtime whose docroot problem this solves. Nothing in CI calls it.
 *
 * An operator can run it from the repository root:
 *
 *   node scripts/package-account-deploy.mjs          -> build/accofinder-account.zip
 *   node scripts/package-account-deploy.mjs --list   -> print the plan, write nothing
 *   node scripts/package-account-deploy.mjs --stage  -> staging folder only, no zip
 *
 * Four things happen here that a plain directory copy does not do:
 *
 * 1. shared/ui travels inside the artefact. Every AccoFinder page loads its design system from
 *    /static, and that folder lives at the repository root — a place the deployed site does not
 *    have. App Service unpacks this zip into /home/site/wwwroot and stops there; there is no
 *    checkout above it, so the repository-relative path resolves to nothing and the login page
 *    arrives unstyled. The copy lands at public/static, which is inside the docroot the service's
 *    root .htaccess rewrites into, so a real web server serves it as a file and
 *    src/Core/dev-router.php serves it as its third candidate under `php -S`.
 *    (The image solves the same problem with one COPY line, for the same reason.)
 * 2. The nginx site config is placed at the artefact root as `default`. services/account/.htaccess
 *    makes `public/` the docroot and works under Apache, but the PHP image on App Service runs nginx,
 *    which does not read .htaccess at all — without this file the deployed site has its whole service
 *    directory as its docroot and the root URL resolves to nothing. The portal's Startup Command
 *    copies it over /etc/nginx/sites-available/default (docs/deploy-azure.md stage 6).
 *    deploy/apache-acco.conf is the same docroot decision for the container's Apache, and
 *    src/Core/dev-router.php is the third copy of it, in the development runtime.
 * 3. .env stays out. Its values are App Settings in the portal, and Core/Config.php already lets a
 *    real environment variable win over the file, so shipping it would put live credentials into a
 *    downloadable artefact for no behaviour change. `.env.sample` goes the same way: it carries
 *    this repository's development defaults, including the shared internal token, and a deployed
 *    docroot has no use for either. The container enforces the same rule in .dockerignore.
 * 4. The zip is written here rather than by shelling out to `zip`, so a local build and a CI build
 *    produce the same archive on Windows and Linux. Names are forward-slash, paths are
 *    relative to the service root, and the tree is stored deflated — no external binary involved.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const SERVICE = path.join(ROOT, 'services', 'account');
const NGINX_CONFIG = path.join(SERVICE, 'deploy', 'nginx-default');
const SHARED_UI = path.join(ROOT, 'shared', 'ui');
const BUILD = path.join(ROOT, 'build');
const STAGE = path.join(BUILD, 'account-deploy');
const ZIP = path.join(BUILD, 'accofinder-account.zip');

/* A log is machine state, node_modules belongs to the runner, .env* is the credentials case above,
   and build is this script's own output — re-running must not ingest the previous artefact.
   Note that .htaccess is deliberately NOT skipped: it is what makes the deployed docroot behave
   like the dev one, and dotfiles are otherwise easy to lose in a copy. */
const SKIP_DIRS = new Set(['node_modules', 'logs', '.git', '__pycache__', 'build']);
const isSkipped = (name) => SKIP_DIRS.has(name) || name.startsWith('.env') || name.endsWith('.log');

const argv = process.argv.slice(2);
const LIST = argv.includes('--list');
const STAGE_ONLY = argv.includes('--stage');

/** Fails naming one cause and the exact path, because "input missing" without a path costs a round. */
function need(dir, what) {
  if (!fs.existsSync(dir)) {
    console.error(`package-account-deploy: ${what} is not at ${dir}`);
    process.exit(1);
  }
}

/** Relative, forward-slash paths, sorted, so two builds of the same tree list the same way. */
function collect(dir, base, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    if (isSkipped(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) collect(full, rel, out);
    else if (entry.isFile()) out.push({ full, rel });
  }
  return out;
}

function stage(files) {
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  for (const { full, rel } of files) {
    const dest = path.join(STAGE, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(full, dest);
  }
  // The docroot slot, not a sibling of it: public/static is reachable without any router help.
  const staticRoot = path.join(STAGE, 'public', 'static');
  fs.cpSync(SHARED_UI, staticRoot, { recursive: true });
  /* The nginx site config, at the artefact root under the name the platform's own startup command
     copies from. services/account/.htaccess says "docroot is public/" and Apache reads it; the PHP
     image on App Service runs nginx, which ignores .htaccess entirely, so without this file the
     deployed docroot is the whole service and the root URL resolves to nothing. */
  fs.copyFileSync(NGINX_CONFIG, path.join(STAGE, 'default'));
  return staticRoot;
}

function walkFiles(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, rel, out);
    else out.push({ full, rel });
  }
  return out;
}

// ---- a minimal ZIP writer ----------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* A fixed 2026-01-01 timestamp: the same tree zipped twice gives the same bytes, so a local
   artefact can be compared against the one CI published. */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

const dirEntry = (name) => ({ name: `${name}/`, raw: Buffer.alloc(0), data: Buffer.alloc(0), attrs: 0x10, isDir: true });
const fileEntry = (name, raw) => ({
  name,
  raw,
  data: raw.length ? zlib.deflateRawSync(raw, { level: 9 }) : Buffer.alloc(0),
  attrs: 0x20,
  isDir: false,
});

/** Every path prefix above a file, so an unzipper can build the tree in one pass. */
function dirNames(names) {
  const seen = new Set();
  const out = [];
  for (const name of names) {
    let prefix = '';
    for (const part of name.split('/').slice(0, -1)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      out.push(prefix);
    }
  }
  return out.sort();
}

function buildZip(entries, outPath) {
  const local = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    // A directory has no payload; an empty file is stored rather than deflated, so a zero-byte
    // entry never carries a two-byte deflate frame that its zero uncompressed size contradicts.
    const deflate = !entry.isDir && entry.raw.length > 0;
    const method = deflate ? 8 : 0;
    const body = deflate ? entry.data : entry.raw;
    const crc = crc32(entry.raw);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(DOS_TIME, 10);
    lfh.writeUInt16LE(DOS_DATE, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(entry.raw.length, 22);
    lfh.writeUInt16LE(name.length, 26);
    local.push(lfh, name);
    if (body.length) local.push(body);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0014, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(DOS_TIME, 12);
    cdh.writeUInt16LE(DOS_DATE, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(entry.raw.length, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt32LE(entry.attrs, 38);
    cdh.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cdh, name]));

    offset += 30 + name.length + body.length;
  }

  const body = Buffer.concat(local);
  const table = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(table.length, 12);
  eocd.writeUInt32LE(body.length, 16);
  fs.writeFileSync(outPath, Buffer.concat([body, table, eocd]));
}

// ---- run ---------------------------------------------------------------------------------------

function main() {
  need(SERVICE, 'the account service');
  need(SHARED_UI, 'the shared design system');
  need(NGINX_CONFIG, 'the nginx site config that makes public/ the deployed docroot');

  const files = collect(SERVICE, '', []);
  const staticFiles = walkFiles(SHARED_UI, '', []);

  if (LIST) {
    console.log(`${files.length} file(s) from services/account at the artefact root, plus `
      + `${staticFiles.length} from shared/ui at public/static`);
    console.log('\ntop level of the zip (= /home/site/wwwroot after deploy):');
    const tops = new Map();
    for (const { full, rel } of files) {
      const head = rel.split('/')[0];
      if (rel.includes('/')) tops.set(head, true);
      else if (!tops.has(head)) tops.set(head, fs.statSync(full).isDirectory());
    }
    for (const [name, isDir] of [...tops].sort()) console.log(`  ${name}${isDir ? '/' : ''}`);
    console.log('  default           (services/account/deploy/nginx-default, copied at build time)');
    console.log('  public/static/   (shared/ui, copied at build time)');
    console.log('\nexcluded: .env*, *.log, node_modules, logs, build');
    return;
  }

  stage(files);
  const staticRoot = path.join(STAGE, 'public', 'static');
  if (!fs.existsSync(path.join(staticRoot, 'accofinder.css'))) {
    console.error(`package-account-deploy: staged, but public/static/accofinder.css is not there — shared/ui did not copy.`);
    process.exit(1);
  }
  if (!fs.existsSync(path.join(STAGE, 'default'))) {
    console.error('package-account-deploy: staged, but there is no `default` at the artefact root, so the '
      + 'deployed nginx would keep serving the service root instead of public/.');
    process.exit(1);
  }

  if (STAGE_ONLY) {
    console.log(`staged at ${STAGE} (${files.length} service file(s) + ${staticFiles.length} design-system file(s)); --stage asked for no zip`);
    return;
  }

  const shipped = walkFiles(STAGE, '', []);
  buildZip([
    ...dirNames(shipped.map((s) => s.rel)).map(dirEntry),
    ...shipped.map((s) => fileEntry(s.rel, fs.readFileSync(s.full))),
  ], ZIP);

  const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
  console.log(`wrote ${path.relative(ROOT, ZIP)}  ${kb(fs.statSync(ZIP).size)}  `
    + `${shipped.length} file(s), ${kb(shipped.reduce((a, s) => a + fs.statSync(s.full).size, 0))} unpacked`);
  const leaks = shipped.filter((s) => /(^|\/)\.env/.test(s.rel) || s.rel.endsWith('.log'));
  if (leaks.length) {
    console.error(`package-account-deploy: the artefact contains ${leaks.map((l) => l.rel).join(', ')} — that must not ship.`);
    process.exit(1);
  }
  console.log('no .env, no logs, design system present at public/static');
}

main();
