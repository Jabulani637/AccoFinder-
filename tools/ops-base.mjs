#!/usr/bin/env node
/**
 * tools/ops-base.mjs — the operator's half of the AccoFinder platform account (Stage 1).
 *
 * Why this is a terminal command and not a button on ops.accofinder.com. The platform account is the one row
 * that cannot be deleted, suspended or demoted, and the two writes this tool makes are the two that could put a
 * person in front of it from outside: minting it in the first place, moving its mailbox (brief §3's "controlled
 * email update"), and printing a fresh set of recovery codes. `email` is where its second factor goes, so
 * rewriting the address re-points the recovery path of the account that cannot be removed. A shared desk should
 * not be able to do that on a click, and a desk that a browser reaches cannot insist on the second secret.
 * The account service enforces all of it anyway — this tool is the ergonomic path, not the security boundary.
 *
 * Commands
 *   status                       GET  /api/internal/system-account            needs CF_INTERNAL_SECRET
 *   bootstrap                   POST /api/internal/system-account            needs CF_INTERNAL_SECRET + CF_OPS_BOOTSTRAP_TOKEN
 *   set-email                   POST /api/internal/admin/:id  {set_email}   needs both secrets
 *   rotate-kit                  POST /api/internal/system-account/recovery-kit  needs both secrets
 *
 * `status` needs one secret on purpose: CF_OPS_BOOTSTRAP_TOKEN is meant to be *removed* from the environment
 * once the bootstrap has run, and a console that could no longer read the kit would discover an exhausted sheet
 * at the worst possible moment (docs/ops-stage-1-base-account.md §5.2).
 *
 * Configuration — read from the environment, never from a file, and never printed back:
 *
 *   CF_ACCOUNT_INTERNAL      base URL of the account service          (default http://127.0.0.1:8000)
 *   CF_INTERNAL_SECRET       the desk secret every service call carries
 *   CF_OPS_BOOTSTRAP_TOKEN   ≥32 chars; the second secret for anything that mints a credential
 *   CF_OPS_BASE_EMAIL        the mailbox the account is registered to: one you control personally, not an institutional address
 *   CF_OPS_BASE_PASSWORD     the initial password, 12–72 chars (bootstrap only)
 *   CF_OPS_BASE_FULL_NAME    display label (default: AccoFinder — printed before anything is sent)
 *   CF_OPS_BASE_PHONE        optional, international format
 *
 * The mailbox has no default here and none anywhere else in this repository: brief §4 forbids inventing it, so a
 * missing CF_OPS_BASE_EMAIL is an error that names the variable rather than a placeholder that quietly becomes
 * a permanent account. The password is not an argument either — argv is visible in a process list and pasted
 * into shell history. In PowerShell it can be set for one run through a prompt that masks the keystrokes. Note
 * that a bare `Read-Host` ECHOES what is typed, so the SecureString form below is the only one that never
 * reaches the screen, the console buffer or a transcript:
 *
 *   $sec = Read-Host 'platform password' -AsSecureString
 *   $env:CF_OPS_BASE_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
 *       [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
 *   node tools/ops-base.mjs bootstrap --yes
 *   Remove-Item Env:CF_OPS_BASE_PASSWORD; $sec = $null   # clear both before closing the window
 *
 * It is deliberately not an App Setting: no service reads a base-account password from the environment
 * (measured across the service sources), the account desk hashes it at `AuthService::createSystemAccount`, and a
 * permanent plaintext copy in Azure would outlive every rotation and reach anyone holding the desk's publish
 * profile. The only bootstrap secret that belongs in Azure is CF_OPS_BOOTSTRAP_TOKEN, and §9 removes it after.
 *
 * Every write command refuses to run without --yes, because "created once, by design" is the whole point: the
 * row this tool makes cannot be removed afterwards, and it will not be removed by a second thought.
 *
 * Exit codes, kept distinct because a failed read and a refused write send an operator in opposite directions:
 *   0  the service accepted it
 *   1  the service answered and refused — its own code and sentence are printed
 *   2  the tool could not run (missing configuration, unreachable host, unreadable reply)
 */

import { createHash } from 'node:crypto';

const argv = process.argv.slice(2);
const command = argv.find((a) => !a.startsWith('--'));
const YES = argv.includes('--yes');
const TIMEOUT_MS = 15_000;
const BASE = (process.env.CF_ACCOUNT_INTERNAL || 'http://127.0.0.1:8000').replace(/\/+$/, '');

/* ------------------------------------------------------------------ secrets, described */

/**
 * Name + length + a short fingerprint, never the value. A fingerprint is enough to answer "is this the secret I
 * think it is" across two terminals, which is the question that actually gets asked during a deployment, and it
 * is the reason nothing has to be printed in the clear to be identified.
 */
function describe(name) {
  const value = process.env[name] || '';
  if (value === '') return `${name}: not set`;
  return `${name}: set (${value.length} chars, sha256 ${createHash('sha256').update(value).digest('hex').slice(0, 8)})`;
}

function banner() {
  console.log(`target   ${BASE}`);
  console.log(`secrets  ${describe('CF_INTERNAL_SECRET')}`);
  console.log(`         ${describe('CF_OPS_BOOTSTRAP_TOKEN')}`);
  console.log(`         ${describe('CF_OPS_BASE_PASSWORD')}`);
}

/** Why each variable exists, so a refusal says which one the operator is short of and what it is for. */
const PURPOSE = {
  CF_ACCOUNT_INTERNAL: 'the base URL of the account service',
  CF_INTERNAL_SECRET: 'the desk secret every internal call carries',
  CF_OPS_BOOTSTRAP_TOKEN: 'the second secret, for anything that mints a credential for the platform account',
  CF_OPS_BASE_EMAIL: 'the mailbox the account is registered to: one you control personally, not an institutional address',
  CF_OPS_BASE_PASSWORD: 'the initial password, 12–72 characters',
  CF_OPS_BASE_FULL_NAME: 'the display label',
  CF_OPS_BASE_PHONE: 'an optional number for the SMS backup channel',
};

/**
 * Stop before a byte leaves the machine, and say which configuration is missing.
 *
 * There is deliberately no default for the mailbox. Brief §4 forbids inventing the permanent administrator's
 * address, and a guessed one here would mint the one row nobody can delete at a mailbox nobody owns — a mistake
 * that cannot be repaired by undo, only by a DBA with a maintenance window.
 */
function need(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (!missing.length) return;
  console.error(`Cannot run: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set.`);
  for (const n of missing) console.error(`         ${n} is ${PURPOSE[n] || 'required by this command'}.`);
  console.error('Values are never read from a file and never printed, and no target is guessed: this tool either'
    + ' knows what the company supplied or it does nothing.');
  process.exit(2);
}

/* ---------------------------------------------------------------------------- the calls */

async function call(method, path, { body, token, bootstrap } = {}) {
  need(['CF_INTERNAL_SECRET']);
  const headers = { 'X-Internal-Token': process.env.CF_INTERNAL_SECRET, Accept: 'application/json' };
  // Sent as a header, never in the URL: a query string lands in access logs on every hop between here and there.
  if (bootstrap) {
    need(['CF_OPS_BOOTSTRAP_TOKEN']);
    headers['X-Ops-Bootstrap-Token'] = process.env.CF_OPS_BOOTSTRAP_TOKEN;
  }
  if (body) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // fetch() wraps the socket error in `cause`, and "fetch failed" on its own names nothing — which is the kind
    // of message that sends an operator off to check the wrong service. The code (ECONNREFUSED, ECONNRESET,
    // ENOTFOUND) or TimeoutError is what distinguishes "wrong CF_ACCOUNT_INTERNAL" from "it is not listening".
    const cause = err.cause || err;
    const detail = [cause.code, cause.message].filter(Boolean).join(': ') || err.message;
    // Deliberately not exit 1: "the service said no" and "the service was not reachable" are different work.
    console.error(`Cannot run: the request to ${BASE}${path} never reached the service (${err.name}: ${detail}).`
      + ' Nothing is known about the account from this. Values are not printed.');
    process.exit(2);
  }

  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (data === null && text) {
    console.error(`Cannot run: ${res.status} from ${path}, and the body is not JSON. First 200 characters:`);
    console.error(text.slice(0, 200));
    process.exit(2);
  }
  return { status: res.status, data };
}

/** Prints the peer's refusal in the peer's words. Invented explanations are how an operator chases the wrong thing. */
function reportError(status, err) {
  console.log(`refused  HTTP ${status} · ${err.code || 'no_code'}`);
  console.log(`         ${err.message || '(the service sent no message)'}`);
  for (const [field, message] of Object.entries(err.fields || {})) console.log(`         ${field}: ${message}`);
  process.exit(1);
}

/* ------------------------------------------------------------------------------ output */

function printUser(user) {
  console.log(`account  #${user.user_id ?? user.id} · ${user.email}`);
  console.log(`         name "${user.full_name}" · role word ${user.role}`);
  console.log(`         is_system=${user.is_system} verified=${user.is_verified}`
    + ` suspended=${user.is_suspended} status=${user.status ?? '—'}`);
}

/**
 * The sheet as it should be handed over: one code per line, in a 4×4 grid, with the kit id so the printed page
 * can be matched to the row the console shows afterwards. The service already formats each code as
 * four groups of four (AuthService::formatRecoveryCode) because the page is copied by hand.
 */
function printKit(kit) {
  console.log(`kit      ${kit.kit_id} · ${kit.count} code(s) · expires ${kit.expires_at || 'never'}`);
  const rows = [];
  for (let i = 0; i < kit.codes.length; i += 4) rows.push(kit.codes.slice(i, i + 4));
  for (const row of rows) console.log('         ' + row.map((c) => String(c).padEnd(19)).join(''));
  console.log(`         ${kit.warning}`);
}

function printState(data) {
  if (!data.exists) {
    console.log('state    no platform account in this estate.');
    console.log(`         next: node tools/ops-base.mjs bootstrap --yes   (${data.next_step?.via || 'POST /api/internal/system-account'})`);
    return;
  }
  printUser(data.user);
  const rec = data.recovery || {};
  // Newest first, and stated per sheet: after a rotation the estate holds 20 rows of which 10 work, and a line
  // reading "10 of 20" would make a healthy account look half-empty. What an operator needs is the count on the
  // sheet they would actually reach for, plus the fact that the older page is waste.
  const kits = [...(rec.kits || [])]
    .sort((a, b) => String(b.issued_at || '').localeCompare(String(a.issued_at || '')));
  const current = kits[0] || null;
  const liveSheets = kits.filter((k) => (k.valid || 0) > 0);
  console.log(`recovery ${rec.valid ?? '?'} code(s) live in total · ${rec.spent_last_24h ?? 0} spent in the last 24 h`
    + `${rec.exhausted ? ' · EXHAUSTED — rotate from a terminal' : ''}`);
  if (!kits.length) {
    console.log('         no printed sheet is on file — run `rotate-kit` to issue one from a terminal.');
  }
  if (current) {
    console.log(`         current sheet ${current.kit_id}: ${(current.valid ?? 0)}/${current.total ?? '?'} live,`
      + ` ${current.used ?? 0} spent, expires ${current.expires_at || 'never'} (issued ${current.issued_at || '?'})`);
  }
  if (liveSheets.length > 1) {
    console.log(`         ${liveSheets.length} sheets are live at once — handover mode, not a rotation.`);
  }
  for (const k of kits.slice(1)) {
    console.log(`         retired ${k.kit_id}: ${k.valid ?? 0} live, ${k.used ?? 0} spent, ${k.voided ?? 0} voided`
      + ` (issued ${k.issued_at || '?'}) — its printed page is waste paper now`);
  }
}

/* ------------------------------------------------------------------------------ commands */

async function status() {
  // One secret, and only the one: the door exists so a console can still answer after the setup token has been
  // taken out of the environment.
  need(['CF_INTERNAL_SECRET']);
  banner();
  const { status: code, data } = await call('GET', '/api/internal/system-account');
  if (code >= 400) reportError(code, data?.error || {});
  printState(data);
}

async function bootstrap() {
  need(['CF_INTERNAL_SECRET', 'CF_OPS_BOOTSTRAP_TOKEN', 'CF_OPS_BASE_EMAIL', 'CF_OPS_BASE_PASSWORD']);
  const email = process.env.CF_OPS_BASE_EMAIL.trim().toLowerCase();
  const password = process.env.CF_OPS_BASE_PASSWORD;
  const fullName = (process.env.CF_OPS_BASE_FULL_NAME || 'AccoFinder').trim();
  const phone = (process.env.CF_OPS_BASE_PHONE || '').trim();

  // Same three rules as User::validateSystemAccount (services/account/src/Models/User.php:350-375), checked here
  // so an operator learns them from a terminal rather than from a 422 after the second secret has been typed.
  const problems = [];
  if (!/^[^\s@]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) problems.push(`${email} is not a valid address.`);
  if (email.endsWith('@accofinder.test') || email.startsWith('noreply@')) {
    problems.push(`${email} looks like a test fixture address, and the service refuses it for this row: the`
      + ' account cannot be deleted to undo the mistake.');
  }
  if (password.length < 12) problems.push('CF_OPS_BASE_PASSWORD is shorter than 12 characters.');
  if (password.length > 72) problems.push('CF_OPS_BASE_PASSWORD is longer than 72 characters (anything past byte 72'
    + ' is silently dropped on a build without Argon2id).');
  if (problems.length) {
    console.error('Cannot run:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(2);
  }
  if (!YES) {
    console.error('Refusing without --yes: this creates the account that cannot be deleted, suspended or demoted,'
      + ' and it prints the only copy of its recovery codes. Re-run with --yes to go ahead.');
    console.error(`Would create: ${email} as "${fullName}"${phone ? ` with phone ${phone}` : ''} on ${BASE}.`);
    process.exit(2);
  }

  banner();
  console.log(`creating ${email} as "${fullName}" on ${BASE}`);
  const { status: code, data } = await call('POST', '/api/internal/system-account', {
    body: { email, password, full_name: fullName, phone },
    bootstrap: true,
  });
  if (code >= 400) {
    if ((data?.error?.code || '') === 'already_bootstrapped') {
      console.log('already    this estate has its platform account, so nothing was created and no second one is'
        + ' possible (the users_one_system index). Proof of the existing row:');
      const read = await call('GET', '/api/internal/system-account');
      if (read.status < 400) printState(read.data);
      process.exit(1);
    }
    reportError(code, data?.error || {});
  }

  printUser(data.user);
  const mfa = data.mfa || {};
  console.log(`mfa      enabled=${mfa.enabled} · required for this account=${mfa.required}`
    + ` · default channel ${mfa.default_channel} · backup SMS ${mfa.backup_sms_enabled ? 'on' : 'off'}`
    + ` · last answered ${mfa.last_verified_at || 'never'}`);
  console.log('');
  console.log('RECOVERY CODES — shown once. The table holds digests, so there is no second read.');
  printKit(data.recovery_kit);
  console.log('');
  console.log(`next     ${data.next_step.instructions}`);
  if (data.verification?.dev_code) {
    // Present only when the service is configured to reveal codes (CF_DEBUG_REVEAL_CODES-style dev gate); the
    // value comes from the response rather than from anything this tool knows.
    console.log(`         this build also returned the confirmation code: ${data.verification.dev_code}`);
  }
  console.log('         Then remove CF_OPS_BOOTSTRAP_TOKEN from the environment. `status` keeps working without it.');
}

async function setEmail() {
  need(['CF_OPS_BASE_EMAIL']);
  const email = process.env.CF_OPS_BASE_EMAIL.trim().toLowerCase();
  if (!YES) {
    console.error('Refusing without --yes: this re-points the second-factor mailbox of the account that cannot be'
      + ' deleted, resets its verification, and drops every live session. Re-run with --yes.');
    console.error(`Would move the platform account to ${email} on ${BASE}.`);
    process.exit(2);
  }
  need(['CF_INTERNAL_SECRET', 'CF_OPS_BOOTSTRAP_TOKEN']);
  banner();
  const state = await call('GET', '/api/internal/system-account');
  if (state.status >= 400) reportError(state.status, state.data?.error || {});
  if (!state.data.exists) {
    console.error('Cannot run: this estate has no platform account to move. Run `bootstrap` first.');
    process.exit(2);
  }
  const id = state.data.user.user_id ?? state.data.user.id;
  console.log(`moving   #${id} to ${email} on ${BASE}`);
  const { status: code, data } = await call('POST', `/api/internal/admin/${id}`, {
    // No admin_id pretence: this is an operator action, and the service logs the target, not a chosen name.
    body: { action: 'set_email', email, admin_id: id, reason: 'operator action from tools/ops-base.mjs' },
    bootstrap: true,
  });
  if (code >= 400) reportError(code, data?.error || {});
  printUser(data.user);
  console.log('         verification is false again until the new mailbox opens its code, and every session'
    + ' that was live is gone. Both are the point of the write, not a side effect.');
}

async function rotateKit() {
  if (!YES) {
    console.error('Refusing without --yes: rotation voids the outstanding sheet, so a printed page somebody is'
      + ' holding stops working the moment this returns. Re-run with --yes.');
    process.exit(2);
  }
  need(['CF_INTERNAL_SECRET', 'CF_OPS_BOOTSTRAP_TOKEN']);
  banner();
  const { status: code, data } = await call('POST', '/api/internal/system-account/recovery-kit', {
    body: {},
    bootstrap: true,
  });
  if (code >= 400) reportError(code, data?.error || {});
  printKit(data.recovery_kit);
}

const COMMANDS = { status, bootstrap, 'set-email': setEmail, 'rotate-kit': rotateKit };

if (!command || !COMMANDS[command]) {
  console.error(`Usage: node tools/ops-base.mjs <${Object.keys(COMMANDS).join('|')}> [--yes]`);
  console.error('Read the header of this file for what each one needs. No secret is ever printed.');
  process.exit(2);
}

COMMANDS[command]().catch((err) => {
  console.error(`Cannot run: ${err.message}`);
  process.exit(2);
});
