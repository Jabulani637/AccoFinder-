import Constants from 'expo-constants';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { LAN_PORTS, classifyHost, lanUrl, platformUrl } from './origins';

/**
 * Where the app talks to.
 *
 * AccoFinder is one platform: one Postgres cluster, one account table, one session cookie
 * (`cf_session`, minted only by the PHP identity service and validated by every other service
 * over HTTP), and many interfaces. A browser reaches the services through the gateway by
 * hostname (`accofinder.localhost` and its subdomains). A phone cannot resolve that hostname,
 * so it addresses the same processes by this machine's LAN address — a transport difference,
 * not a second deployment.
 *
 * The ports here are therefore the platform's own ports, and a deployment that runs them
 * somewhere else says so with an environment variable rather than by editing this file:
 * `tools/phone-preview.ps1` starts a LAN-facing pair on whichever ports are free and hands the
 * numbers to the app through `expo start`, so what the app dials always matches what is running.
 *
 * Once the platform has a real domain, there is nothing to dial by port: each service is its own
 * host over https, and the app builds `https://accofinder.example`,
 * `https://account.accofinder.example`, `https://portal.accofinder.example` from that one domain.
 * The same host value decides which of the two shapes applies, so a build pointed at a domain
 * stops using ports without a second setting to remember. `src/api/origins.js` owns that rule.
 *
 * Host resolution, in order: an address stored on this phone by the Diagnostics screen, then
 * `EXPO_PUBLIC_CF_HOST` for a build with no dev server, then the address Expo already knows
 * from the dev server URL (`192.168.0.18:8081`) so nobody has to type an IP.
 */

const WEB_PORT = LAN_PORTS.web;
const ACCOUNT_PORT = LAN_PORTS.account;
// The landlord interfaces (L1-L9 on a browser) are served by services/portal. A phone dials the
// same process by address, so the app needs its port to read a landlord's own data — the session
// cookie is the one the account service already minted, and the portal validates it over HTTP.
const PORTAL_PORT = LAN_PORTS.portal;

// Expo inlines `process.env.EXPO_PUBLIC_*` at build time, so each key is read by name.
const ENV_PORTS = {
  web: process.env.EXPO_PUBLIC_CF_WEB_PORT,
  account: process.env.EXPO_PUBLIC_CF_ACCOUNT_PORT,
  portal: process.env.EXPO_PUBLIC_CF_PORTAL_PORT,
};

const OVERRIDE_KEY = 'accofinder.cf-host';

function validPort(value, fallback) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
}

function hostFromDevServer() {
  const uri = Constants.expoConfig?.hostUri || Constants.lanHostUri || '';
  const host = String(uri).split('://').pop().split('/')[0].split(':')[0];
  return /^[0-9.]+$|^[a-zA-Z0-9.-]+$/.test(host) && host.includes('.') ? host : '';
}

export const discoveredHost = hostFromDevServer();

/** Filled in once by `bootstrap()`; empty until then means "not configured". */
let manualHost = '';

const clean = (value) => String(value || '').trim().replace(/\/+$/, '');

/**
 * The origins this app dials. The two shapes — a machine on the Wi-Fi with three ports, or a
 * deployed platform with one host per service — and the rule that picks one are in `./origins`,
 * where they can be proven without a phone (`node tools/app-origins-check.js`).
 */
export const api = {
  get host() {
    return clean(
      manualHost
      || process.env.EXPO_PUBLIC_CF_HOST
      || discoveredHost
      || '',
    );
  },
  get ready() {
    return this.host !== '';
  },
  /**
   * True when the host this app resolved is a real domain rather than a machine on the Wi-Fi, so
   * the three origins below are one host name per service over https instead of one address and
   * three ports. `src/api/origins.js` owns the rule and the reason a port is not dialled there.
   */
  get deployed() {
    return classifyHost(this.host).mode === 'platform';
  },
  get web() {
    return this.deployed
      ? platformUrl(this.host, 'web')
      : lanUrl(this.host, validPort(ENV_PORTS.web, WEB_PORT));
  },
  get account() {
    return this.deployed
      ? platformUrl(this.host, 'account')
      : lanUrl(this.host, validPort(ENV_PORTS.account, ACCOUNT_PORT));
  },
  /** Where a landlord's own data lives: the portal service, its own host once deployed. */
  get portal() {
    return this.deployed
      ? platformUrl(this.host, 'portal')
      : lanUrl(this.host, validPort(ENV_PORTS.portal, PORTAL_PORT));
  },
  /**
   * The development numbers, for the screens that explain what they dial. Meaningless on a
   * deployed platform — see `deployed` and `portSource` — which is why those sentences ask before
   * they say it.
   */
  get ports() {
    return {
      web: validPort(ENV_PORTS.web, WEB_PORT),
      account: validPort(ENV_PORTS.account, ACCOUNT_PORT),
      portal: validPort(ENV_PORTS.portal, PORTAL_PORT),
    };
  },
  /**
   * The origin links this app shows or shares must match the one the website calls canonical
   * (`CF_PUBLIC_URL`), or the two interfaces hand each other different URLs for one listing.
   * With no build-time value the app falls back to the API it is dialling, which is the same
   * address a browser on this network would use — and on a deployed platform, the same apex a
   * browser types.
   */
  get publicUrl() {
    return clean(process.env.EXPO_PUBLIC_CF_PUBLIC_URL) || (this.ready ? this.web : '');
  },
  link(pathname) {
    const path = String(pathname || '');
    return this.publicUrl === '' || path === '' ? this.publicUrl : `${this.publicUrl}/${path.replace(/^\/+/, '')}`;
  },
};

/** Reads the stored override before the first request would otherwise use a stale host. */
export async function bootstrap() {
  try {
    manualHost = clean(await AsyncStorage.getItem(OVERRIDE_KEY));
  } catch {
    manualHost = '';
  }
  return api.host;
}

export async function setHostOverride(host) {
  const value = clean(host);
  manualHost = value;
  if (value === '') await AsyncStorage.removeItem(OVERRIDE_KEY);
  else await AsyncStorage.setItem(OVERRIDE_KEY, value);
  return value;
}

export async function clearHostOverride() {
  return setHostOverride('');
}

export const hostSource = () => {
  // Which shape won matters more than which key supplied it: a phone that thinks it is still on
  // the Wi-Fi will look for ports that a deployed platform does not have.
  const shape = api.deployed ? 'deployed platform, one host per service' : 'one machine, its ports';
  if (manualHost) return `set on this device — ${shape}`;
  if (process.env.EXPO_PUBLIC_CF_HOST) return `EXPO_PUBLIC_CF_HOST — ${shape}`;
  if (discoveredHost) return `Expo dev server's LAN address — ${shape}`;
  return 'not resolved';
};

export const portSource = (name) => {
  if (api.deployed) return 'none: a deployed service is reached by host name, not by port';
  const value = ENV_PORTS[name];
  return value === undefined || value === ''
    ? `platform default (${api.ports[name]})`
    : `EXPO_PUBLIC_CF_${String(name).toUpperCase()}_PORT (${api.ports[name]})`;
};
