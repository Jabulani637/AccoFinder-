#!/usr/bin/env node
// Rotate the two application roles' passwords on the Azure Postgres server, from this PC.
//
// Why this file exists: the account service's database password reached a log twice on 2026-10-14 —
// once in a chat window, once in the container's platform log, where PHP printed it as a frame
// argument of an uncaught PDOException (docs/deploy-azure.md §7.6). Rotating it is the only action
// that closes both, and it is cheap right now, before the service has users or a domain.
//
// `tools/db-apply.js --bootstrap` deliberately cannot do this: it creates roles and does not change
// one that already exists. A rotation has to be an ALTER ROLE, run as the server admin, and it has to
// be followed by the app settings that carry the old value — which is `apply-settings.sh`, not this.
//
// The order this enforces, because there is no single-step version of a rotation: the server's role
// and the apps' settings hold the same secret, and changing one before the other leaves a window
// where the service cannot connect. So this script does the role, then prints the exact next command
// (`apply-settings.sh`, then a restart) rather than pretending one run covers both.
//
// Nothing here prints a value. It prints role names, and the length of nothing at all.
//
//   node tools/deploy/rotate-db-password.mjs --check
//   node tools/deploy/rotate-db-password.mjs --probe
//   node tools/deploy/rotate-db-password.mjs --rotate acco_owner
//
// --check   connects as the admin, and separately as each app role with the password that
//           Desktop/accofinder-azure/secrets.txt says it has. That is the whole question an operator
//           asks before rotating: which of the two sides is currently wrong.
// --probe   creates a throwaway role, ALTERs its password twice, and drops it. This proves the admin
//           is allowed to alter roles on this server, which is not a given on Azure's flexible
//           servers, without touching a role anything depends on.
// --rotate  ALTERs the named role to the value secrets.txt now holds for it, then re-connects as that
//           role to prove it. Run --check first: if secrets.txt already matches the server, rotating
//           means editing secrets.txt before this, then re-running apply-settings.sh afterwards.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const REPO = path.resolve(import.meta.dirname, '..', '..');
// pg is a service dependency, not a root one, so it is resolved from the portal exactly as
// tools/db-apply.js does it — same reason, same drift this prevents: a migration tool that pulls a
// different driver version from the one the services ship is a tool that tests the wrong thing.
const { Client } = createRequire(path.join(REPO, 'services', 'portal', 'package.json'))('pg');
const flag = process.argv.slice(2).filter((a) => a.startsWith('--'))[0] ?? '--check';
const roleArg = process.argv.slice(2).filter((a) => !a.startsWith('--'))[0];

const ROLES = {
  acco_owner: 'CF_DB_OWNER_PASSWORD',
  acco_service: 'CF_DB_SERVICE_PASSWORD',
};

// The same file apply-settings.sh reads. Set + a rather than a hand-rolled parser, so a value
// containing = or a quote behaves here exactly as it does there.
const secretsFile = path.join(process.env.USERPROFILE || process.env.HOME, 'Desktop', 'accofinder-azure', 'secrets.txt');
if (!fs.existsSync(secretsFile)) {
  console.error(`no ${secretsFile} — this script reads its values from that file and will not take them on the command line`);
  process.exit(1);
}
const secrets = { ...process.env };
for (const line of fs.readFileSync(secretsFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
  if (m) {
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    secrets[m[1]] = v;
  }
}

const HOST = secrets.PGHOST_FQDN || 'acco-postgres.postgres.database.azure.com';
const admin = {
  host: HOST,
  port: Number(secrets.CF_DB_PORT || 5432),
  database: secrets.DB_NAME || 'accofinder',
  user: secrets.AZURE_PG_ADMIN,
  password: secrets.AZURE_PG_ADMIN_PASSWORD,
  ssl: { rejectUnauthorized: true },
};
if (!admin.user || !admin.password) {
  console.error('AZURE_PG_ADMIN / AZURE_PG_ADMIN_PASSWORD are blank in secrets.txt — the admin is the only identity that can alter a role');
  process.exit(1);
}

/** A Postgres string literal. ALTER ROLE takes no bind parameters, so the value is quoted here. */
const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

async function attempt(label, cfg, expectOk) {
  const client = new Client(cfg);
  try {
    await client.connect();
    const { rows } = await client.query('SELECT current_user AS who, version() ~ \'PostgreSQL\' AS ok');
    console.log(`  ${expectOk ? 'OK      ' : 'ok      '} ${label} — connected as ${rows[0].who}`);
    await client.end();
    return true;
  } catch (error) {
    console.log(`  ${expectOk ? 'FAILED  ' : 'failed  '} ${label} — ${error.message.split('\n')[0]}`);
    try { await client.end(); } catch { /* already gone */ }
    return false;
  }
}

async function main() {
  console.log(`target ${admin.user}@${admin.host}:${admin.port}/${admin.database} over verified TLS`);

  if (flag === '--check') {
    console.log('\nadmin, then each app role with the password secrets.txt says it has:');
    const ok = await attempt('admin (AZURE_PG_ADMIN_PASSWORD)', admin, true);
    if (!ok) { console.log('\nStop: without the admin nothing here can be altered.'); process.exit(1); }
    for (const [role, key] of Object.entries(ROLES)) {
      if (!secrets[key]) { console.log(`  skipped   ${role} — ${key} is blank in secrets.txt`); continue; }
      await attempt(`${role} (${key})`, { ...admin, user: role, password: secrets[key] }, false);
    }
    console.log('\nAn "ok" line for a role means secrets.txt and the server agree. A FAILED one means they do not,');
    console.log('and --rotate for that role is the command that makes them agree again.');
    return;
  }

  if (flag === '--probe') {
    const probe = 'acco_rotation_probe';
    const client = new Client(admin);
    await client.connect();
    try {
      await client.query(`CREATE ROLE ${probe} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${quote('probe-first-' + Math.random().toString(36).slice(2))}`);
      console.log(`  created throwaway role ${probe}`);
      await client.query(`ALTER ROLE ${probe} PASSWORD ${quote('probe-second-' + Math.random().toString(36).slice(2))}`);
      console.log('  ALTER ROLE accepted — this admin can rotate a login role on this server');
      const { rows } = await client.query('SELECT rolname FROM pg_roles WHERE rolname = $1', [probe]);
      console.log(`  still present in pg_roles: ${rows.length === 1}`);
    } catch (error) {
      console.log(`  PROBE FAILED: ${error.message.split('\n')[0]}`);
      console.log('  That is the answer this script exists to get before a rotation is promised in the runbook.');
      process.exitCode = 1;
    } finally {
      await client.query(`DROP ROLE IF EXISTS ${probe}`).catch(() => {});
      await client.end();
      console.log(`  dropped ${probe}`);
    }
    return;
  }

  if (flag === '--rotate') {
    const key = ROLES[roleArg];
    if (!key) {
      console.error(`--rotate needs one of: ${Object.keys(ROLES).join(', ')}`);
      process.exit(1);
    }
    if (!secrets[key]) {
      console.error(`${key} is blank in secrets.txt — there is nothing to rotate to. Put the NEW value in that file first.`);
      process.exit(1);
    }
    const client = new Client(admin);
    await client.connect();
    await client.query(`ALTER ROLE ${roleArg} PASSWORD ${quote(secrets[key])}`);
    await client.end();
    console.log(`  ALTER ROLE ${roleArg} done (value not printed)`);
    const proven = await attempt(`${roleArg} with the new value`, { ...admin, user: roleArg, password: secrets[key] }, true);
    if (!proven) { console.log('The role was altered but the new password did not authenticate — check the value in secrets.txt.'); process.exit(1); }
    console.log(`\nNow update every app that carries it, or the services that use ${roleArg} will fail to connect:`);
    console.log('  bash "$USERPROFILE/Desktop/accofinder-azure/apply-settings.sh"');
    console.log('  az webapp restart --name <each app> --resource-group AccoFinder');
    // Read off the apps' own settings on 2026-10-14 rather than guessed at: acco-account is the only
    // app that signs in as the owner role, because it is the only one that migrates its own schema.
    // acco-maps holds no database credential at all — it is the stateless one.
    console.log(roleArg === 'acco_owner'
      ? 'acco_owner is used by: acco-account (one app, one restart)'
      : 'acco_service is used by: acco-web, acco-portal, acco-staff, acco-provider, acco-notify, acco-pay, acco-chat (seven apps)');
    return;
  }

  console.error(`unknown flag ${flag} — use --check, --probe or --rotate <role>`);
  process.exit(1);
}

main().catch((error) => {
  console.error(`stopped: ${error.message.split('\n')[0]}`);
  process.exit(1);
});
