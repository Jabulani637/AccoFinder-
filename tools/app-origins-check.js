#!/usr/bin/env node
'use strict';

/**
 * app-origins-check.js — proves how the mobile app turns one host value into three service URLs.
 *
 * `apps/mobile/src/api/origins.js` is the whole of the app's network topology: a Wi-Fi address
 * means one machine with three ports over http, and a domain means one host per service over
 * https. Get that rule wrong and a phone dials the bundler's port, or tries `http://host:3020`
 * against a deployed platform that has no such port — both of which look like a dead service.
 *
 *   node tools/app-origins-check.js
 *
 * No phone, no Expo, no network: the module has no React Native or Expo import on purpose, and this
 * script asserts that it stays that way. Node cannot `require()` it as written — `apps/mobile` is
 * CommonJS to Node (no `"type"` in its package.json) while Metro owns the `export` syntax — so the
 * file is read, the two `export` keywords are removed, and the result is evaluated. That is a
 * transport detail of this check, not of the app; the names it must export are checked against the
 * original text first, so a rename fails here instead of returning `undefined`.
 *
 * The second half reads the app's own source. Proving `classifyHost` in isolation is worthless if
 * `src/api/config.js` stopped calling it, so the wiring — the `deployed` branch, the screens that
 * explain a different topology once deployed, and the absence of the old port-only builder — is
 * asserted as source text, the way each service's own test files do for the backends.
 */

const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..', 'apps', 'mobile', 'src');
const ORIGINS = path.join(APP, 'api', 'origins.js');
const CONFIG = path.join(APP, 'api', 'config.js');
const DIAGNOSTICS = path.join(APP, 'app', 'diagnostics.js');
const SETTINGS = path.join(APP, 'app', 'settings.js');

let failures = 0;
let passes = 0;

const label = (name, got) => `  FAIL  ${name}\n          expected ${got}`;

function is(labelName, actual, expected) {
  if (actual === expected) { passes += 1; console.log(`  PASS  ${labelName}`); return; }
  failures += 1;
  console.log(label(labelName, `${JSON.stringify(expected)} — got ${JSON.stringify(actual)}`));
}

function has(labelName, text, re, why) {
  if (re.test(text)) { passes += 1; console.log(`  PASS  ${labelName}`); return; }
  failures += 1;
  console.log(label(labelName, `${re} (${why})`));
}

/** The other direction: something that must no longer be anywhere in the file. */
function lacks(labelName, text, re, why) {
  if (!re.test(text)) { passes += 1; console.log(`  PASS  ${labelName}`); return; }
  failures += 1;
  console.log(label(labelName, `absent — ${re} is still there (${why})`));
}

function read(file) {
  if (!fs.existsSync(file)) {
    console.error(`missing ${path.relative(process.cwd(), file)}`);
    process.exit(1);
  }
  return fs.readFileSync(file, 'utf8');
}

/** Every app source file, so "nothing else calls it" is a statement about the app, not one file. */
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

// ---------------------------------------------------------------- load the module under test

const source = read(ORIGINS);
const EXPORTS = ['LAN_PORTS', 'PLATFORM_SUBDOMAINS', 'classifyHost', 'lanUrl', 'platformUrl'];

console.log('\napp-origins-check — apps/mobile/src/api/origins.js\n');

// First the contract this file promises Node: nothing React Native, nothing Expo. The moment one
// appears, this script can no longer load the module and the rule has to move — which is a decision
// to make here, not a confusing crash on a laptop halfway through a deploy.
has('no RN/Expo import', source, /^(?!.*from ['"](?:react-native|expo))/s, 'the file must stay loadable without a phone');

for (const name of EXPORTS) {
  has(`exports ${name}`, source, new RegExp(`^export (?:const|function) ${name}\\b`, 'm'), 'this check and config.js both import it by name');
}

const mod = new Function(
  `${source.replace(/^export const /gm, 'const ').replace(/^export function /gm, 'function ')}\nreturn { ${EXPORTS.join(', ')} };`,
)();
const { LAN_PORTS, classifyHost, lanUrl, platformUrl } = mod;

// ---------------------------------------------------------------- a machine on the Wi-Fi

console.log('\n  a computer on the Wi-Fi — one address, three ports, plain http');

is('IP classifies as lan', JSON.stringify(classifyHost('192.168.0.18')),
  JSON.stringify({ mode: 'lan', host: '192.168.0.18', scheme: 'http' }));
is('localhost classifies as lan', classifyHost('localhost').mode, 'lan');
is('accofinder.test classifies as lan', classifyHost('accofinder.test').mode, 'lan',
  'the gateway hostname a browser uses still has no DNS on a phone, so it is addressed like a machine');

// The Expo case, and the reason this whole file exists: `192.168.0.18:8081` is the dev server's own
// address, and 8081 is Metro. Using it would dial the bundler and report a healthy stack as down.
is('Metro port dropped from the host', classifyHost('192.168.0.18:8081').host, '192.168.0.18');
is('Metro port never reaches a URL', lanUrl(classifyHost('192.168.0.18:8081').host, LAN_PORTS.web),
  'http://192.168.0.18:3020');
is('web port', lanUrl('192.168.0.18', LAN_PORTS.web), 'http://192.168.0.18:3020');
is('account port', lanUrl('192.168.0.18', LAN_PORTS.account), 'http://192.168.0.18:8000');
is('portal port', lanUrl('192.168.0.18', LAN_PORTS.portal), 'http://192.168.0.18:3100');
is('a nonsense port falls back to web', lanUrl('192.168.0.18', 0), 'http://192.168.0.18:3020');
is('https on a Wi-Fi address is not honoured', lanUrl('192.168.0.18', LAN_PORTS.web).slice(0, 7), 'http://',
  'nothing on the LAN has a certificate a phone would accept; a LAN build dials plain http whatever the value said');

// ---------------------------------------------------------------- the deployed platform

console.log('\n  a deployed platform — one host per service, https, no ports');

is('domain classifies as platform', JSON.stringify(classifyHost('accofinder.com')),
  JSON.stringify({ mode: 'platform', host: 'accofinder.com', scheme: 'https' }));
is('trailing slash goes', classifyHost('accofinder.com/').host, 'accofinder.com');
is('scheme goes', classifyHost('https://accofinder.com').host, 'accofinder.com');
is('explicit http is honoured', classifyHost('http://accofinder.com').scheme, 'http',
  'a build that names a scheme has said what it means — a staging box with no certificate yet');

is('web is www, not the apex', platformUrl('accofinder.com', 'web'), 'https://www.accofinder.com',
  'the apex answers 301 → www, and a 301 turns a POST into a bodyless GET: a phone must dial what answers');
is('account is a subdomain', platformUrl('accofinder.com', 'account'), 'https://account.accofinder.com');
is('portal is a subdomain', platformUrl('accofinder.com', 'portal'), 'https://portal.accofinder.com');
is('www. is not a service', platformUrl('www.accofinder.com', 'account'), 'https://account.accofinder.com',
  'keeping the prefix would dial account.www.accofinder.com, which nobody has ever pointed at anything');
is('caller scheme wins', platformUrl('accofinder.com', 'account', 'http'), 'http://account.accofinder.com');
for (const [service, url] of [['web', platformUrl('accofinder.com', 'web')],
  ['account', platformUrl('accofinder.com', 'account')],
  ['portal', platformUrl('accofinder.com', 'portal')]]) {
  is(`no port in ${service}`, /:\d/.test(url), false);
}

// ---------------------------------------------------------------- the shapes that must not throw

console.log('\n  empty and undialable values');

is('empty classifies as none', JSON.stringify(classifyHost('')),
  JSON.stringify({ mode: 'none', host: '', scheme: 'http' }));
is('undefined classifies as none', classifyHost(undefined).mode, 'none');
is('a bare word is lan, not an invented error', classifyHost('myserver').mode, 'lan');
is('a bare word keeps its name', classifyHost('myserver').host, 'myserver');

// `api.host` is the value the Diagnostics screen stores, and `classifyHost` is what reads it back;
// running the answer through the same rule again must not shift it, or the screen would explain a
// different topology than the one the app dials.
for (const value of ['192.168.0.18', '192.168.0.18:8081', 'accofinder.com', 'www.accofinder.com',
  'https://accofinder.com', 'localhost', '  accofinder.com  ']) {
  const once = classifyHost(value);
  is(`stable: ${JSON.stringify(value)}`, classifyHost(once.host).host, once.host);
}

// ---------------------------------------------------------------- the app actually uses it

console.log('\n  src/api/config.js and the screens');

const config = read(CONFIG);
const allAppSource = walk(APP).map(read).join('\n');
has('imports the rule', config, /from '\.\/origins'/, 'config.js must not keep its own copy');
has('ports come from LAN_PORTS', config, /LAN_PORTS\.(web|account|portal)/, 'one source for the platform numbers');
has('deployed reads classifyHost', config, /classifyHost\(this\.host\)\.mode === 'platform'/, 'api.deployed');
has('web branches', config, /get web\(\)[\s\S]{0,200}this\.deployed[\s\S]{0,120}platformUrl[\s\S]{0,120}lanUrl/, 'https host vs http port');
has('account branches', config, /get account\(\)[\s\S]{0,200}this\.deployed[\s\S]{0,120}platformUrl[\s\S]{0,120}lanUrl/, 'https host vs http port');
has('portal branches', config, /get portal\(\)[\s\S]{0,200}this\.deployed[\s\S]{0,120}platformUrl[\s\S]{0,120}lanUrl/, 'https host vs http port');
// The builder this app had before the platform had a domain. If any screen still calls it, that
// screen will open a port against a deployment that has none, so the whole app is scanned for it.
lacks('no port-only builder left', config, /localUrl/, 'removed: it hardcoded http://host:port');
lacks('no screen calls it', allAppSource, /localUrl/, 'every origin must come from api.web, api.account or api.portal');

const diagnostics = read(DIAGNOSTICS);
has('diagnostics knows both shapes', diagnostics, /api\.deployed/, 'the failure text differs by topology');
has('the field takes a domain', diagnostics, /accofinder\.com/, 'the placeholder must show both accepted forms');
has('the field says why a domain works', diagnostics, /domain/, 'the hint has to name the subdomains it will dial');

const settings = read(SETTINGS);
has('settings knows both shapes', settings, /api\.deployed/, 'a deployed run has no ports to report');

// ---------------------------------------------------------------- how it went

console.log(`\n${passes} passed, ${failures} failed\n`);
process.exit(failures ? 1 : 0);
