'use strict';
/* HTTP client for the gateway-routed AccoFinder dev hosts: one port-80 listener, routed by Host header. */
const http = require('http');

const HOST = '127.0.0.1';
const PORT = 80;

function request({ host, method = 'GET', path: p, body, form, cookie, csrf, headers: extra = {}, allowRedirect = false }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8')
      : form !== undefined ? Buffer.from(new URLSearchParams(form).toString(), 'utf8') : null;
    const headers = { ...extra, host, accept: 'text/html, application/json' };
    if (payload) {
      headers['content-type'] = body !== undefined ? 'application/json' : 'application/x-www-form-urlencoded';
      headers['content-length'] = String(payload.length);
    }
    if (cookie) headers.cookie = cookie;
    if (method !== 'GET' && csrf) headers['x-requested-with'] = 'fetch';
    if (allowRedirect) headers.redirect = 'manual';
    const req = http.request({ host: HOST, port: PORT, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({
        status: res.statusCode,
        text: Buffer.concat(chunks).toString('utf8'),
        headers: res.headers,
        cookie: (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; '),
      }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const SESSION = /\b(cf_session=[^;]+)/;

/** One-file multipart POST — the photo endpoints read a real file, not a JSON stand-in. */
function sendFile({ host, path: p, cookie, fieldName = 'photos', filename = 'proof.png', mime = 'image/png', bytes }) {
  return new Promise((resolve, reject) => {
    const boundary = `----accofinderproof${Date.now()}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
      'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const payload = Buffer.concat([head, bytes, tail]);
    const headers = {
      host, accept: 'application/json', 'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(payload.length), 'x-requested-with': 'fetch',
    };
    if (cookie) headers.cookie = cookie;
    const req = http.request({ host: HOST, port: PORT, path: p, method: 'POST', headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/** Sign in through services/account and return just the cf_session pair. */
async function signIn(email, password) {
  const res = await request({
    host: 'account.accofinder.localhost', method: 'POST', path: '/api/login', body: { email, password }, csrf: true,
  });
  const hit = SESSION.exec(`${res.cookie} `);
  if (!hit) throw new Error(`login failed for ${email}: ${res.status} ${res.text.slice(0, 160)}`);
  return hit[1].trim();
}

let pass = 0;
let fail = 0;
function check(label, condition, detail = '') {
  if (condition) { pass += 1; console.log(`  ok   ${label}${detail ? ' — ' + detail : ''}`); }
  else { fail += 1; console.log(`  FAIL ${label}${detail ? ' — ' + detail : ''}`); }
  return condition;
}

function cookieOf(res) {
  const hit = SESSION.exec(res.cookie || '');
  return hit ? hit[0] : '';
}

module.exports = { request, sendFile, signIn, check, cookieOf, counts: () => ({ pass, fail }) };
