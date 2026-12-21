'use strict';
const http = require('node:http');
const { URL } = require('node:url');
const crypto = require('node:crypto');
const config = require('./config');
const { pool } = require('./db');
const { sha256hex, randomToken } = require('./util');

const SESSION_COOKIE = 'hv_session';
const CSRF_COOKIE = 'hv_csrf';
const MAX_BODY = 1024 * 1024;

class HttpError extends Error {
  constructor(status, message, opts = {}) {
    super(message);
    this.status = status;
    this.publicMessage = message;
    this.opts = opts;
  }
}

function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && !(k in out)) {
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  }
  return out;
}

class Params {
  constructor() { this.map = Object.create(null); }
  static fromSearch(sp) {
    const p = new Params();
    for (const [k, v] of sp.entries()) {
      if (!(k in p.map)) p.map[k] = [];
      p.map[k].push(v);
    }
    return p;
  }
  get(name) {
    const v = this.map[name];
    return v === undefined ? null : v[0];
  }
  str(name) {
    const v = this.get(name);
    return v === null || v === undefined ? '' : String(v);
  }
  getAll(name) { return this.map[name] || []; }
  has(name) { return name in this.map; }
  int(name) {
    const v = this.get(name);
    if (v === null || v === undefined || !/^-?\d+$/.test(String(v).trim())) return null;
    const n = parseInt(String(v).trim(), 10);
    return Number.isSafeInteger(n) ? n : null;
  }
}

class Ctx {
  constructor(req, res) {
    this.req = req;
    this.res = res;
    this.method = req.method;
    this.now = Date.now();
    const host = req.headers.host || '127.0.0.1';
    this.url = new URL(req.url, `http://${host}`);
    // Routing works on the raw path; each captured parameter is decoded on its own,
    // so an encoded slash inside an id or a token cannot change which route matches.
    this.path = this.url.pathname;
    this.query = Params.fromSearch(this.url.searchParams);
    this.cookies = parseCookies(req.headers.cookie);
    this.body = new Params();
    this.rawBody = Buffer.alloc(0);
    this.user = null;
    this.session = null;
    this.clinician = null;
    this.csrf = null;
    this.params = {};
    this.setCookies = [];
    this.finished = false;
  }

  setCookie(name, value, opts = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`];
    parts.push(`Path=${opts.path || '/'}`);
    if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
    if (opts.expires) parts.push(`Expires=${opts.expires.toUTCString()}`);
    if (opts.httpOnly !== false) parts.push('HttpOnly');
    parts.push(`SameSite=${opts.sameSite || 'Lax'}`);
    if (opts.secure) parts.push('Secure');
    this.setCookies.push(parts.join('; '));
  }

  clearCookie(name) {
    this.setCookies.push(`${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
  }

  _baseHeaders(extra = {}) {
    const h = Object.assign({
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; img-src 'self' data:",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    }, extra);
    if (this.setCookies.length) h['Set-Cookie'] = this.setCookies;
    return h;
  }

  send(status, contentType, body, extraHeaders = {}) {
    if (this.finished) return;
    this.finished = true;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const headers = this._baseHeaders(Object.assign({
      'Content-Type': contentType,
      'Content-Length': buf.length,
    }, extraHeaders));
    this.res.writeHead(status, headers);
    if (this.method === 'HEAD') this.res.end();
    else this.res.end(buf);
  }

  html(status, body) { this.send(status, 'text/html; charset=utf-8', body); }
  json(status, obj) { this.send(status, 'application/json; charset=utf-8', JSON.stringify(obj)); }
  text(status, body) { this.send(status, 'text/plain; charset=utf-8', body); }
  redirect(status, location) {
    this.send(status, 'text/html; charset=utf-8',
      '<!doctype html><meta charset="utf-8"><title>Redirecting</title><p>Redirecting.</p>',
      { Location: location });
  }
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseBody(ctx) {
  const ct = String(ctx.req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const text = ctx.rawBody.toString('utf8');
  if (ct === 'application/x-www-form-urlencoded') {
    ctx.body = Params.fromSearch(new URLSearchParams(text));
  } else if (ct === 'application/json') {
    try {
      const obj = JSON.parse(text);
      const p = new Params();
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) {
          if (v === null || v === undefined) continue;
          p.map[k] = Array.isArray(v) ? v.map(String) : [typeof v === 'object' ? JSON.stringify(v) : String(v)];
        }
      }
      ctx.body = p;
    } catch { ctx.body = new Params(); }
  } else if (ct === 'multipart/form-data') {
    ctx.body = parseMultipart(ctx);
  }
}

function parseMultipart(ctx) {
  const p = new Params();
  const ctHeader = String(ctx.req.headers['content-type'] || '');
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctHeader);
  if (!m) return p;
  const boundary = '--' + (m[1] || m[2]).trim();
  const parts = ctx.rawBody.toString('binary').split(boundary);
  for (const part of parts) {
    const idx = part.indexOf('\r\n\r\n');
    if (idx < 0) continue;
    const head = part.slice(0, idx);
    let value = part.slice(idx + 4);
    if (value.endsWith('\r\n')) value = value.slice(0, -2);
    const nm = /name="([^"]*)"/i.exec(head);
    if (!nm) continue;
    const name = nm[1];
    if (!(name in p.map)) p.map[name] = [];
    p.map[name].push(Buffer.from(value, 'binary').toString('utf8'));
  }
  return p;
}

// ---------- sessions ----------

async function loadSession(ctx) {
  const sid = ctx.cookies[SESSION_COOKIE];
  if (sid) {
    const r = await pool.query(
      `SELECT s.id_hash, s.csrf_token, u.id, u.email, u.full_name, u.role, u.clinic_id, u.active
         FROM app_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id_hash = $1`, [sha256hex(sid)]);
    const row = r.rows[0];
    if (row && row.active) {
      ctx.user = {
        id: row.id, email: row.email, full_name: row.full_name, role: row.role, clinic_id: row.clinic_id,
      };
      ctx.session = { idHash: row.id_hash, csrf: row.csrf_token };
      ctx.csrf = row.csrf_token;
      if (row.role === 'clinician') {
        const c = await pool.query('SELECT id, clinic_id, max_per_day, active FROM clinicians WHERE user_id=$1::int', [row.id]);
        ctx.clinician = c.rows[0] || null;
      }
      return;
    }
    if (row && !row.active) {
      await pool.query('DELETE FROM app_sessions WHERE id_hash=$1', [sha256hex(sid)]);
    }
    ctx.clearCookie(SESSION_COOKIE);
  }
  // anonymous CSRF token (double submit)
  let t = ctx.cookies[CSRF_COOKIE];
  if (!t || !/^[0-9a-f]{32,128}$/.test(t)) {
    t = randomToken(24);
    ctx.setCookie(CSRF_COOKIE, t, { maxAge: 7200 });
  }
  ctx.csrf = t;
}

async function startSession(ctx, userId) {
  const sid = randomToken(32);
  const csrf = randomToken(24);
  await pool.query(
    'INSERT INTO app_sessions(id_hash, user_id, csrf_token) VALUES ($1,$2::int,$3)',
    [sha256hex(sid), userId, csrf]);
  ctx.setCookie(SESSION_COOKIE, sid, { maxAge: 60 * 60 * 24 * 14 });
  ctx.csrf = csrf;
  return sid;
}

async function endSession(ctx) {
  const sid = ctx.cookies[SESSION_COOKIE];
  if (sid) await pool.query('DELETE FROM app_sessions WHERE id_hash=$1', [sha256hex(sid)]);
  ctx.clearCookie(SESSION_COOKIE);
  ctx.user = null;
  ctx.session = null;
}

async function endAllSessions(userId) {
  await pool.query('DELETE FROM app_sessions WHERE user_id=$1::int', [userId]);
}

function checkCsrf(ctx) {
  const supplied = ctx.body.get('csrf_token') || ctx.body.get('_csrf')
    || ctx.req.headers['x-csrf-token'] || '';
  if (ctx.user && ctx.session) {
    const a = Buffer.from(String(supplied || ''), 'utf8');
    const b = Buffer.from(String(ctx.session.csrf), 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new HttpError(403, 'This form has expired or was not sent from this site. Please reload the page and try again.');
    }
    return;
  }
  // Anonymous forms: accept a matching double-submit token; a missing token is
  // tolerated so that non-browser clients can still sign in or register.
  const cookie = ctx.cookies[CSRF_COOKIE];
  if (supplied && cookie && String(supplied) !== String(cookie)) {
    throw new HttpError(403, 'This form has expired. Please reload the page and try again.');
  }
}

// ---------- router ----------

class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler, opts = {}) {
    const names = [];
    const rx = new RegExp('^' + pattern.replace(/:[A-Za-z_]+/g, (m) => {
      names.push(m.slice(1));
      return '([^/]+)';
    }) + '$');
    this.routes.push({ method, rx, names, handler, opts });
  }
  get(p, h, o) { this.add('GET', p, h, o); }
  post(p, h, o) { this.add('POST', p, h, o); }
  match(method, path) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.rx.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) continue;
      const params = {};
      r.names.forEach((n, i) => { params[n] = decodeURIComponentSafe(m[i + 1]); });
      return { route: r, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
}

module.exports = {
  Ctx, Params, Router, HttpError, readBody, parseBody, loadSession, startSession,
  endSession, endAllSessions, checkCsrf, SESSION_COOKIE, CSRF_COOKIE, http, config,
};
