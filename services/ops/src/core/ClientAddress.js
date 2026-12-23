'use strict';

const crypto = require('node:crypto');

/**
 * ClientAddress — who arrived, in the only two forms this desk is allowed to keep.
 *
 * This is a port of `services/web/src/core/ClientAddress.js`, which is itself a port of
 * `services/account/src/Core/ClientAddress.php`. The rule lives in three places only because the estate
 * ships three independently deployed runtimes and shares no JS between them (docs/CONVENTIONS.md
 * "Configuration": each service owns its `src/core`); a change to the walk is a change to all three in
 * the same commit, and web's `test/client-address.test.js` is the table that pins it.
 *
 * Ops asks a different question from web, though. Web charges a per-address budget; this desk records
 * **where a signature was made**. That is why the signing evidence stores `ip_class` plus a 12-hex
 * `fingerprint()` and never the address: an IP is a person's position on the network (docs/CONVENTIONS.md
 * "Network and client address"), POPIA treats it as personal information, and a lease record that outlives
 * the tenancy by five years has no use for a value that was only ever a locator. The digest still answers
 * the question a dispute asks — "were these two signatures made from the same place?" — and the class
 * answers "was this a phone on a cellular network or a laptop in Cape Town?".
 *
 * The resolution rule is copied unchanged, because a wrong address in evidence is worse than a wrong
 * address in a throttle: Azure App Service writes its own ARR front end into the socket peer and the
 * caller into `X-Client-IP`, so the header must be walked right-to-left and believed only when the peer
 * is ours to believe. A stranger-controlled header must never end up on a signing certificate.
 */
class ClientAddress {
  static STRATEGIES = ['walk', 'last', 'first'];
  static DEFAULT_HEADERS = 'x-forwarded-for, x-client-ip';
  static ADDRESS_HEADERS = [
    'x-forwarded-for', 'x-original-forwarded-for', 'x-cluster-client-ip', 'x-real-ip', 'x-arr-clientaddr',
    'x-azure-clientip', 'azure-clientip', 'x-client-ip', 'client-ip', 'cf-connecting-ip', 'true-client-ip',
    'fastly-client-ip', 'x-nocd-remote-addr',
  ];

  static settings = { strategy: 'walk', trusted: [], headers: ['x-forwarded-for', 'x-client-ip'] };

  /** Called once at boot from `server.js`, from `CF_IP_STRATEGY` / `CF_TRUSTED_PROXIES` / `CF_IP_HEADERS`. */
  static configure(strategy = null, trusted = null, headers = null) {
    if (strategy) ClientAddress.settings.strategy = ClientAddress.normaliseStrategy(strategy);
    if (Array.isArray(trusted)) ClientAddress.settings.trusted = trusted.map((v) => String(v));
    if (Array.isArray(headers) && headers.length) {
      const list = ClientAddress.normaliseHeaderList(headers);
      if (list.length) ClientAddress.settings.headers = list;
    }
    return ClientAddress.settings;
  }

  static normaliseStrategy(value) {
    const v = String(value || '').trim().toLowerCase();
    return ClientAddress.STRATEGIES.includes(v) ? v : 'walk';
  }

  static parseTrustList(raw) {
    return String(raw || '').split(/[,\s]+/).filter((v) => v !== '');
  }

  static parseHeaderList(raw) {
    const list = ClientAddress.normaliseHeaderList(String(raw || '').split(/[,\s]+/));
    return list.length ? list : ClientAddress.normaliseHeaderList(ClientAddress.DEFAULT_HEADERS.split(','));
  }

  static normaliseHeaderList(headers) {
    const out = [];
    for (const header of Array.isArray(headers) ? headers : []) {
      const name = String(header == null ? '' : header).trim().toLowerCase();
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  }

  /** @returns {{address: string, source: string}} the caller and the header that named it */
  static trace(req) {
    const peer = ClientAddress.normalise((req && req.socket && req.socket.remoteAddress)
      || (req && req.ip) || '');
    if (!ClientAddress.isProxyPeer(peer, ClientAddress.settings.trusted)) return { address: peer, source: 'peer' };
    for (const name of ClientAddress.settings.headers) {
      const raw = req && req.headers && req.headers[name];
      const hops = ClientAddress.hops(Array.isArray(raw) ? raw.join(', ') : raw);
      if (!hops.length) continue;
      let answer;
      if (ClientAddress.settings.strategy === 'first') answer = ClientAddress.normalise(hops[0]);
      else if (ClientAddress.settings.strategy === 'last') answer = ClientAddress.normalise(hops[hops.length - 1]);
      else answer = ClientAddress.#walk(hops);
      if (!answer || ClientAddress.classOf(answer) === 'invalid') continue;
      return { address: answer, source: name };
    }
    return { address: peer, source: 'peer' };
  }

  static fromRequest(req) {
    return ClientAddress.trace(req).address;
  }

  /**
   * The pair that is allowed into a row: the shape of the network the signer was on, and a digest of
   * the position itself. Both are ''-safe: an unknown address records as unknown rather than as a guess.
   */
  static evidence(req) {
    const { address } = ClientAddress.trace(req);
    return {
      ipClass: address ? ClientAddress.classOf(address) : '',
      ipFingerprint: ClientAddress.fingerprint(address),
    };
  }

  static #walk(hops) {
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      const hop = ClientAddress.normalise(hops[i]);
      if (!hop) continue;
      if (!ClientAddress.isProxyPeer(hop, ClientAddress.settings.trusted)) return hop;
    }
    return ClientAddress.normalise(hops[0]);
  }

  static hops(value) {
    const raw = String(value || '');
    if (!raw.trim()) return [];
    return raw.split(',').map((h) => ClientAddress.normalise(h)).filter((h) => h !== '');
  }

  static normalise(address) {
    let value = String(address == null ? '' : address).trim();
    if (!value) return '';
    value = value.replace(/^\[+/, '').replace(/\]+$/, '');
    const zone = value.indexOf('%');
    if (zone !== -1) value = value.slice(0, zone);
    return value.slice(0, 64).toLowerCase();
  }

  /** Not routable ⇒ a machine in front of us; otherwise only an operator's word believes it. `*` is ignored. */
  static isProxyPeer(address, trusted = []) {
    const value = ClientAddress.normalise(address);
    if (!value || ClientAddress.#parse(value) === null) return false;
    if (!ClientAddress.isPublic(value)) return true;
    for (const entryRaw of trusted) {
      const entry = String(entryRaw).trim();
      if (!entry || entry === '*') continue;
      if (entry.includes('/')) {
        if (ClientAddress.inCidr(value, entry)) return true;
      } else if (ClientAddress.normalise(entry) === value) {
        return true;
      }
    }
    return false;
  }

  /** PHP's FILTER_VALIDATE_IP | NO_PRIV_RANGE | NO_RES_RANGE set, copied rather than improved on. */
  static isPublic(address) {
    const value = ClientAddress.normalise(address);
    let bytes = ClientAddress.#parse(value);
    if (!bytes) return false;
    if (bytes.length === 16 && bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
      bytes = bytes.slice(12);
    }
    if (bytes.length === 4) {
      const [a, b] = bytes;
      if (a === 0 || a === 10 || a === 127 || a >= 240) return false;
      if (a === 169 && b === 254) return false;
      if (a === 172 && b >= 16 && b <= 31) return false;
      if (a === 192 && b === 168) return false;
      return true;
    }
    if (bytes.every((b) => b === 0)) return false;
    if (bytes[15] === 1 && bytes.slice(0, 15).every((b) => b === 0)) return false;
    if (bytes[0] === 0xff) return false;
    if ((bytes[0] & 0xfe) === 0xfc) return false;
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return false;
    return true;
  }

  static classOf(address) {
    const value = ClientAddress.normalise(address);
    const bytes = ClientAddress.#parse(value);
    if (!bytes) return 'invalid';
    if (ClientAddress.isPublic(value)) return 'public';
    if (bytes.length === 4) {
      const [a, b] = bytes;
      if (a === 127) return 'loopback';
      if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return 'private';
      if (a === 169 && b === 254) return 'link-local';
      return 'reserved';
    }
    if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
      return ClientAddress.classOf(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
    }
    if (bytes[15] === 1 && bytes.slice(0, 15).every((b) => b === 0)) return 'loopback';
    if ((bytes[0] & 0xfe) === 0xfc) return 'private';
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return 'link-local';
    return 'reserved';
  }

  /** What a log line, an event row or a certificate may carry. */
  static fingerprint(address) {
    const value = ClientAddress.normalise(address);
    if (!value) return '';
    return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
  }

  static inCidr(address, cidr) {
    const parts = String(cidr || '').trim().split('/');
    const bytes = ClientAddress.#parse(ClientAddress.normalise(address));
    const base = ClientAddress.#parse(ClientAddress.normalise(parts[0]));
    if (!bytes || !base || bytes.length !== base.length) return false;
    const bits = Number.parseInt(parts.length > 1 ? parts[1] : '', 10);
    if (!Number.isInteger(bits) || bits < 0 || bits > bytes.length * 8) return false;
    const whole = Math.floor(bits / 8);
    for (let i = 0; i < whole; i += 1) if (bytes[i] !== base[i]) return false;
    const remainder = bits % 8;
    if (!remainder) return true;
    const mask = (0xff << (8 - remainder)) & 0xff;
    return (bytes[whole] & mask) === (base[whole] & mask);
  }

  static #parse(address) {
    const value = ClientAddress.normalise(address);
    if (!value) return null;
    return value.includes(':') ? ClientAddress.#parseV6(value) : ClientAddress.#parseV4(value);
  }

  static #parseV4(value) {
    const parts = value.split('.');
    if (parts.length !== 4) return null;
    const bytes = [];
    for (const part of parts) {
      if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
      const octet = Number(part);
      if (octet > 255) return null;
      bytes.push(octet);
    }
    return bytes;
  }

  static #parseV6(value) {
    if (!/^[0-9a-f:.]+$/.test(value)) return null;
    const halves = value.split('::');
    if (halves.length > 2) return null;
    const head = ClientAddress.#groups(halves[0]);
    if (head === null) return null;
    if (halves.length === 1) return head.length === 8 ? ClientAddress.#bytes(head) : null;
    const tail = ClientAddress.#groups(halves[1]);
    if (tail === null || head.length + tail.length > 8) return null;
    return ClientAddress.#bytes([...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail]);
  }

  static #groups(side) {
    if (side === '') return [];
    if (side.startsWith(':') || side.endsWith(':')) return null;
    const out = [];
    for (const part of side.split(':')) {
      if (!part) return null;
      if (part.includes('.')) {
        const v4 = ClientAddress.#parseV4(part);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  }

  static #bytes(groups) {
    const out = [];
    for (const g of groups) out.push((g >> 8) & 0xff, g & 0xff);
    return out;
  }
}

module.exports = { ClientAddress };
