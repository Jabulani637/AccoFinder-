import Constants from 'expo-constants';
import AsyncStorage from '@react-native-async-storage/async-storage';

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
 * Host resolution, in order: an address stored on this phone by the Diagnostics screen, then
 * `EXPO_PUBLIC_CF_HOST` for a build with no dev server, then the address Expo already knows
 * from the dev server URL (`192.168.0.18:8081`) so nobody has to type an IP.
 */

const WEB_PORT = 3020;
const ACCOUNT_PORT = 8000;
// The landlord interfaces (L1-L9 on a browser) are served by services/portal. A phone dials the
// same process by address, so the app needs its port to read a landlord's own data — the session
// cookie is the one the account service already minted, and the portal validates it over HTTP.
const PORTAL_PORT = 3100;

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

export function localUrl(host, port) {
  return `http://${host}:${port}`;
}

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
  get web() {
    return localUrl(this.host, validPort(ENV_PORTS.web, WEB_PORT));
  },
  get account() {
    return localUrl(this.host, validPort(ENV_PORTS.account, ACCOUNT_PORT));
  },
  /** Where a landlord's own data lives: the portal service, same host, its own port. */
  get portal() {
    return localUrl(this.host, validPort(ENV_PORTS.portal, PORTAL_PORT));
  },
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
   * address a browser on this network would use.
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
  if (manualHost) return 'set on this device';
  if (process.env.EXPO_PUBLIC_CF_HOST) return 'EXPO_PUBLIC_CF_HOST';
  if (discoveredHost) return "Expo dev server's LAN address";
  return 'not resolved';
};

export const portSource = (name) => {
  const value = ENV_PORTS[name];
  return value === undefined || value === ''
    ? `platform default (${api.ports[name]})`
    : `EXPO_PUBLIC_CF_${String(name).toUpperCase()}_PORT (${api.ports[name]})`;
};
