'use strict';
const net = require('net');
const tls = require('tls');

/**
 * SmtpResponse — one (possibly multi-line) reply from the server.
 * RFC 5321: continuation lines are `NNN-text`, the last is `NNN text`.
 */
class SmtpResponse {
  constructor(code, lines) {
    this.code = code;
    this.lines = lines;
  }

  get text() { return this.lines.join(' '); }

  get ok() { return this.code >= 200 && this.code < 400; }
}

/**
 * SmtpClient — the bare RFC-5321 dialogue the SmtpMail adapter speaks, written on
 * node:net/node:tls because this service ships no third-party mail dependency
 * (npm deps are limited to express/pg/ejs/cookie-parser, docs/CONVENTIONS.md).
 *
 * Bounded by `timeoutMs` on connect AND on every reply, so a silent provider becomes
 * a rejected promise rather than a hung request (docs/ARCHITECTURE.md §9.2). It
 * speaks STARTTLS + AUTH LOGIN, which is what every transactional relay (Mailgun,
 * SES, Zoho, Postmark) offers on port 587.
 */
class SmtpClient {
  static EOL = '\r\n';

  constructor({ host, port = 587, secure = false, user = '', password = '', timeoutMs = 5000, logger = null, name = 'accofinder' } = {}) {
    this.host = host;
    this.port = Number(port) || 25;
    this.secure = secure === true;
    this.user = user;
    this.password = password;
    this.timeoutMs = Number(timeoutMs) || 5000;
    this.logger = logger;
    this.name = name;
  }

  // ------------------------------------------------------------- socket plumbing

  #attach(socket) {
    socket.setNoDelay(true);
    socket.setTimeout(this.timeoutMs);
    return new Promise((resolve, reject) => {
      const fail = (err) => { cleanup(); reject(err); };
      const onReady = () => { cleanup(); resolve(socket); };
      const cleanup = () => {
        socket.removeListener('connect', onReady);
        socket.removeListener('secureConnect', onReady);
        socket.removeListener('error', fail);
      };
      socket.once(this.secure ? 'secureConnect' : 'connect', onReady);
      socket.once('error', fail);
    });
  }

  #connect() {
    const options = { host: this.host, port: this.port, servername: this.host, timeout: this.timeoutMs };
    const socket = this.secure ? tls.connect(options) : net.connect(options);
    socket.setTimeout(this.timeoutMs);
    return this.#attach(socket).catch((err) => {
      socket.destroy();
      throw err;
    });
  }

  /** Upgrade a plaintext connection to TLS in place (STARTTLS), then restart EHLO. */
  #upgrade(socket) {
    return new Promise((resolve, reject) => {
      const plain = tls.connect({
        socket,
        servername: this.host,
        rejectUnauthorized: true,
        timeout: this.timeoutMs,
      });
      plain.setTimeout(this.timeoutMs);
      plain.once('secureConnect', () => {
        plain.setNoDelay(true);
        this.secure = true;
        resolve(plain);
      });
      plain.once('error', (err) => reject(err));
    });
  }

  /** Read until the server finishes a reply (a complete `NNN ` terminal line). */
  #read(socket) {
    return new Promise((resolve, reject) => {
      let buf = '';
      const cleanup = () => {
        socket.removeListener('data', onData);
        socket.removeListener('error', onError);
        socket.removeListener('close', onClose);
        socket.removeListener('timeout', onTimeout);
      };
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const reply = SmtpClient.parseReply(buf);
        if (reply) { cleanup(); resolve(reply); }
      };
      const onError = (err) => { cleanup(); reject(err); };
      const onClose = () => { cleanup(); reject(new Error('smtp connection closed mid-reply')); };
      const onTimeout = () => { cleanup(); reject(new Error(`smtp timeout after ${this.timeoutMs}ms`)); };
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.once('timeout', onTimeout);
    });
  }

  static parseReply(buf) {
    if (!buf.endsWith(SmtpClient.EOL)) return null;
    const lines = buf.slice(0, -2).split(SmtpClient.EOL);
    if (!lines.length) return null;
    for (let i = 0; i < lines.length - 1; i += 1) {
      if (!/^\d{3}-/.test(lines[i])) return null; // a mid-conversation DATA body line
    }
    const match = /^(\d{3})[ -]/.exec(lines[lines.length - 1]);
    if (!match) return null;
    return new SmtpResponse(Number(match[1]), lines.map((l) => l.replace(/^\d{3}[- ]/, '')));
  }

  #write(socket, line) {
    return new Promise((resolve, reject) => {
      socket.write(line, (err) => (err ? reject(err) : resolve()));
    });
  }

  async #cmd(socket, line) {
    if (this.logger && process.env.CF_SMTP_DEBUG === '1') {
      this.logger.debug(`smtp → ${line.split(SmtpClient.EOL)[0].slice(0, 120)}`);
    }
    await this.#write(socket, line);
    const reply = await this.#read(socket);
    if (this.logger && process.env.CF_SMTP_DEBUG === '1') this.logger.debug(`smtp ← ${reply.code} ${reply.text.slice(0, 160)}`);
    return reply;
  }

  static capability(lines) {
    return lines.join(' ').toUpperCase();
  }

  /** RFC 5321 §4.5.2: a body line starting with "." needs a second one. */
  static stuff(raw) {
    return String(raw).split(/\r?\n/).map((l) => (l.startsWith('.') ? `.${l}` : l)).join(SmtpClient.EOL);
  }

  // ------------------------------------------------------------------ delivery

  /**
   * @param {{to:string, from:string, raw:string}} parts
   * @returns {Promise<{ok:boolean, code:number|string, error:string|null, provider_ref:string|null}>}
   */
  async deliver({ to, from, raw }) {
    let socket = null;
    try {
      socket = await this.#connect();
      const greeting = await this.#read(socket);
      if (!greeting.ok) throw new Error(`greeting ${greeting.code}: ${greeting.text}`);

      let ehlo = await this.#cmd(socket, `EHLO ${this.name}${SmtpClient.EOL}`);
      if (!ehlo.ok) ehlo = await this.#cmd(socket, `HELO ${this.name}${SmtpClient.EOL}`);
      if (!ehlo.ok) throw new Error(`EHLO rejected (${ehlo.code})`);

      let caps = SmtpClient.capability(ehlo.lines);
      if (!this.secure && caps.includes('STARTTLS')) {
        const start = await this.#cmd(socket, `STARTTLS${SmtpClient.EOL}`);
        if (!start.ok) throw new Error(`STARTTLS refused (${start.code})`);
        socket = await this.#upgrade(socket);
        ehlo = await this.#cmd(socket, `EHLO ${this.name}${SmtpClient.EOL}`);
        if (!ehlo.ok) throw new Error(`EHLO after STARTTLS rejected (${ehlo.code})`);
        caps = SmtpClient.capability(ehlo.lines);
      }

      if (this.user && caps.includes('AUTH') && !this.secure) {
        // Never send credentials over a connection that could not be upgraded.
        throw new Error('server offers no STARTTLS but credentials are configured — refusing to send them');
      }
      if (this.user && caps.includes('AUTH')) {
        const login = await this.#cmd(socket, `AUTH LOGIN${SmtpClient.EOL}`);
        if (!login.ok) throw new Error(`AUTH LOGIN refused (${login.code}: ${login.text})`);
        const userReply = await this.#cmd(socket, `${Buffer.from(this.user, 'utf8').toString('base64')}${SmtpClient.EOL}`);
        if (!userReply.ok) throw new Error(`AUTH rejected the username (${userReply.code})`);
        const passReply = await this.#cmd(socket, `${Buffer.from(this.password, 'utf8').toString('base64')}${SmtpClient.EOL}`);
        if (!passReply.ok) throw new Error(`AUTH rejected the password (${passReply.code})`);
      }

      const mailFrom = await this.#cmd(socket, `MAIL FROM:<${from}>${SmtpClient.EOL}`);
      if (!mailFrom.ok) throw new Error(`MAIL FROM rejected (${mailFrom.code}: ${mailFrom.text})`);
      const rcpt = await this.#cmd(socket, `RCPT TO:<${to}>${SmtpClient.EOL}`);
      if (!rcpt.ok) throw new Error(`RCPT TO rejected (${rcpt.code}: ${rcpt.text})`);

      const data = await this.#cmd(socket, `DATA${SmtpClient.EOL}`);
      if (data.code !== 354) throw new Error(`DATA refused (${data.code}: ${data.text})`);
      const body = await this.#cmd(socket, `${SmtpClient.stuff(raw)}${SmtpClient.EOL}.${SmtpClient.EOL}`);
      if (!body.ok) throw new Error(`server refused the message (${body.code}: ${body.text})`);

      // Message-ID lives in the headers we composed; keep it as the receipt handle.
      const messageId = SmtpClient.headerValue(raw, 'Message-ID') || `smtp-${Date.now()}@${this.host}`;
      await this.#cmd(socket, `QUIT${SmtpClient.EOL}`).catch(() => {});
      return { ok: true, code: body.code, error: null, provider_ref: messageId };
    } catch (err) {
      if (this.logger) this.logger.warn(`smtp delivery to=${to} failed: ${err.message}`);
      return {
        ok: false,
        code: err && err.code ? String(err.code) : 'error',
        error: (err && err.message) || 'smtp failure',
        provider_ref: null,
      };
    } finally {
      if (socket && !socket.destroyed) socket.end();
    }
  }

  static headerValue(raw, header) {
    const match = new RegExp(`^${header}:\\s*(.+)$`, 'im').exec(String(raw || ''));
    return match ? match[1].trim() : null;
  }
}

module.exports = { SmtpClient, SmtpResponse };
