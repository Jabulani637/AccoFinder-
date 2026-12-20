#!/usr/bin/env node
'use strict';

/**
 * ip-chain-check.js — asks a running desk, from this machine, which address it thinks called.
 *
 * Priority 3 of the 2026-12-19 release report (finding F11) is a question about the deployment, not
 * about the code: on Azure App Service the hop that PHP sees as the socket peer is ARR's own front
 * end, and that address rotates from request to request. Read right-most from `X-Forwarded-For` —
 * which is what shipped — every guess in a burst lands in a fresh throttle bucket, so the
 * per-address login limit is present, running, and charging the platform instead of the caller.
 * Locally this is invisible, because the gateway replaces the header with its own peer address and
 * nothing rotates.
 *
 * The behaviour cannot be settled from documentation (Azure's own pages describe two different
 * things depending on the tier), so it is settled by measurement: `GET /api/internal/ip-shape`
 * reports what the address reader decided on that very request, and this script asks it N times in
 * a row from one machine and counts how many *different* callers it was told about. The reported
 * `chosen_fingerprint` is the same 12-hex truncation of the same SHA-256 that
 * `AuthThrottleRepository` uses as the `login|address|…` key, so:
 *
 *   one distinct digest over N samples  →  one bucket, which is the pass condition
 *   N distinct digests over N samples   →  F11, exactly as it reached production
 *
 * What it prints, and what it never prints: address *classes*, per-hop digests, hop counts, the
 * strategy in force, the size of the trust list, and the fingerprint of the chosen address. An IP
 * is a person's position on the network, so no address leaves the desk in either direction — which
 * also means the output is safe to paste into a report. The token is read from the environment
 * (default `CF_INTERNAL_SECRET`, or `--token-env NAME` to point at another) and only its length is
 * ever named.
 *
 * Then it asks the harder question, which is Priority 3's "test spoofed forwarding headers": the
 * `spoofProbe` below writes its own forwarding header and sees whether the desk notices. One bucket
 * per caller proves the front end is being walked correctly; a caller still choosing its own bucket
 * proves the platform *appends* to a header it was handed, and those two failures have different
 * fixes, so they are measured and reported separately. Which header gets forged is `--spoof-header`,
 * and it should be run once per name in `CF_IP_HEADERS` — on Azure that is `x-forwarded-for` and
 * `x-client-ip`, and the second one is the header the reading now depends on.
 *
 * Stability is not the only question, so neither is it the only answer read. `chosen_from` says whether
 * the desk found the caller in a header or gave up and charged its own socket: a steady digest can be a
 * working limit or one shared by every caller of the desk, and those two look identical without the
 * source. That distinction is what the 2026-12-20 production run turned on (docs/deploy-azure.md §11X).
 *
 *   node tools/ip-chain-check.js --base http://127.0.0.1:8000                the local service
 *   node tools/ip-chain-check.js --base https://account.accofinder.test      local, through the gateway
 *   CF_INTERNAL_SECRET=… node tools/ip-chain-check.js --base https://<desk>.azurewebsites.net --samples 12
 *   node tools/ip-chain-check.js --base … --token-file services/account/.env  read it from where it is kept
 *   … --spoof 6 | --no-spoof                                                how many forgeries to send
 *   … --check                                                              CI shape: a note becomes a failure
 *
 * Exit 0 passed, 1 failed, 2 nothing was measured.
 *
 * The token arrives from the environment (`--token-env` to name another variable) or from a file
 * this script reads (`--token-file`, an `KEY=value` file like a service .env, or a file holding only
 * the secret). Never as a command-line argument: argv is readable to every process on the machine,
 * which is how a secret gets into somebody else's shell history and a support ticket.
 *
 * Run it against the real URL, not just localhost. A local pass proves the code; only a run through
 * the platform's front end proves the configuration, and the whole finding was that those two
 * answers differed.
 *
 * Zero dependencies, like every other file in tools/: node's own fetch, and nothing else.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

const argv = process.argv;

function value(name) {
  const index = argv.indexOf(name);
  return index > -1 ? argv[index + 1] : null;
}
function has(name) {
  return argv.indexOf(name) > -1;
}

const BASE = (value('--base') || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const SAMPLES = Math.max(1, Math.min(60, Number(value('--samples') || 12) || 12));
const PAUSE_MS = Math.max(0, Number(value('--pause') || 150));
const TOKEN_ENV = value('--token-env') || 'CF_INTERNAL_SECRET';
const TOKEN_FILE = value('--token-file');
const TOKEN_KEY = value('--token-key') || 'CF_INTERNAL_SECRET';
/* The spoof probe is the second half of the finding, so it runs unless told not to. `--spoof 0` and
   `--no-spoof` both mean skip: a CI run that only wants the rotation answer can stop at the samples. */
const SPOOF = (() => {
  if (has('--no-spoof')) return 0;
  const asked = Number(value('--spoof'));
  return Number.isFinite(asked) ? Math.max(0, Math.min(8, asked)) : 4;
})();
const AS_CHECK = has('--check');
const SHOW_CHAIN = has('--verbose');
/*
 * Which header the spoof probe writes. `x-forwarded-for` by default because that is the chain the walk
 * was designed around, but the Azure measurement (docs/deploy-azure.md section 11X) found the caller in
 * `x-client-ip` instead — and a candidate list is only as safe as its least-trusted member. So the probe
 * can be aimed at any header in `CF_IP_HEADERS`: `--spoof-header x-client-ip` is the run that tests the
 * one this deployment now reads.
 */
const SPOOF_HEADER = (value('--spoof-header') || 'x-forwarded-for').toLowerCase();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The door's answer, minus anything that could be resolved back to a machine. */
function shapeOf(body) {
  return {
    strategy: String(body.strategy || ''),
    peerClass: String(body.peer_class || ''),
    peerTrusted: body.peer_trusted === true,
    trustedEntries: Number(body.trusted_entries || 0),
    hopCount: Number(body.hop_count || 0),
    hopClasses: Array.isArray(body.hop_classes) ? body.hop_classes.map(String) : [],
    hopFingerprints: Array.isArray(body.hop_fingerprints) ? body.hop_fingerprints.map(String) : [],
    chosenClass: String(body.chosen_class || ''),
    chosenDigest: String(body.chosen_fingerprint || ''),
    isCaller: body.chosen_is_caller === true,
    /*
     * `chosen_from` is the field this whole tool exists to read. A steady digest is not enough: a desk
     * can be stable because it found the caller, or because it gave up and charged its own socket —
     * which on App Service is one bucket shared by every member of the scale unit. Only the source says
     * which of the two was measured.
     */
    chosenFrom: String(body.chosen_from || ''),
    candidates: Array.isArray(body.header_candidates) ? body.header_candidates.map(String) : [],
    headers: body.address_headers && typeof body.address_headers === 'object' ? body.address_headers : {},
    verdict: String(body.verdict || ''),
  };
}

async function askOnce(token, spoof = null, spoofHeader = 'x-forwarded-for') {
  const headers = { Accept: 'application/json', 'X-Internal-Token': token };
  if (spoof !== null) headers[spoofHeader] = spoof;
  let response;
  try {
    response = await fetch(`${BASE}/api/internal/ip-shape`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    return { error: `no answer from ${BASE} — ${err.message}` };
  }
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* an HTML error page from the front end */ }
  if (response.status === 403) {
    return { error: `403 ${(json && json.error && json.error.code) || 'forbidden'} — the desk refused this token. `
      + 'The secret this run read is not the one that desk runs. A rotated secret and a stale copy of it '
      + 'look identical here, so check the desk setting before the file.' };
  }
  if (response.status === 404) {
    return { error: `404 on ${BASE}/api/internal/ip-shape — this desk is running code from before the door existed. `
      + 'Deploy the P3 change, then re-run.' };
  }
  if (!json || typeof json !== 'object') {
    return { error: `${response.status} and a body that is not JSON: ${text.slice(0, 120)}` };
  }
  if (response.status !== 200) {
    return { error: `${response.status} ${JSON.stringify(json).slice(0, 160)}` };
  }
  return { shape: shapeOf(json) };
}

/** One header's story across samples: present on every request, and always the same address? */
function headerReport(samples, key) {
  const seen = samples.map((s) => s.headers[key]).filter(Boolean);
  if (seen.length === 0) return null;
  const digests = new Set(seen.map((h) => String(h.fingerprint)));
  /* Every hop, left first, from the sample that carried the most: the property the reading rests on is
     "the right-most one is the platform's and it does not move", and one entry per header cannot show it. */
  const widest = seen.reduce((a, b) => ((Number(b.entries) || 0) > (Number(a.entries) || 0) ? b : a));
  return {
    present: seen.length,
    entries: Math.max(...seen.map((h) => Number(h.entries) || 0)),
    hopList: Array.isArray(widest.hops) ? widest.hops : [],
    classes: [...new Set(seen.map((h) => String(h.class)))].join('/'),
    stable: digests.size === 1,
    digests: digests.size,
  };
}

function line(mark, label, detail) {
  console.log(`  ${mark}  ${label}${detail ? `  ${detail}` : ''}`);
}

/**
 * The same 12-hex truncation of SHA-256 both services use for an address-keyed throttle bucket.
 * Re-derived here, in three lines, rather than imported from either service, because a tool that has
 * to load one runtime's internals to answer a question about two of them is a tool nobody runs.
 */
function digestOf(address) {
  return crypto.createHash('sha256').update(String(address)).digest('hex').slice(0, 12);
}

/**
 * Priority 3's second question: can a caller choose the address it is charged to?
 *
 * A per-address limit is only worth having if the address is not the caller's invention, and there are
 * two ways a deployment fails that test. One is F11, which the sample loop above measures. The other is
 * invisible to that loop and is what this probe asks: a caller writes its own `X-Forwarded-For`, the
 * front end *appends* to it instead of replacing it, and a walk that stops at the first address it does
 * not trust therefore stops at a number that came out of a script. Every request then lands in a bucket
 * the attacker named — fresh for every guess, and, worse, a way to lock a neighbour out of sign-in by
 * spending their address.
 *
 * The honest answer depends on the platform, not on this repository, which is the whole reason it is
 * measured. `entries` is printed alongside the digest because the two facts together say what the front
 * end did: an entry count that grows with each forged header is a proxy that appends.
 *
 * @param {string} token @param {string|null} baseline the digest the stable samples agreed on
 */
async function spoofProbe(token, baseline) {
  console.log(`\n--- spoofed ${SPOOF_HEADER} headers — ${SPOOF} requests ---\n`);
  if (baseline === null) {
    line('note', 'skipped', 'the samples above did not agree on one caller, so there is no baseline to compare a '
      + 'forgery against. Fix the reading first, then re-run this.');
    return { verdict: 'blocked' };
  }
  line('··', 'baseline', `every clean request so far was charged to digest ${baseline}`);

  let believed = 0;
  let answered = 0;
  let appended = 0;
  const entries = new Set();
  let peerClass = '';
  let answeredFrom = '';
  for (let i = 0; i < SPOOF; i += 1) {
    // RFC 5737 again: 203.0.113.240-247 belong to nobody, so a forgery here cannot frame a member.
    const forged = `203.0.113.${240 + i}`;
    const result = await askOnce(token, forged, SPOOF_HEADER);
    if (result.error) {
      line('FAIL', 'the door answered', result.error);
      return { verdict: 'blocked' };
    }
    const shape = result.shape;
    answered += 1;
    peerClass = shape.peerClass;
    answeredFrom = shape.chosenFrom;
    const moved = shape.chosenDigest !== baseline;
    const seen = shape.headers && shape.headers[SPOOF_HEADER];
    /*
     * "Did the platform touch my header?" is answered by the header itself, not by the peer class. On
     * Azure the peer is link-local and *is* believed by class — the same class a laptop's loopback peer
     * has — so class cannot tell a front end from no front end. The chain can: my forgery arrives as one
     * hop, and a proxy that appended leaves another one beside it.
     */
    const mine = seen ? (Array.isArray(shape.headers[SPOOF_HEADER].hops)
      && shape.headers[SPOOF_HEADER].hops.some((hop) => String(hop.fingerprint) === digestOf(forged))) : false;
    const grew = Boolean(seen) && Number(seen.entries) > 1;
    if (mine && grew) appended += 1;
    if (seen) entries.add(Number(seen.entries) || 0);
    if (moved) believed += 1;
    line(moved ? '··' : 'ok', `#${i + 1}`, `wrote ${forged} (digest ${digestOf(forged)}) into ${SPOOF_HEADER} → `
      + (moved ? `charged ${shape.chosenDigest} instead` : 'held the baseline')
      + (seen ? ` · header carried ${seen.entries} entr${seen.entries === 1 ? 'y' : 'ies'} `
        + `[${(seen.hops || []).map((hop) => hop.class).join(', ')}]` : ' · no header arrived')
      + ` · answered from ${shape.chosenFrom || 'unknown'}`);
    if (i < SPOOF - 1) await sleep(PAUSE_MS);
  }

  if (answered === 0) return { verdict: 'blocked' };

  if (believed === 0) {
    line('PASS', 'a caller\'s own header is not believed', `${answered} forgeries, none of them chosen: the desk `
      + 'charges the address the platform reported, so the per-address counters cannot be gamed from here');
    return { verdict: 'pass' };
  }

  /*
   * Something was believed, so the only question left is whether a front end was involved. Aimed straight
   * at the process there is nothing between this script and the reader, so the header arrives with one
   * entry and the "believed" answer is the rule working as designed on a laptop — a note. Once a proxy
   * has appended to the chain, the caller's value and the platform's are both in there, and choosing the
   * caller's is the defect Priority 3 asked about. That distinction is why this verdict reads the chain
   * rather than the peer class: on App Service the peer is link-local, exactly like a laptop's, and a
   * class-based rule here would have filed the real finding as a note.
   */
  const throughAFrontEnd = appended > 0;
  const q = String.fromCharCode(39);
  line(throughAFrontEnd ? 'FAIL' : 'note', 'a caller' + q + 's own header is believed',
    believed + ' of ' + answered + ' forgeries were charged to the address this script invented, from '
      + (answeredFrom || 'an unknown source') + '.'
      + (throughAFrontEnd
        ? ' ' + appended + ' of them arrived with more than one hop, so a machine in front of the desk (peer '
          + peerClass + ') appended to a header the caller wrote rather than replacing it, and the reader stepped '
          + 'left of the platform entry to find the forgery. That is the bypass: the limit resists a naive loop '
          + 'and nothing more, and it lets a script spend a neighbour' + q + 's address. The fix is in the reading, '
          + 'not in the trust list — a header whose right-most answer is not an address is discarded whole '
          + '(CF_IP_HEADERS, docs/deploy-azure.md section 11X). If a platform header is present-and-stable in the '
          + 'inventory above and is not in the candidate list, add it there.'
        : ' The header arrived with only this script' + q + 's entry in it, so there is no front end between the '
          + 'two: this is the rule behaving as designed against a local process, and the same probe through the '
          + 'platform is the one that decides.'));
  if (entries.size > 1) {
    line('··', 'header growth', `${SPOOF_HEADER} carried ${[...entries].sort((a, b) => a - b).join(' → ')} entries across the probe, `
      + 'which is a proxy appending to what it was handed');
  }
  return { verdict: throughAFrontEnd ? 'fail' : 'note' };
}

async function run(token) {
  console.log(`\n--- ${BASE} — ${SAMPLES} requests ---\n`);

  const samples = [];
  let refused = null;
  for (let i = 0; i < SAMPLES; i += 1) {
    const result = await askOnce(token);
    if (result.error) { refused = result.error; break; }
    samples.push(result.shape);
    if (SHOW_CHAIN) {
      line('··', `#${String(i + 1).padStart(2, '0')}`,
        `peer ${samples[i].peerClass}${samples[i].peerTrusted ? ' (believed)' : ' (not believed)'}`
        + ` · ${samples[i].hopCount} hop(s) [${samples[i].hopClasses.join(', ') || '—'}]`
        + ` → ${samples[i].chosenClass} ${samples[i].chosenDigest}`
        + ` from ${samples[i].chosenFrom || 'unknown'}`);
    }
    if (i < SAMPLES - 1) await sleep(PAUSE_MS);
  }

  if (refused) {
    line('FAIL', 'the door answered', refused);
    // Nothing was measured, so this must not read as "the desk rotates". One cause, named.
    return { outcome: 'blocked' };
  }
  if (samples.length === 0) {
    line('FAIL', 'no samples', 'the first request did not answer');
    return { outcome: 'blocked' };
  }

  const digests = new Map();
  for (const sample of samples) {
    const key = sample.chosenDigest || '(none)';
    digests.set(key, (digests.get(key) || 0) + 1);
  }
  const classes = new Map();
  for (const sample of samples) classes.set(sample.chosenClass, (classes.get(sample.chosenClass) || 0) + 1);

  line('··', 'strategy in force', samples[0].strategy);
  line('··', 'trust list', `${samples[0].trustedEntries} entr${samples[0].trustedEntries === 1 ? 'y' : 'ies'} in CF_TRUSTED_PROXIES`
    + ` · peer ${samples[0].peerClass}${samples[0].peerTrusted ? ', believed' : ', not believed'}`);
  /*
   * The candidate order and the header that actually answered, printed side by side because the gap
   * between them is the finding. A trust list with zero entries used to be the headline number here; on
   * App Service the peer is link-local and believed by class, so that list changes nothing and the
   * order below is the lever that does.
   */
  const sources = new Set(samples.map((s) => s.chosenFrom || 'unknown'));
  line('··', 'candidates read', (samples[0].candidates.length ? samples[0].candidates.join(' → ') : 'not reported')
    + ` · answered from ${[...sources].join(', ')}`);
  line('··', 'hops seen', samples.map((s) => s.hopCount).join(' '));
  line('··', 'chosen class', [...classes].map(([c, n]) => `${c} ×${n}`).join(', '));

  // One request cannot show rotation, which is the entire finding. Say so instead of passing.
  const rotated = digests.size > 1;
  const inconclusive = samples.length < 2;
  line(rotated ? 'FAIL' : (inconclusive ? 'note' : 'PASS'), 'distinct callers reported',
    `${digests.size} over ${samples.length} request${samples.length === 1 ? '' : 's'} → `
    + (rotated
      ? `${digests.size} throttle buckets would open for ${samples.length} guesses from this machine. That is finding F11.`
      : (inconclusive
        ? 'one request is not evidence about rotation; raise --samples'
        : 'one bucket for every request, which is the pass condition')));

  const headerNames = [...new Set(samples.flatMap((s) => Object.keys(s.headers)))];
  if (headerNames.length) {
    console.log('');
    for (const name of headerNames) {
      const report = headerReport(samples, name);
      if (!report) continue;
      line(report.stable ? 'PASS' : 'FAIL', name,
        `on ${report.present}/${samples.length} · ${report.entries} entr${report.entries === 1 ? 'y' : 'ies'} · class ${report.classes}`
        + ` · ${report.digests} distinct address${report.digests === 1 ? '' : 'es'}`);
      /*
       * Every hop, left first, when the header carries more than one. `entries` alone cannot tell a
       * platform that appended its own value from a caller that wrote two, and that difference is the
       * whole spoofing question — so the chain is shown rather than counted.
       */
      if (report.hopList.length > 1) {
        line('··', ' ', `hops left→right: ${report.hopList.map((hop) => `${hop.class} ${hop.fingerprint}`).join(' · ')}`);
      }
    }
    console.log('');
    console.log('  A header that is stable across every sample is the one this platform really writes for the');
    console.log('  caller. The order above is CF_IP_HEADERS; the header the desk charged is named on the');
    console.log('  candidates line. A stable header that is NOT in that list is the fix: add its name to');
    console.log('  CF_IP_HEADERS (a restart, not a deploy). A list whose every candidate rotates, or holds no');
    console.log('  address, is why the peer is charged instead.');
    console.log('  Two cautions this table has to be read with. A port-bearing value (20.0.0.1:49162) is class');
    console.log('  invalid, so it will never match a CF_TRUSTED_PROXIES entry and the trust list is inert when');
    console.log('  the peer is already believed by class — link-local, which is what App Service sends. And');
    console.log('  CF_IP_STRATEGY=first is a canary, never an answer: the left-most hop is the one a caller writes.');
  } else {
    console.log('');
    console.log('  No address-carrying header reached the desk at all. Whatever the peer address is, it is the');
    console.log('  only thing this deployment offers, so it is what the counters must be keyed on.');
  }

  const caller = samples.every((s) => s.isCaller);
  // A loopback or private answer is correct behaviour on a laptop and the defect on a front end, so it
  // is only a hard failure when somebody asked for a verdict (`--check`) — and it always gets said.
  line(caller ? 'PASS' : 'note', 'charged address is a caller',
    caller ? 'public, so the per-address counters are charging people'
      : `not public (${[...classes.keys()].join(', ')}). Against a platform front end this is the defect: `
        + 'the counter is tracking a machine, and its address would change under load. From a laptop it is '
        + 'simply the local address, and the run proves the code rather than the deployment.');

  /*
   * The check above can be satisfied by the wrong thing. A desk behind a gateway whose own address is
   * public reports `chosen_class: public` while charging a machine that is not the caller — steady,
   * shared, and nothing like a person. `chosen_from: peer` is the tell.
   *
   * Falling back to the peer is not always a defect, and the two cases must not be conflated, because a
   * tool that cries here is a tool that gets ignored. Every hop believed (a chain of one loopback address
   * behind the local gateway) means the peer *is* the caller, and there is no header to read — correct,
   * and silent. A peer nobody listed means the header was refused to keep a stranger from naming its own
   * bucket — the anti-spoof gate working, reported as a note. Only a *believed* peer whose chain held
   * nothing usable is the reading failing: the hop was `invalid`, an address:port, or a chain that stopped
   * short of an answer.
   */
  const peerAnswered = sources.has('peer');
  const unusableHop = samples.some((s) => s.hopClasses.some((c) => c === 'invalid'));
  const fromPeerWithHops = peerAnswered && samples[0].peerTrusted && unusableHop;
  const headersOffered = [...new Set(samples.flatMap((s) => s.candidates))];
  line(fromPeerWithHops ? 'FAIL' : (peerAnswered && !samples[0].peerTrusted ? 'note' : 'PASS'),
    'an address was found in a header',
    fromPeerWithHops
      ? `the peer was charged on ${samples.filter((s) => s.chosenFrom === 'peer').length} of ${samples.length} requests `
        + 'while its chain held no acceptable address. Nothing in CF_IP_HEADERS '
        + `(read: ${headersOffered.join(', ') || 'unknown'}) answered — most often because the value is an `
        + 'address:port, which is not an address. The lever is CF_IP_HEADERS, naming the header this platform '
        + 'writes the caller into, not CF_TRUSTED_PROXIES: the peer here is '
        + `${samples[0].peerClass}, which is believed by class already, so the list is never consulted.`
      : (peerAnswered && !samples[0].peerTrusted
        ? `the peer was charged and it is ${samples[0].peerClass}, which nobody listed, so no header was read at `
          + 'all. That refusal is the anti-spoof gate doing its job — but if this desk sits behind a front end, '
          + 'every caller now shares one bucket, and the fix is to name those addresses in CF_TRUSTED_PROXIES.'
        : `every request was answered from ${[...sources].join(', ')}`));

  /*
   * One bucket for one caller is only half of "the right address". The other half is whether the caller
   * can move it, which no number of clean requests can show — so the same door is asked again, this time
   * with a header written by this script.
   */
  let spoof = { verdict: 'skipped' };
  if (SPOOF > 0) {
    spoof = await spoofProbe(token, rotated || inconclusive ? null : [...digests.keys()][0]);
  }

  if (rotated || fromPeerWithHops || (!caller && AS_CHECK) || spoof.verdict === 'fail') {
    return { outcome: 'fail', spoof, rotated, caller, asCheck: AS_CHECK };
  }
  return { outcome: 'pass', spoof, rotated, caller, asCheck: AS_CHECK };
}

/**
 * The secret, without ever letting it reach stdout or an argument list.
 *
 * A `KEY=value` file is scanned for the named key; a file with no `=` is taken to hold nothing but
 * the secret, which is the shape `tools/deploy/gen-secrets.mjs` writes. Only the length is reported.
 */
function resolveToken() {
  const fromEnv = String(process.env[TOKEN_ENV] || '').trim();
  if (fromEnv) return { token: fromEnv, source: `environment $${TOKEN_ENV}` };
  if (!TOKEN_FILE) return { token: '', source: null };
  let text = '';
  try {
    text = fs.readFileSync(TOKEN_FILE, 'utf8');
  } catch (err) {
    return { token: '', source: null, error: `${TOKEN_FILE} could not be read (${err.code || err.message})` };
  }
  for (const raw of text.split(/\r?\n/)) {
    const entry = raw.trim();
    if (!entry || entry.startsWith('#')) continue;
    if (!entry.includes('=')) {
      if (TOKEN_KEY === 'CF_INTERNAL_SECRET') return { token: entry, source: TOKEN_FILE };
      continue;
    }
    const [key, ...rest] = entry.split('=');
    if (key.trim() !== TOKEN_KEY) continue;
    const got = rest.join('=').trim().replace(/^["']|["']$/g, '');
    if (got) return { token: got, source: `${TOKEN_FILE} → ${TOKEN_KEY}` };
  }
  return { token: '', source: null, error: `${TOKEN_FILE} has no ${TOKEN_KEY}= line` };
}

async function main() {
  const found = resolveToken();
  const token = found.token;
  console.log(`\nAccoFinder IP chain check — ${BASE}`);
  if (!token) {
    console.log(`\n  FAIL  no token  ${TOKEN_ENV} is not set${TOKEN_FILE ? `, and ${found.error}` : ''}, so the internal door would refuse every call.`);
    console.log('        Nothing was sent. Either export the secret, or pass --token-file <path> [--token-key NAME].');
    console.log('        A wrong token and a missing one answer identically (403), so this gate saves a wasted run.\n');
    process.exit(2);
  }
  console.log(`  token   read from ${found.source} (${token.length} characters, value not printed)`);
  console.log('  secret  an address is personal data: this script prints classes and digests, never an address');

  const result = await run(token);
  const spoof = result.spoof || { verdict: 'skipped' };
  /*
   * Three answers, not two. A door that never spoke is a different finding from a door that
   * contradicted itself, and reporting the first as the second is how a misconfigured URL gets
   * filed as a code bug. A failure names which half failed, because the two halves have different
   * fixes: one is the trust list, the other is which header the platform writes.
   */
  const failSentence = result.rotated
    ? 'FAILED — this desk does not agree with itself about who is calling, so its per-address limits are not limits.'
    : (spoof.verdict === 'fail'
      ? 'FAILED — this desk charges a caller for an address the caller wrote itself, so any script can choose '
        + 'its bucket or spend a neighbour\'s. The fix is in the header inventory above, not in CF_TRUSTED_PROXIES.'
      : 'FAILED — the desk answered from its own socket while a chain was in front of it, so the address being '
        + 'charged is a machine, not a caller. The header inventory and the candidates line above say which of '
        + 'CF_IP_HEADERS and CF_TRUSTED_PROXIES is the lever.');
  const closing = {
    pass: 'PASSED — one caller, one bucket'
      + (spoof.verdict === 'pass' ? ', and a forged forwarding header changed nothing' : '')
      + (spoof.verdict === 'skipped' ? ' (spoof probe skipped)' : '') + '.',
    fail: failSentence,
    blocked: 'NOT MEASURED — nothing was observed, so nothing above is evidence either way.'
      + ' Fix the cause named, then re-run.',
  }[result.outcome];

  console.log(`\n${closing}\n`);
  process.exit(result.outcome === 'pass' ? 0 : (result.outcome === 'fail' ? 1 : 2));
}

main().catch((err) => { console.error(err); process.exit(2); });
