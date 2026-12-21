'use strict';
// A tiny HTTP client with a cookie jar, used by the end-to-end tests.

const nodeHttp = require('node:http');

const BASE = process.env.LOTBOOK_BASE || 'http://127.0.0.1:8080';
const MAIL = process.env.LOTBOOK_MAIL || 'http://127.0.0.1:8025';

function request(url, options, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = nodeHttp.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
        );
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

class Client {
  constructor(base) {
    this.base = base || BASE;
    this.cookies = new Map();
  }

  cookieHeader() {
    if (!this.cookies.size) return undefined;
    return Array.from(this.cookies.entries())
      .map(([k, v]) => k + '=' + v)
      .join('; ');
  }

  storeCookies(res) {
    const raw = res.headers['set-cookie'];
    if (!raw) return;
    for (const line of raw) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (/max-age=0/i.test(line) || v === '') this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }

  async raw(method, path, opts) {
    const o = opts || {};
    const headers = Object.assign({}, o.headers || {});
    const cookie = o.noCookie ? undefined : this.cookieHeader();
    if (cookie) headers.Cookie = cookie;
    let body = o.body;
    if (o.form) {
      body = Buffer.from(
        Object.entries(o.form)
          .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v === undefined || v === null ? '' : v))
          .join('&'),
        'utf8'
      );
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = body.length;
    } else if (body) {
      headers['Content-Length'] = body.length;
    }
    const res = await request(this.base + path, { method, headers }, body);
    if (!o.noStore) this.storeCookies(res);
    res.text = res.body.toString('utf8');
    return res;
  }

  get(path, opts) {
    return this.raw('GET', path, opts);
  }

  post(path, opts) {
    return this.raw('POST', path, opts);
  }

  async csrf(path) {
    const res = await this.get(path);
    return csrfFrom(res.text);
  }

  async postForm(path, fields, opts) {
    const o = opts || {};
    let token = o.csrf;
    if (token === undefined) token = await this.csrf(o.csrfFrom || path);
    const form = Object.assign({}, fields);
    if (token !== null) form.csrf_token = token;
    return this.post(path, { form, headers: o.headers });
  }

  async postMultipart(path, fields, file, opts) {
    const o = opts || {};
    let token = o.csrf;
    if (token === undefined) token = await this.csrf(o.csrfFrom || path);
    const boundary = '----lotbooktest' + Math.random().toString(16).slice(2);
    const parts = [];
    const all = Object.assign({}, fields);
    if (token !== null) all.csrf_token = token;
    for (const [k, v] of Object.entries(all)) {
      parts.push(
        Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + v + '\r\n', 'utf8')
      );
    }
    if (file) {
      parts.push(
        Buffer.from(
          '--' + boundary + '\r\nContent-Disposition: form-data; name="' + (file.field || 'file') +
            '"; filename="' + file.filename + '"\r\nContent-Type: text/csv\r\n\r\n',
          'utf8'
        )
      );
      parts.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8'));
      parts.push(Buffer.from('\r\n', 'utf8'));
    }
    parts.push(Buffer.from('--' + boundary + '--\r\n', 'utf8'));
    const body = Buffer.concat(parts);
    return this.post(path, {
      body,
      headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
    });
  }
}

function csrfFrom(html) {
  const m = /name="csrf_token" value="([^"]*)" data-csrf/.exec(html);
  return m ? m[1] : null;
}

async function mailMessages() {
  const res = await request(MAIL + '/api/v1/messages', { method: 'GET' });
  return JSON.parse(res.body.toString('utf8'));
}

async function mailMessage(id) {
  const res = await request(MAIL + '/api/v1/message/' + id, { method: 'GET' });
  return JSON.parse(res.body.toString('utf8'));
}

async function latestMailTo(address, since) {
  const list = await mailMessages();
  const want = String(address).trim().toLowerCase();
  for (const m of list.messages) {
    if (since && m.ID === since) break;
    const to = (m.To || []).map((t) => String(t.Address).trim().toLowerCase());
    if (to.includes(want)) return m;
  }
  return null;
}

module.exports = { Client, csrfFrom, mailMessages, mailMessage, latestMailTo, BASE, MAIL, request };
