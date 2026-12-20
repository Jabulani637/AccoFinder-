'use strict';

const crypto = require('node:crypto');

/**
 * ClientAddress — whose address a per-caller limit should be charged to, in Node.
 *
 * This is a line-for-line port of `services/account/src/Core/ClientAddress.php`, and the two files
 * are meant to be read together. The rule lives twice only because the platform runs twice: the
 * identity service is PHP and the marketplace is Node, and both count requests against an address.
 * One rule, two runtimes — so a change to the walk belongs in both files in the same commit, and
 * `test/client-address.test.js` asserts the same table the PHP suite does.
 *
 * Why the rule exists at all is in the release report of 2026-12-19, finding F11: Azure App Service
 * puts its own ARR front end between the internet and the process, and that address is what arrives
 * as the socket peer. Reading the right-most `x-forwarded-for` entry — which is what shipped, and
 * what `req.ip` under Express's `trust proxy = 1` still does — therefore charged the platform for
 * the caller's behaviour, in a fresh bucket every request. The protection ran and protected nothing.
 *
 * The rule, in one sentence: read the forwarding chain right to left and stop at the first address
 * that is not ours to believe; believe a peer only when it is not a routable address or an operator
 * named it in `CF_TRUSTED_PROXIES`; and when the peer is nobody we listed, do not read the header at
 * all, because that header is the one input a stranger controls.
 *
 * Two things this deliberately does not touch:
 *
 *  - `app.set('trust proxy', 1)` in `WebApp.js`. That setting is what makes `req.secure` read the
 *    gateway's `x-forwarded-proto`, which is the https-scheme shim the estate depends on. Express's
 *    hop count and this file's caller are different questions, and changing the first to fix the
 *    second is how a rate limiter gets repaired and sign-in broken in the same deploy.
 *  - the address itself. An IP is a person's position on the network: `fingerprint()` and
 *    `classOf()` are what may be logged, never the value. The key a limiter holds in memory is the
 *    address because it has to be comparable, and it stays in memory.
 */
class ClientAddress {
  static STRATEGY_WALK = 'walk';
  static STRATEGY_LAST = 'last';
  static STRATEGY_FIRST = 'first';

  static STRATEGIES = [ClientAddress.STRATEGY_WALK, ClientAddress.STRATEGY_LAST, ClientAddress.STRATEGY_FIRST];

  /**
   * The candidate headers, most believed first, as one setting string.
   *
   * App Service is measured, not assumed, to write the caller into `X-Client-IP` and only a rotating
   * front-end `address:port` into `X-Forwarded-For` (`docs/deploy-azure.md` §11X, 2026-12-20), so the
   * walk needs a second header to walk. A platform that writes the caller under yet another name is
   * added to `CF_IP_HEADERS` rather than coded in here.
   */
  static DEFAULT_HEADERS = 'x-forwarded-for, x-client-ip';

  /** Every header name this desk knows claims an address, for the diagnostics that inventory a request. */
  static ADDRESS_HEADERS = [
    'x-forwarded-for', 'x-original-forwarded-for', 'x-cluster-client-ip', 'x-real-ip', 'x-arr-clientaddr',
    'x-azure-clientip', 'azure-clientip', 'x-client-ip', 'client-ip', 'cf-connecting-ip', 'true-client-ip',
    'fastly-client-ip', 'x-nocd-remote-addr',
  ];

  /** @type {{strategy: string, trusted: string[], headers: string[]}} set once at boot from Config */
  static settings = {
    strategy: ClientAddress.STRATEGY_WALK,
    trusted: [],
    headers: ['x-forwarded-for', 'x-client-ip'],
  };

  /**
   * Deployment settings, from `CF_IP_STRATEGY`, `CF_TRUSTED_PROXIES` and `CF_IP_HEADERS`.
   *
   * Held on the class rather than read from `Config` inside the resolver because the resolver is a
   * pure function the tests drive directly, and a `Config` lookup would make a unit test's answer
   * depend on whichever `.env` happened to be on disk.
   *
   * @param {string|null} [strategy] @param {string[]} [trusted] @param {string[]} [headers]
   */
  static configure(strategy = null, trusted = null, headers = null) {
    if (strategy !== null && strategy !== undefined && strategy !== '') {
      ClientAddress.settings.strategy = ClientAddress.normaliseStrategy(String(strategy));
    }
    if (Array.isArray(trusted)) ClientAddress.settings.trusted = trusted.map((e) => String(e));
    if (Array.isArray(headers)) ClientAddress.settings.headers = ClientAddress.normaliseHeaderList(headers);
  }

  /** @returns {{strategy: string, trusted: string[], headers: string[]}} */
  static reset() {
    ClientAddress.settings = {
      strategy: ClientAddress.STRATEGY_WALK,
      trusted: [],
      headers: ClientAddress.parseHeaderList(ClientAddress.DEFAULT_HEADERS),
    };
  }

  /**
   * The caller an Express request arrived from.
   *
   * `req.socket.remoteAddress` is the only thing here that a client cannot write, which is why it is
   * the starting point rather than `req.ip`: `req.ip` is Express's answer through `trust proxy`, and
   * this service's `trust proxy` value is set for the scheme, not for the limiter.
   *
   * A request object without a socket — a unit-test stand-in — falls back to `req.ip`, so existing
   * fakes keep working instead of every caller landing in one `'unknown'` bucket.
   *
   * @param {{socket?: {remoteAddress?: string}, headers?: Record<string, string|string[]|undefined>, ip?: string}} req
   * @returns {string} the address, or '' when the request carries no usable one
   */
  static fromRequest(req) {
    const peer = String((req && req.socket && req.socket.remoteAddress) || '');
    if (!peer) return String((req && req.ip) || '');
    const values = {};
    for (const name of ClientAddress.ADDRESS_HEADERS) {
      const raw = (req.headers && req.headers[name]);
      const one = Array.isArray(raw) ? raw.join(', ') : raw;
      if (one !== undefined && String(one).trim() !== '') values[name] = String(one);
    }
    return ClientAddress.select(peer, values);
  }

  /**
   * The address to charge, given every candidate header the request carried.
   *
   * @param {string} peer @param {Record<string,string>} headers
   * @param {string[]|null} [trusted] @param {string|null} [strategy] @param {string[]|null} [order]
   * @returns {string}
   */
  static select(peer, headers, trusted = null, strategy = null, order = null) {
    return ClientAddress.trace(peer, headers, trusted, strategy, order).address;
  }

  /**
   * The same answer with the reason attached, because "which header won" is the question a deployment
   * has to be able to ask afterwards. `source` is a header name, or `'peer'` when no header was read or
   * none of them held an address.
   *
   * @param {string} peer @param {Record<string,string>} headers
   * @param {string[]|null} [trusted] @param {string|null} [strategy] @param {string[]|null} [order]
   * @returns {{address: string, source: string}}
   */
  static trace(peer, headers, trusted = null, strategy = null, order = null) {
    const list = trusted === null ? ClientAddress.settings.trusted : trusted;
    const reading = strategy === null ? ClientAddress.settings.strategy : ClientAddress.normaliseStrategy(strategy);
    const candidates = order === null ? ClientAddress.settings.headers : ClientAddress.normaliseHeaderList(order);

    const near = ClientAddress.normalise(peer);
    // Any of these headers could have been written by whoever is connected; only the peer says who that
    // was. An unverified peer's claims are not read, in any header, at any strategy.
    if (!ClientAddress.isProxyPeer(near, list)) return { address: near, source: 'peer' };

    for (const name of candidates) {
      const key = String(name).toLowerCase();
      const hops = ClientAddress.hops((headers && headers[key]) || '');
      if (hops.length === 0) continue;

      let answer;
      if (reading === ClientAddress.STRATEGY_FIRST) answer = ClientAddress.normalise(hops[0]);
      else if (reading === ClientAddress.STRATEGY_LAST) answer = ClientAddress.normalise(hops[hops.length - 1]);
      else answer = ClientAddress.#walk(hops, list, '');

      // Not an address ends this header's claim, and only this header's. Continuing leftwards would walk
      // into the part the caller wrote — which is how a limit becomes a suggestion. The peer is the
      // fallback, exactly as it was before any header existed.
      if (answer !== '' && ClientAddress.classOf(answer) !== 'invalid') return { address: answer, source: key };
    }

    return { address: near, source: 'peer' };
  }

  /**
   * Whose address is this?
   *
   * @param {string} peer   the socket peer, as the platform reports it
   * @param {string} forwarded the `x-forwarded-for` value, possibly a chain
   * @param {string[]} [trusted] defaults to the boot-time `CF_TRUSTED_PROXIES`
   * @param {string} [strategy]  defaults to the boot-time `CF_IP_STRATEGY`
   */
  static resolve(peer, forwarded, trusted = null, strategy = null) {
    const list = trusted === null ? ClientAddress.settings.trusted : trusted;
    const reading = strategy === null ? ClientAddress.settings.strategy : ClientAddress.normaliseStrategy(strategy);

    const near = ClientAddress.normalise(peer);
    const hops = ClientAddress.hops(forwarded);
    if (hops.length === 0) return near;
    if (!ClientAddress.isProxyPeer(near, list)) return near;

    if (reading === ClientAddress.STRATEGY_FIRST) return ClientAddress.normalise(hops[0]);
    if (reading === ClientAddress.STRATEGY_LAST) return ClientAddress.normalise(hops[hops.length - 1]);
    return ClientAddress.#walk(hops, list, near);
  }

  /**
   * Right to left, believing only what we were told to believe (the Symfony/Laravel reading).
   *
   * Every hop that is ours to believe is a machine in front of us, so the first one that is not is
   * the caller. If the whole chain is believed, the left-most entry is the best answer there is —
   * and an empty answer falls back to the peer, which degrades to "charge the machine we reached"
   * rather than to "charge nobody".
   */
  static #walk(hops, trusted, peer) {
    for (let index = hops.length - 1; index >= 0; index -= 1) {
      const hop = ClientAddress.normalise(hops[index]);
      if (hop === '') continue;
      if (!ClientAddress.isProxyPeer(hop, trusted)) return hop;
    }
    const leftmost = ClientAddress.normalise(hops[0]);
    return leftmost !== '' ? leftmost : peer;
  }

  /** @returns {string[]} the chain, left first, empty entries dropped */
  static hops(value) {
    const raw = String(value || '');
    if (raw.trim() === '') return [];
    return raw
      .split(',')
      .map((hop) => ClientAddress.normalise(hop))
      .filter((hop) => hop !== '');
  }

  /** Strip brackets and a v6 zone id, lower-case, and cap the length: this value is stored. */
  static normalise(address) {
    let value = String(address === null || address === undefined ? '' : address).trim();
    if (value === '') return '';
    value = value.replace(/^\[+/, '').replace(/\]+$/, '');
    const zone = value.indexOf('%');
    if (zone !== -1) value = value.slice(0, zone);
    return value.slice(0, 64).toLowerCase();
  }

  /**
   * May this peer's forwarding header be read?
   *
   * Two ways to be believed, exactly as the PHP side states them: the address is not a routable one,
   * so it cannot have come from the internet and must be a machine in front of us — which is what
   * makes the local gateway work with no configuration; or an operator named it. `*` is ignored on
   * purpose: "believe everybody" is "trust any script that wants a fresh budget".
   *
   * @param {string} address @param {string[]} trusted
   */
  static isProxyPeer(address, trusted = []) {
    const value = ClientAddress.normalise(address);
    if (value === '' || ClientAddress.#parse(value) === null) return false;
    if (!ClientAddress.isPublic(value)) return true;

    for (const entryRaw of trusted) {
      const entry = String(entryRaw).trim();
      if (entry === '' || entry === '*') continue;
      if (entry.includes('/')) {
        if (ClientAddress.inCidr(value, entry)) return true;
        continue;
      }
      if (ClientAddress.normalise(entry) === value) return true;
    }
    return false;
  }

  /**
   * Is this a routable address, i.e. somebody's machine rather than ours?
   *
   * The ranges are PHP's `FILTER_VALIDATE_IP + NO_PRIV_RANGE + NO_RES_RANGE` set and nothing else:
   * 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 240/4, and on v6 the unspecified address,
   * ::1, fe80::/10, fc00::/7 and ff00::/8. That list is deliberately copied rather than improved on:
   * 192.0.2.0/24, 198.18.0.0/15 and 198.51.100.0/24 read *public* here because PHP reads them
   * public, and 100.64.0.0/10 (carrier-grade NAT) reads public, which is the honest answer for a
   * throttle — a household behind a Telkom or Rain NAT is one caller, and its own per-address limit
   * is what stops it. Two runtimes that disagree about which of these is a machine would be two
   * services that disagree about who to charge, and the operator listing one `CF_TRUSTED_PROXIES`
   * value could only ever be right in one of them.
   */
  static isPublic(address) {
    const value = ClientAddress.normalise(address);
    let bytes = ClientAddress.#parse(value);
    if (bytes === null) return false;

    // ::ffff:a.b.c.d arrives through a dual-stack socket and asks the v4 question.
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

    if (bytes.every((byte) => byte === 0)) return false;                 // ::
    if (bytes[15] === 1 && bytes.slice(0, 15).every((b) => b === 0)) return false; // ::1
    if (bytes[0] === 0xff) return false;                                 // ff00::/8 multicast
    if ((bytes[0] & 0xfe) === 0xfc) return false;                        // fc00::/7 unique-local
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return false;   // fe80::/10 link-local
    return true;
  }

  /**
   * What kind of address, for a warning or a diagnostic. Named rather than lumped because each class
   * is a different fix: loopback is a container that lost its route, link-local is a service mesh,
   * private is a NAT or an unlisted load balancer, reserved is something stranger still.
   */
  static classOf(address) {
    const value = ClientAddress.normalise(address);
    if (value === '' || ClientAddress.#parse(value) === null) return 'invalid';
    if (ClientAddress.isPublic(value)) return 'public';

    const bytes = ClientAddress.#parse(value);
    if (bytes.length === 4) {
      const [a, b] = bytes;
      if (a === 127) return 'loopback';
      if (a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31) return 'private';
      if (a === 169 && b === 254) return 'link-local';
      return 'reserved';
    }

    // ::ffff:a.b.c.d arrives through a dual-stack socket; answer the v4 question, not the v6 shape.
    if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
      return ClientAddress.classOf(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
    }
    if (bytes[15] === 1 && bytes.slice(0, 15).every((b) => b === 0)) return 'loopback';
    if ((bytes[0] & 0xfe) === 0xfc) return 'private';
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return 'link-local';
    return 'reserved';
  }

  /** The address never leaves the process: this is what a log line or a payload may carry. */
  static fingerprint(address) {
    const value = ClientAddress.normalise(address);
    if (value === '') return '';
    return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
  }

  /** One octet at a time, v4 and v6, so an operator can name a range instead of a list of hosts. */
  static inCidr(address, cidr) {
    const parts = String(cidr || '').trim().split('/');
    const network = ClientAddress.normalise(parts[0]);
    const bits = Number.parseInt(parts.length > 1 ? parts[1] : '', 10);
    const bytes = ClientAddress.#parse(ClientAddress.normalise(address));
    const base = ClientAddress.#parse(network);
    if (bytes === null || base === null || bytes.length !== base.length) return false;
    if (!Number.isInteger(bits) || bits < 0 || bits > bytes.length * 8) return false;

    const whole = Math.floor(bits / 8);
    for (let i = 0; i < whole; i += 1) if (bytes[i] !== base[i]) return false;
    const remainder = bits % 8;
    if (remainder === 0) return true;
    const mask = (0xff << (8 - remainder)) & 0xff;
    return (bytes[whole] & mask) === (base[whole] & mask);
  }

  /**
   * `CF_TRUSTED_PROXIES` as written: separated by commas or spaces, so a value pasted from a
   * log or typed into an App Setting both read the same. An entry of `*` survives parsing here and
   * is ignored by `isProxyPeer()` — "believe everybody" is "let any script buy a fresh budget", and
   * the refusal belongs at the decision rather than at the reader, so an operator can still see what
   * they asked for in `settings()`. Same split as the PHP side, which the two services must share.
   */
  static parseTrustList(raw) {
    return String(raw || '')
      .split(/[,\s]+/)
      .filter((entry) => entry !== '');
  }

  /** An unknown spelling is the default, not a crash: a typo must not turn a limit off. */
  static normaliseStrategy(strategy) {
    const value = String(strategy || '').trim().toLowerCase();
    return ClientAddress.STRATEGIES.includes(value) ? value : ClientAddress.STRATEGY_WALK;
  }

  /**
   * `CF_IP_HEADERS` as written. A blank box means the default order, not "read no header": a desk that
   * reads no header is finding F11 with the settings panel closed. Order is kept because the order is
   * the answer, and a header listed twice would be walked twice.
   *
   * @returns {string[]}
   */
  static parseHeaderList(raw) {
    const parsed = ClientAddress.normaliseHeaderList(String(raw || '').split(/[,\s]+/));
    return parsed.length > 0
      ? parsed
      : ClientAddress.normaliseHeaderList(ClientAddress.DEFAULT_HEADERS.split(','));
  }

  /**
   * @param {Array<string|null|undefined>} headers
   * @returns {string[]} lower-cased, de-duplicated, blanks dropped, order kept
   */
  static normaliseHeaderList(headers) {
    const seen = [];
    for (const header of Array.isArray(headers) ? headers : []) {
      const name = String(header === null || header === undefined ? '' : header).trim().toLowerCase();
      if (name !== '' && !seen.includes(name)) seen.push(name);
    }
    return seen;
  }

  /**
   * Address to bytes, by hand: node has no inet_pton and this file must not need a dependency.
   *
   * A string that does not parse returns null, and every caller reads that as 'not believed, not
   * public, invalid' — the safe direction. Being strict about v6 spelling costs nothing here: a
   * value this cannot read is a value no throttle should be keyed on either.
   *
   * @returns {number[]|null} 4 or 16 octets
   */
  static #parse(address) {
    const value = ClientAddress.normalise(address);
    if (value === '') return null;
    return value.includes(':') ? ClientAddress.#parseV6(value) : ClientAddress.#parseV4(value);
  }

  static #parseV4(value) {
    const parts = value.split('.');
    if (parts.length !== 4) return null;
    const bytes = [];
    for (const part of parts) {
      // A leading zero is rejected, because PHP's filter rejects it: `010.1.1.1` parses as octal in
      // some libraries and as ten in others, and an address an attacker can spell two ways is an
      // address they can pick a bucket with.
      if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
      const octet = Number(part);
      if (octet > 255) return null;
      bytes.push(octet);
    }
    return bytes;
  }

  /** Groups of 16 bits, with one `::` compression and an optional embedded IPv4 tail. */
  static #parseV6(value) {
    if (!/^[0-9a-f:.]+$/.test(value)) return null;
    const halves = value.split('::');
    if (halves.length > 2) return null;

    const head = ClientAddress.#v6Groups(halves[0]);
    if (head === null) return null;

    if (halves.length === 1) {
      return head.length === 8 ? ClientAddress.#groupsToBytes(head) : null;
    }

    const tail = ClientAddress.#v6Groups(halves[1]);
    if (tail === null) return null;
    const known = head.length + tail.length;
    if (known > 8) return null;
    return ClientAddress.#groupsToBytes([...head, ...new Array(8 - known).fill(0), ...tail]);
  }

  /** @returns {number[]|null} each group as a 16-bit number, null on anything that is not a group */
  static #v6Groups(side) {
    if (side === '') return [];
    if (side.startsWith(':') || side.endsWith(':')) return null;   // a stray single colon
    const out = [];
    for (const part of side.split(':')) {
      if (part === '') return null;
      if (part.includes('.')) {
        const embedded = ClientAddress.#parseV4(part);
        if (embedded === null) return null;
        out.push((embedded[0] << 8) | embedded[1], (embedded[2] << 8) | embedded[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  }

  static #groupsToBytes(groups) {
    const bytes = [];
    for (const group of groups) bytes.push((group >> 8) & 0xff, group & 0xff);
    return bytes;
  }
}

module.exports = ClientAddress;
