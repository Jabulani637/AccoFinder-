/**
 * Where the three services this app talks to actually are.
 *
 * The platform has two shapes, and the difference is transport, not deployment:
 *
 *  - A computer on your Wi-Fi (the development stack and `tools/phone-preview.ps1`): one address,
 *    three TCP ports, plain http. A phone cannot resolve `accofinder.test`, so it dials the
 *    PC by address — `http://192.168.0.18:3020`, `…:8000`, `…:3100`.
 *  - The deployed platform (any real domain): one host name per service, no ports, and https only
 *    — `https://accofinder.example`, `https://account.accofinder.example`,
 *    `https://portal.accofinder.example`. There is no port to dial because the platform's own
 *    gateway answers 443 for each host, and a build that tried `http://host:3020` there would
 *    connect to nothing.
 *
 * Which shape applies is decided from the single host value the app already resolves (a stored
 * Diagnostics address, then `EXPO_PUBLIC_CF_HOST`, then the Expo dev server's LAN address), so no
 * second setting has to be remembered and a phone pointed at a domain stops using ports on its own.
 *
 * No React Native or Expo import lives in this file, on purpose: it is the part of the app's
 * network layer that can be proven without a phone, which `tools/app-origins-check.js` does.
 */

/** The platform's own service numbers, kept here so `config.js` has one source for them. */
export const LAN_PORTS = { web: 3020, account: 8000, portal: 3100 };

/**
 * The subdomain each service answers on once the platform has a real domain.
 *
 * `web` is on `www`, not the apex. `services/web` answers the apex with a 301 to `www`, which is
 * what a browser wants — but a redirect is not what a phone's `fetch` wants: a 301 in answer to a
 * POST is followed as a bodyless GET, so every write would arrive as a read and look like a broken
 * API. The `www` origin answers directly, so nothing has to be redirected.
 */
export const PLATFORM_SUBDOMAINS = { web: 'www', account: 'account', portal: 'portal' };

const trim = (value) => String(value || '').trim().replace(/\/+$/, '');

/** True for `192.168.0.18`, `10.0.0.4`, and nothing else that looks like a name. */
const isIpv4 = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

/**
 * Split the one host value into the shape it describes.
 *
 * Accepts `192.168.0.18`, `192.168.0.18:8081`, `accofinder.com`, `www.accofinder.com` and
 * `https://accofinder.com` — an explicit scheme is honoured, because a build that names one has
 * said what it means.
 *
 * A port inside the value is dropped on purpose. The only port a phone ever sees there is Metro's
 * own, from the address Expo Go reports (`192.168.0.18:8081`), and the services live on their own
 * numbers — `EXPO_PUBLIC_CF_*_PORT` or `LAN_PORTS` below — so treating it as a service port would
 * dial the bundler and call a healthy platform dead.
 *
 * @returns {{mode: 'lan'|'platform'|'none', host: string, scheme: string}}
 *   `host` is the bare name with no scheme, no port and no `www.`; `scheme` is what to build URLs with.
 */
export function classifyHost(value) {
  const raw = trim(value);
  if (raw === '') return { mode: 'none', host: '', scheme: 'http' };

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  const rest = schemeMatch ? raw.slice(schemeMatch[0].length) : raw;
  const name = rest.split('/')[0];
  const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : '';

  // A port in the value means "a process on a machine", whatever the name looks like.
  const portSplit = name.match(/^(.*):(\d+)$/);
  const bare = portSplit ? portSplit[1] : name;

  // `.localhost` and `.test` are special-use names with no public DNS: a phone on the Wi-Fi
  // cannot resolve either, so both are addressed like a machine, never like the deployed domain.
  if (isIpv4(bare) || bare === 'localhost' || bare.endsWith('.localhost')
    || bare === 'test' || bare.endsWith('.test')) {
    return { mode: 'lan', host: bare, scheme: scheme || 'http' };
  }
  // Everything else that carries a dot is a domain: the deployed platform, over https by default.
  // `www.` goes first, because the services are not under it — the account service is
  // `account.<domain>`, so keeping the prefix would produce `account.www.<domain>`.
  if (bare.includes('.')) {
    return { mode: 'platform', host: bare.replace(/^www\./i, ''), scheme: scheme || 'https' };
  }
  // A single word with no dot cannot be dialed by a phone; say so as `lan` and let the address
  // screen be the place a mistake is found, rather than inventing a second error state.
  return { mode: 'lan', host: bare, scheme: scheme || 'http' };
}

/** A development origin: one machine, its own port per service, no path. */
export function lanUrl(host, port) {
  return `http://${trim(host)}:${Number(port) > 0 ? Number(port) : LAN_PORTS.web}`;
}

/**
 * A deployed origin for one service: `www` for web, a named subdomain for the others.
 *
 * `scheme` is only for a caller that knows better than the host value; left out, the scheme the
 * host itself carried wins, and a bare domain means https.
 */
export function platformUrl(host, service, scheme = '') {
  const { host: bare, scheme: found } = classifyHost(host);
  const sub = PLATFORM_SUBDOMAINS[service] ?? '';
  return `${scheme || found}://${sub ? `${sub}.` : ''}${bare}`;
}
