'use strict';
const crypto = require('node:crypto');

/** Escape for HTML text and attribute values alike. */
function esc(v) {
  if (v === null || v === undefined) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Tagged template that escapes every interpolation. Use raw() to opt out. */
const RAW = Symbol('raw');
function raw(s) { return { [RAW]: String(s) }; }
function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (v === null || v === undefined || v === false) out += '';
    else if (Array.isArray(v)) out += v.map((x) => (x && x[RAW] !== undefined ? x[RAW] : esc(x))).join('');
    else if (v && v[RAW] !== undefined) out += v[RAW];
    else out += esc(v);
    out += strings[i + 1];
  }
  return raw(out);
}
function htmlToString(v) { return v && v[RAW] !== undefined ? v[RAW] : esc(v); }

function normEmail(s) {
  return String(s === null || s === undefined ? '' : s).trim().toLowerCase();
}

function money(cents) {
  const n = Number(cents) || 0;
  const neg = n < 0;
  const a = Math.abs(Math.round(n));
  const d = String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-$' : '$') + d + '.' + String(a % 100).padStart(2, '0');
}

/** Round half up (half a cent rounds up). */
function roundHalfUp(x) { return Math.floor(x + 0.5); }

function depositCents(feeCents, depositBp) {
  return roundHalfUp((feeCents * depositBp) / 10000);
}

function randomToken(bytes = 32) { return crypto.randomBytes(bytes).toString('hex'); }
function sha256hex(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const dk = crypto.scryptSync(Buffer.from(String(password), 'utf8'), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${dk.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    if (!stored) return false;
    const parts = String(stored).split('$');
    if (parts[0] !== 'scrypt' || parts.length !== 6) return false;
    const N = parseInt(parts[1], 10), r = parseInt(parts[2], 10), p = parseInt(parts[3], 10);
    const salt = Buffer.from(parts[4], 'hex');
    const expect = Buffer.from(parts[5], 'hex');
    const dk = crypto.scryptSync(Buffer.from(String(password), 'utf8'), salt, expect.length, { N, r, p, maxmem: 64 * 1024 * 1024 });
    return crypto.timingSafeEqual(dk, expect);
  } catch { return false; }
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** R2.7: 1..200 chars, no CR/LF. Returns trimmed name or null. */
function validName(v) {
  if (typeof v !== 'string') return null;
  if (/[\r\n]/.test(v)) return null;
  const s = v.trim();
  if (s.length < 1 || s.length > 200) return null;
  return s;
}

function hasLineBreak(v) { return typeof v === 'string' && /[\r\n]/.test(v); }

/** R2.3 open-redirect filter. */
function safeNextPath(v) {
  if (typeof v !== 'string' || v.length === 0) return null;
  if (v[0] !== '/') return null;
  if (v.length > 1 && (v[1] === '/' || v[1] === '\\')) return null;
  for (const ch of v) {
    const c = ch.codePointAt(0);
    if (c < 0x20 || c === 0x7f) return null;
  }
  return v;
}

function nowMs() { return Date.now(); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = {
  esc, html, raw, htmlToString, normEmail, money, roundHalfUp, depositCents,
  randomToken, sha256hex, hashPassword, verifyPassword, safeEqual, validName,
  hasLineBreak, safeNextPath, nowMs, sleep,
};
