'use strict';
// Minimal HTTP client with a cookie jar, used by the test scripts.
const http = require('http');
const { URL } = require('url');

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:8080';

class Client {
  constructor() { this.cookies = new Map(); }
  cookieHeader() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  store(setCookie) {
    for (const line of setCookie || []) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (/Max-Age=0/i.test(line)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }
  request(method, path, body, headers) {
    const url = new URL(path.startsWith('http') ? path : BASE + path);
    const payload = body === undefined || body === null ? null
      : (typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body)));
    const h = Object.assign({}, headers || {});
    if (this.cookies.size) h.Cookie = this.cookieHeader();
    if (payload) {
      h['Content-Type'] = h['Content-Type']
        || (typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json');
      h['Content-Length'] = payload.length;
    }
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers: h,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          this.store(res.headers['set-cookie']);
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (e) { /* not json */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
  get(path, headers) { return this.request('GET', path, null, headers); }
  post(path, form, headers) {
    const body = typeof form === 'string' ? form
      : new URLSearchParams(form).toString();
    return this.request('POST', path, body, headers);
  }
  async follow(res, max) {
    let r = res;
    let n = 0;
    while (r.status >= 300 && r.status < 400 && r.headers.location && n < (max || 5)) {
      r = await this.get(r.headers.location);
      n++;
    }
    return r;
  }
}

function csrfOf(html) {
  const m = /<input[^>]*data-csrf[^>]*>/i.exec(html);
  if (!m) return null;
  const v = /value="([^"]*)"/i.exec(m[0]);
  return v ? v[1] : null;
}

function attr(html, selectorAttr) {
  const re = new RegExp(`${selectorAttr}="([^"]*)"`);
  const m = re.exec(html);
  return m ? m[1] : null;
}

function allAttr(html, name) {
  const re = new RegExp(`${name}="([^"]*)"`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

/** Elements (outer html) carrying a given attribute value. */
function elementsWith(html, name, value) {
  const re = new RegExp(`<([a-z]+)([^>]*${name}="${value}"[^>]*)>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(html))) out.push(m[0]);
  return out;
}

let failures = 0;
let checks = 0;
function check(label, cond, extra) {
  checks++;
  if (cond) {
    process.stdout.write(`  ok  ${label}\n`);
  } else {
    failures++;
    process.stdout.write(`FAIL  ${label}${extra ? ' :: ' + extra : ''}\n`);
  }
}
function summary(name) {
  process.stdout.write(`\n${name}: ${checks - failures}/${checks} checks passed\n`);
  if (failures) process.exitCode = 1;
}

module.exports = { Client, BASE, csrfOf, attr, allAttr, elementsWith, check, summary };
