#!/usr/bin/env node
// One read-only command, run on a desk through its own Kudu door, printed here.
//
// Why this exists next to `.scratch/desk-file-proof-2026-12-19.cjs`: that harness writes its request
// body into `.scratch`, and on this machine `.scratch` files disappear mid-session. When the body is
// gone the platform answers "Unsupported Media Type", the harness reports `NO DIGEST (exit 1)` with an
// empty output — and that reads *exactly* like "the file is not deployed". On 2026-12-20 it said that
// about `src/core/Config.js` on a desk that has been serving requests with that file for a week. A
// broken instrument and a failed deploy look identical unless the instrument is proven first, so this
// one takes the body out of `.scratch`, prints the raw exit code, and refuses to answer "absent"
// unless the command actually ran.
//
// Usage:
//   node tools/deploy/kudu-read.cjs <app> --probe                 # self-test: does the door answer?
//   node tools/deploy/kudu-read.cjs <app> "<shell command>"       # any read-only command
//
// Read-only by convention, not by enforcement: this runs whatever it is handed, on production.
// Nothing here writes a file, an App Setting, or a record.

const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const BASH = 'C:/Program Files/Git/bin/bash.exe';
const AZ = '"C:/Program Files/Microsoft SDKs/Azure/CLI2/wbin/az"';

const [app, ...rest] = process.argv.slice(2);
if (!app || rest.length === 0) {
  console.error('usage: kudu-read.cjs <app> --probe | "<read-only command>"');
  process.exit(2);
}

const probe = rest[0] === '--probe';
const remoteCmd = probe ? 'node -v && pwd && ls /home/site/wwwroot/src/core | head -6' : rest[0];

const sh = (cmd, ms = 300000) => execFileSync(BASH, ['-c', cmd], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: ms });

/** The body lives in the OS temp directory: `.scratch` is where this machine eats files. */
function post(remote) {
  const body = path.join(os.tmpdir(), `kudu-exec-${app}-${process.pid}.json`);
  fs.writeFileSync(body, JSON.stringify({ command: `/bin/sh -c ${JSON.stringify(remote)}`, dir: '', params: '' }));
  const curl = `curl -s -o /dev/null -m 25 https://${app}.scm.azurewebsites.net/ ; `
    + `${AZ} rest --method POST --uri "https://${app}.scm.azurewebsites.net/api/command?api-version=2022-09-01" `
    + `--headers "Authorization=Bearer $(${AZ} account get-access-token --query accessToken -o tsv)" `
    + `--body @${body.replace(/\\/g, '/')} 2>&1`;

  let last = '';
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      last = sh(curl);
      const parsed = JSON.parse(last);
      if (parsed && typeof parsed.Output === 'string') {
        fs.unlinkSync(body);
        return { output: parsed.Output, exit: parsed.ExitCode, error: parsed.Error, attempt };
      }
    } catch { /* 503 page, ARM error, or an unparseable body — the retry is the point */ }
    if (attempt < 5) sh('sleep 12');
  }
  try { fs.unlinkSync(body); } catch { /* already gone */ }
  return { error: `no Kudu answer after 5 attempts: ${last.replace(/\s+$/, '').slice(0, 160)}` };
}

const result = post(remoteCmd);
if (result.error && !result.output) {
  console.log(`${app}  DOOR DID NOT ANSWER  ${result.error}`);
  console.log('Nothing can be concluded about the desk from this. A silent door is not an absent file.');
  process.exit(3);
}
// A non-zero exit below means the command RAN and the desk said no — a missing file, a bad path. It is
// not a broken instrument, and the two must not read alike. (On 2026-12-20 this distinction mattered the
// other way: the account desk's Kudu container is a sidecar whose /home/site/wwwroot is not the served
// tree, so a clean `sha256sum` there proves nothing about the PHP container. A digest match is evidence
// only on a desk where the door and the process share a filesystem — the Node desks do, account does not.)
console.log(`${app}  exit=${result.exit ?? 'null'}  attempt=${result.attempt}`);
console.log(result.output.replace(/\s+$/, ''));
if (result.error) console.log(`stderr: ${String(result.error).replace(/\s+$/, '').slice(0, 300)}`);
process.exit(result.exit === 0 ? 0 : 1);
