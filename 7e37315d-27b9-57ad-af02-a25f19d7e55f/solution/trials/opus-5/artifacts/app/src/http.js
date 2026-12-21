'use strict';
const crypto = require('crypto');
const { layout, esc } = require('./html');
const config = require('./config');

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

// ---------------------------------------------------------------------------
// Body parsing
// ---------------------------------------------------------------------------

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      fn(arg);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > (limit || MAX_BODY_BYTES)) {
        const err = new Error('request body too large');
        err.statusCode = 413;
        req.destroy();
        finish(reject, err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks)));
    req.on('error', (err) => finish(reject, err));
    req.on('aborted', () => finish(reject, new Error('request aborted')));
  });
}

/** Parse application/x-www-form-urlencoded keeping repeated values. */
function parseForm(text) {
  const params = new URLSearchParams(text);
  const single = Object.create(null);
  const multi = Object.create(null);
  for (const [k, v] of params) {
    if (!(k in single)) single[k] = v;
    (multi[k] = multi[k] || []).push(v);
  }
  return { single, multi };
}

function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch (err) {
      out[k] = v;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Flash messages: a short-lived signed cookie
// ---------------------------------------------------------------------------

function flashSecret() {
  return config.ticketSigningKey || 'seatwise-flash';
}

function packFlash(messages) {
  const payload = Buffer.from(JSON.stringify(messages), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', flashSecret()).update(payload).digest('base64url').slice(0, 24);
  return `${payload}.${sig}`;
}

function unpackFlash(value) {
  if (!value || typeof value !== 'string') return [];
  const i = value.lastIndexOf('.');
  if (i < 0) return [];
  const payload = value.slice(0, i);
  const sig = value.slice(i + 1);
  const expected = crypto.createHmac('sha256', flashSecret()).update(payload).digest('base64url').slice(0, 24);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return [];
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Array.isArray(parsed) ? parsed.slice(0, 8) : [];
  } catch (err) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

class Context {
  constructor(req, res, url) {
    this.req = req;
    this.res = res;
    this.method = req.method.toUpperCase();
    this.url = url;
    this.path = url.pathname;
    this.query = url.searchParams;
    this.params = {};
    this.cookies = parseCookies(req.headers.cookie);
    this.rawBody = null;
    this.form = Object.create(null);
    this.formMulti = Object.create(null);
    this.json = null;
    this.session = null;
    this.user = null;
    this.csrfToken = '';
    this.flashes = unpackFlash(this.cookies.sw_flash);
    this.outFlashes = [];
    this.headersSet = {};
    this.cookieHeaders = [];
    this.finished = false;
    if (this.flashes.length) {
      this.setCookie('sw_flash', '', { maxAge: 0 });
    }
  }

  header(name) {
    const v = this.req.headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  }

  setHeader(name, value) {
    this.headersSet[name] = value;
  }

  setCookie(name, value, opts) {
    const o = opts || {};
    let s = `${name}=${encodeURIComponent(value)}`;
    s += `; Path=${o.path || '/'}`;
    s += '; HttpOnly';
    s += `; SameSite=${o.sameSite || 'Lax'}`;
    if (o.maxAge !== undefined) s += `; Max-Age=${o.maxAge}`;
    if (o.secure) s += '; Secure';
    this.cookieHeaders.push(s);
  }

  /** Queue a message shown on the page the browser lands on next. */
  flash(text, kind) {
    this.outFlashes.push({ text: String(text), kind: kind || 'info' });
  }

  _commitFlashes() {
    if (this.outFlashes.length) {
      this.setCookie('sw_flash', packFlash(this.outFlashes), { maxAge: 30 });
      this.outFlashes = [];
    }
  }

  _baseHeaders(contentType) {
    const headers = Object.assign({
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'none'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    }, this.headersSet);
    return headers;
  }

  send(status, contentType, body) {
    if (this.finished) return;
    this.finished = true;
    this._commitFlashes();
    const headers = this._baseHeaders(contentType);
    if (this.cookieHeaders.length) headers['Set-Cookie'] = this.cookieHeaders;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body === undefined ? '' : body), 'utf8');
    headers['Content-Length'] = buf.length;
    this.res.writeHead(status, headers);
    if (this.method === 'HEAD') this.res.end();
    else this.res.end(buf);
  }

  sendHtml(status, body) {
    this.send(status, 'text/html; charset=utf-8', body);
  }

  sendJson(status, obj) {
    this.send(status, 'application/json; charset=utf-8', JSON.stringify(obj));
  }

  sendText(status, text) {
    this.send(status, 'text/plain; charset=utf-8', text);
  }

  page(status, title, body, extra) {
    const flashes = this.flashes.concat((extra && extra.flash) || []);
    this.sendHtml(status, layout({
      title,
      body,
      user: this.user ? Object.assign({}, this.user, { csrfToken: this.csrfToken }) : null,
      flash: flashes,
    }));
  }

  redirect(location, status) {
    if (this.finished) return;
    this.finished = true;
    this._commitFlashes();
    const headers = this._baseHeaders('text/html; charset=utf-8');
    headers.Location = location;
    if (this.cookieHeaders.length) headers['Set-Cookie'] = this.cookieHeaders;
    const body = Buffer.from(`<!doctype html><meta charset="utf-8"><p>Moved to <a href="${esc(location)}">${esc(location)}</a>.</p>`, 'utf8');
    headers['Content-Length'] = body.length;
    this.res.writeHead(status || 303, headers);
    this.res.end(this.method === 'HEAD' ? undefined : body);
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler, options) {
    const keys = [];
    const regexSource = '^' + pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => {
        keys.push(name);
        return '([^/]+)';
      }) + '$';
    this.routes.push({
      method,
      regex: new RegExp(regexSource),
      keys,
      handler,
      options: options || {},
    });
  }

  get(p, h, o) { this.add('GET', p, h, o); }
  post(p, h, o) { this.add('POST', p, h, o); }

  match(method, path) {
    let pathExists = false;
    for (const route of this.routes) {
      const m = route.regex.exec(path);
      if (!m) continue;
      pathExists = true;
      if (route.method !== method && !(route.method === 'GET' && method === 'HEAD')) continue;
      const params = {};
      route.keys.forEach((k, i) => {
        try {
          params[k] = decodeURIComponent(m[i + 1]);
        } catch (err) {
          params[k] = m[i + 1];
        }
      });
      return { route, params };
    }
    return pathExists ? { methodMismatch: true } : null;
  }
}

module.exports = { Context, Router, readBody, parseForm, parseCookies, MAX_BODY_BYTES };
