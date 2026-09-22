'use strict';
/**
 * AccoFinder whole-system check. Usage: node scripts/smoke-test.mjs
 *
 * Requires the dev stack up (scripts/dev-up.ps1): gateway :80, Postgres :5433 and every
 * service. Nothing here is mocked — each suite drives the running system through the
 * gateway with real cookies and reads the databases back as evidence.
 *
 *   e2e/journey.js  the full marketplace journey, ~67 assertions
 *   e2e/notify.js   CONTRACTS §6: a decision in one portal reaches another user's bell
 *   e2e/pages.js    every HTML route of every UI, as the role that owns it
 *   e2e/seed-tenant-answers.js  the seeker's own banking + lifestyle answers, through the form
 *   e2e/gate-probe.js           applying needs a complete profile, and says what is missing
 *   e2e/bank-share-probe.js     the sealed number reaches the one landlord they applied to
 *   e2e/bulk-apply-probe.js     one letter, several ticked listings, per-listing outcomes
 *   e2e/publish-probe.js        a landlord's "Save & Post" goes straight live, staff can take it down
 *   e2e/media-probe.js          CONTRACTS §7/§8.1: a photo travels from upload to every reader's src
 *   e2e/bell-probe.js           CONTRACTS §9: www, portal and provider read one engine bell
 *   e2e/letter-probe.js         CONTRACTS §10: the landlord's own wording, sent on their own channels
 *   e2e/role-journey.js         three brand-new sign-ups work their own product: roles, gate, letter
 *
 * A suite that cannot even sign in is reported as "is the stack up?" rather than as
 * dozens of feature failures.
 */
import { spawn } from 'child_process';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const E2E_DIR = path.join(__dirname, 'e2e');
const SUITES = [
  'journey.js', 'notify.js', 'pages.js',
  'seed-tenant-answers.js', 'gate-probe.js', 'bank-share-probe.js', 'bulk-apply-probe.js',
  'publish-probe.js', 'media-probe.js', 'bell-probe.js', 'letter-probe.js', 'role-journey.js',
];

/** Every port the stack needs, with what lives there. */
const PORTS = [
  [80, 'gateway'],
  [5433, 'postgres'],
  [8000, 'account (PHP)'],
  [3020, 'www'],
  [3100, 'portal'],
  [3200, 'staff'],
  [3300, 'provider'],
  [3400, 'notify'],
  [3500, 'payments'],
  [4000, 'chat'],
];

function listening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setTimeout(600);
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.on('error', () => resolve(false));
  });
}

function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(E2E_DIR, file)], { stdio: 'inherit' });
    child.on('close', (code) => resolve(code === 0));
    child.on('error', () => resolve(false));
  });
}

(async () => {
  const down = [];
  for (const [port, name] of PORTS) {
    if (await listening(port)) console.log(`  ok   :${port} ${name}`);
    else { console.log(`  DOWN :${port} ${name}`); down.push(name); }
  }
  if (down.length) {
    console.log(`\nCannot run the suites: ${down.join(', ')} not listening. Start the stack with scripts/dev-up.ps1.`);
    process.exitCode = 1;
    return;
  }

  const results = [];
  for (const file of SUITES) {
    console.log(`\n════════════════════ ${file} ${'═'.repeat(Math.max(0, 46 - file.length))}`);
    results.push([file, await run(file)]);
  }

  console.log('\n════════════════════ summary');
  for (const [file, ok] of results) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${file}`);
  const failed = results.filter(([, ok]) => !ok).map(([file]) => file);
  if (failed.length) {
    console.log(`\n${failed.length} of ${results.length} suites failed: ${failed.join(', ')}`);
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${results.length} suites passed.`);
  }
})();
