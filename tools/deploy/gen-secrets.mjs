#!/usr/bin/env node
'use strict';

/**
 * Creates the one place this deployment keeps its secrets: a folder on the operator's Desktop.
 *
 * Why a file outside the repository rather than the usual `.env`:
 *
 * - The values must not exist in the working tree, because `git add -A` on a laptop is a real way to
 *   publish a database password, and this repository's history is public on GitHub.
 * - The values must not appear in a chat transcript either — an operator reads them, pastes them where
 *   they belong, and never sends them anywhere.
 * - The values must survive a redeploy, because two of them (the Postgres role passwords and
 *   CF_IDENTITY_KEY) are the only copy: lose `acco_owner` and the schema is unreachable, lose
 *   CF_IDENTITY_KEY and every encrypted national ID in `account` decrypts to nothing.
 *
 * What it writes (0600-equivalent is not a Windows concept; the folder is on a personal Desktop):
 *
 *   Desktop/accofinder-azure/secrets.txt              generated values + empty slots for the keys only
 *                                                     a third party can issue (Brevo, Paystack, Mapbox)
 *   Desktop/accofinder-azure/publish-<app>.xml        filled in later by azure-publish-profiles.mjs
 *
 * Format of secrets.txt is `KEY=value`, one per line, `#` for comments — so another script can read
 * it without a parser, and a person can edit it in Notepad. Running this again when the file already
 * exists refuses to touch it: regenerating a password that Azure already holds would break every
 * service at once, and overwriting a slot the operator has filled would lose it silently.
 *
 * Nothing this script prints contains a value. It names the keys it generated and the path.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = path.join(process.env.USERPROFILE || process.env.HOME || '.', 'Desktop', 'accofinder-azure');
const FILE = path.join(DIR, 'secrets.txt');

/**
 * Base62 only — letters and digits, deliberately no symbols.
 *
 * Azure Database for PostgreSQL asks for three of four character classes; upper + lower + digit
 * satisfies it, so a password can be used in a connection string, an App Setting, a shell argument
 * and a Node environment variable without a single escaping rule. Every symbol I considered
 * (`@ $ & # % +`) breaks one of those four places in a way that looks like a code bug.
 */
function password(bytes = 24) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digit = '23456789';
  const all = upper + lower + digit;
  // One guaranteed character from each of the three classes, the rest random, then shuffled — so a
  // short password can never come out of the generator missing a class the server would reject.
  const pick = (alphabet) => alphabet[crypto.randomBytes(1)[0] % alphabet.length];
  const body = [pick(upper), pick(lower), pick(digit)];
  for (let i = 3; i < Math.max(bytes, 16); i++) body.push(pick(all));
  for (let i = body.length - 1; i > 0; i--) {
    const j = crypto.randomBytes(1)[0] % (i + 1);
    [body[i], body[j]] = [body[j], body[i]];
  }
  return body.join('');
}

const lines = [
  '# AccoFinder — Azure deployment secrets',
  '#',
  '# Generated ' + new Date().toISOString() + ' by tools/deploy/gen-secrets.mjs.',
  '# This file is outside the repository on purpose. Keep it, and do not paste any line from it into',
  '# a chat, an issue, or a commit. If it is lost, the three role passwords below cannot be recovered',
  '# from Azure without an admin reset, and the encrypted identity column cannot be read again.',
  '',
  '# ------------------------------------------------------------------ generated: Azure owns these',
  '# The Flexible Server administrator. Used only to sign in as the server owner; applications never use it.',
  'AZURE_PG_ADMIN=' + 'acco_admin',
  'AZURE_PG_ADMIN_PASSWORD=' + password(),
  '',
  '# The role that may create objects (Stage 3.4 applies the schema with it). services/account logs in as this.',
  'CF_DB_OWNER_USER=' + 'acco_owner',
  'CF_DB_OWNER_PASSWORD=' + password(),
  '',
  '# The role the eight other services log in with: data only, no DDL.',
  'CF_DB_SERVICE_USER=' + 'acco_service',
  'CF_DB_SERVICE_PASSWORD=' + password(),
  '',
  '# Shared token for server-to-server calls (session validation, /internal routes).',
  '# One value across the whole platform: every service presents it and every service checks it,',
  '# so two different values means a service that cannot verify anybody.',
  'CF_INTERNAL_SECRET=' + password(32),
  '',
  '# The AES-256-GCM key for encrypted national ID numbers (services/account/src/Core/Crypto.php).',
  '# It must be exactly 64 hex characters — the code reads it with hex2bin() and refuses anything',
  '# else, which is why this line is generated here rather than typed.',
  'CF_IDENTITY_KEY=' + crypto.randomBytes(32).toString('hex'),
  '',
  '# ------------------------------------------------------- fill these in: only you can issue them',
  '# Leave a line empty and the feature stays off, which each service handles by failing that one',
  '# function rather than the whole app. Write the value after the = with no quotes and no spaces.',
  '',
  '# Brevo (transactional email). The sender address must be a domain you verified at Brevo first,',
  '# or every message 401s at send time.',
  'CF_BREVO_API_KEY=',
  'CF_BREVO_FROM_EMAIL=',
  'CF_BREVO_FROM_NAME=AccoFinder',
  '',
  '# Paystack. sk_test while you are proving the flow, sk_live when you take real money.',
  '# The webhook secret is NOT generated by you or by me — it is the value Paystack shows when the',
  '# live endpoint is created, and the payments service verifies every webhook against it.',
  'CF_PAYSTACK_SECRET_KEY=',
  'CF_PAYSTACK_PUBLIC_KEY=',
  'CF_PAYSTACK_WEBHOOK_SECRET=',
  '',
  '# Mapbox, for the map service. Optional: without it geocoding falls back to OpenStreetMap.',
  'CF_MAPBOX_ACCESS_TOKEN=',
  '',
  '# Twilio. Leave blank at launch — SMS is switched off with CF_MFA_SMS_ENABLED=false.',
  'CF_TWILIO_ACCOUNT_SID=',
  'CF_TWILIO_AUTH_TOKEN=',
  'CF_TWILIO_FROM=',
  '',
];

const probe = fs.existsSync(FILE);
if (probe) {
  const existing = fs.readFileSync(FILE, 'utf8');
  const filled = existing.split('\n').filter((l) => /^[A-Z0-9_]+=\S/.test(l)).length;
  console.log('refused: ' + FILE + ' already exists with ' + filled + ' populated keys.');
  console.log('Nothing was regenerated. If you truly mean to start over, delete the file first and');
  console.log('understand that the old values are what Azure still holds until you change them there too.');
  process.exit(2);
}

fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(FILE, lines.join('\n'), { mode: 0o600 });

const generated = lines.filter((l) => /^[A-Z0-9_]+=\S/.test(l)).map((l) => l.split('=')[0]);
console.log('wrote ' + FILE);
console.log('keys with values: ' + generated.join(', '));
console.log('keys left for you: ' + lines.filter((l) => /^[A-Z0-9_]+=$/.test(l)).map((l) => l.split('=')[0]).join(', '));
console.log('Open it now: powershell -NoProfile Start-Process notepad -ArgumentList "' + FILE + '"');
