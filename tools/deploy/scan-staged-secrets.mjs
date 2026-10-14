#!/usr/bin/env node
// A pre-push gate for the one mistake a deployment runbook cannot undo: a live secret in a commit.
//
// Why a script instead of reading the diff: this repository carries real credentials in three places
// that all look like each other — Desktop/accofinder-azure/secrets.txt (the values Azure is running
// with), the per-service `.env` files (local dev, ignored by git), and the code's own dev fallbacks.
// `git diff --cached` shows the third happily and the first two never, so a human reviewing a commit
// cannot tell "this is a placeholder someone typed" from "this is the production database password".
// This script can, because it holds the actual secret values in memory and only ever prints names.
//
// It prints no value, not even a prefix: a partial password in a log is still a password to somebody
// with a GPU, and this output is the kind of thing that ends up pasted into a chat.
//
//   node tools/deploy/scan-staged-secrets.mjs              # the staged diff
//   node tools/deploy/scan-staged-secrets.mjs --ref HEAD    # what is already committed
//   node tools/deploy/scan-staged-secrets.mjs --allow-list  # same, then drops hits that exist in HEAD
//
// Exit 1 means stop and look; exit 0 means no *newly introduced* secret value is in the content.
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const REF_MODE = argv.includes('--ref');
const ALLOW_LIST = argv.includes('--allow-list');
const REPO = process.cwd();

// A value only earns a place in this list if knowing it lets someone in. Host names, database names,
// service names, cookie names and role lists are configuration that is *meant* to be readable in the
// source, and counting them as leaks is how a gate cries wolf 364 times and then gets ignored — which
// is what the first draft of this file did, until the rule below replaced "any value in the .env" with
// "any value whose key says it is a credential".
//
// PASS is on the list as its own word, not as part of PASSWORD, because this repository's account
// service reads its database password as CF_DB_PASS. A gate that matches PASSWORD and misses PASS has
// a hole exactly the width of one naming habit, and the value behind that key is live.
const SECRET_KEY = /(PASS|PWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|SIGNING|SAS|POLICY|CREDENTIAL|WEBHOOK|_KEY$)/;
const MIN_LENGTH = 12;

const candidates = []; // {value, label}
const push = (value, label) => {
  const v = String(value ?? '').trim().replace(/^["']|["']$/g, '');
  if (v.length >= MIN_LENGTH) candidates.push({ value: v, label });
};

// 1. The Desktop handover file: the values Azure actually runs with.
const secretsFile = path.join(process.env.USERPROFILE || process.env.HOME || '', 'Desktop', 'accofinder-azure', 'secrets.txt');
if (fs.existsSync(secretsFile)) {
  for (const line of fs.readFileSync(secretsFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (m && SECRET_KEY.test(m[1].toUpperCase())) push(m[2], `secrets.txt:${m[1]}`);
  }
  console.log(`secret values known: ${candidates.length} (from secrets.txt and the local .env files)`);
} else {
  console.log(`note: no ${secretsFile} — the Azure-side values cannot be checked here`);
}

// 2. Every ignored .env in the tree: local dev secrets, and the tokens services use to address
//    each other. Depth-limited so a node_modules tree cannot eat the afternoon.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.expo', '.pytest_cache', 'storage', 'tmp']);
let envCount = 0;
const walk = (dir, depth) => {
  if (depth > 4) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(p, depth + 1); continue; }
    if (entry.name !== '.env') continue;
    envCount++;
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (m && SECRET_KEY.test(m[1].toUpperCase())) push(m[2], `${path.relative(REPO, p).replace(/\\/g, '/')}:${m[1]}`);
    }
  }
};
walk(REPO, 0);
console.log(`sources: ${envCount} .env file(s) scanned, ${candidates.length} credential-shaped value(s) to look for`);

const read = (spec) => {
  try {
    return execSync(spec, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { return null; } // deleted, a submodule, binary, or absent from HEAD
};

const files = (REF_MODE ? read('git ls-tree -r --name-only HEAD') : read('git diff --cached --name-only'))
  .trim().split(/\r?\n/).filter(Boolean);

// --allow-list is the difference between "this commit leaks a secret" and "this repository has always
// contained a dev fallback". Only a value that is *new* to the history is treated as a finding.
// git grep is called through execFileSync, not a shell string: a generated password is free to contain
// `$()` or a backtick, and if it did, a shell-quoted search would run it as a command instead of
// looking for it. The arg array cannot be reinterpreted by anyone.
const preexisting = new Set();
const allowed = [];
if (ALLOW_LIST) {
  for (const c of candidates) {
    if (preexisting.has(c.value)) continue;
    let where = '';
    try {
      where = execFileSync('git', ['grep', '-l', '-F', '--', c.value, 'HEAD'],
        { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { /* exit 1 means "not found in HEAD", which is the case that matters */ }
    if (where && where.trim()) {
      preexisting.add(c.value);
      allowed.push(c.label);
    }
  }
}

let hits = 0;
const reported = new Set();
for (const file of files) {
  const text = read(REF_MODE ? `git show HEAD:"${file}"` : `git show :${file}`);
  if (text === null) continue;
  for (const c of candidates) {
    if (!text.includes(c.value)) continue;
    if (ALLOW_LIST && preexisting.has(c.value)) continue;
    hits++;
    const key = `${c.label} -> ${file}`;
    if (reported.has(key)) continue;
    reported.add(key);
    console.log(`LEAK  ${c.label} appears in ${file}`);
  }
}

if (ALLOW_LIST && preexisting.size) {
  // The keys are printed because "2 values were allowed" is not something a reviewer can act on: if a
  // production password were already in HEAD, that is an incident, not a pass. Only key names appear.
  console.log(`known-and-allowed (already present in HEAD, not introduced here): ${preexisting.size} value(s)`);
  console.log(`  which: ${allowed.join(', ')}`);
}
if (hits) {
  console.log(`\n${hits} finding(s). Unstage the file or rotate the value — either way, do not push.`);
  process.exit(1);
}
console.log(`\nclean: ${files.length} file(s) scanned, no credential-shaped value from secrets.txt or any local .env appears in them.`);
