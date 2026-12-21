'use strict';
const crypto = require('crypto');
const config = require('./config');

// ---------------------------------------------------------------------------
// Password / device-key hashing (salted scrypt)
// ---------------------------------------------------------------------------

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const SCRYPT_FAST = { N: 8192, r: 8, p: 1, keylen: 32 };

function scryptHash(secret, params) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(secret), salt, params.keylen, {
    N: params.N, r: params.r, p: params.p, maxmem: 256 * 1024 * 1024,
  });
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

function scryptVerify(secret, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = parseInt(parts[1], 10);
  const r = parseInt(parts[2], 10);
  const p = parseInt(parts[3], 10);
  if (!N || !r || !p || N > 1 << 20) return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[4], 'base64url');
    expected = Buffer.from(parts[5], 'base64url');
  } catch (err) {
    return false;
  }
  let actual;
  try {
    actual = crypto.scryptSync(String(secret), salt, expected.length, {
      N, r, p, maxmem: 256 * 1024 * 1024,
    });
  } catch (err) {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const hashPassword = (pw) => scryptHash(pw, SCRYPT);
const verifyPassword = (pw, stored) => scryptVerify(pw, stored);
const hashDeviceKey = (k) => scryptHash(k, SCRYPT_FAST);
const verifyDeviceKey = (k, stored) => scryptVerify(k, stored);

// ---------------------------------------------------------------------------
// Opaque tokens stored as digests
// ---------------------------------------------------------------------------

function randomToken(bytes) {
  return crypto.randomBytes(bytes || 32).toString('base64url');
}

function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

const hashToken = sha256hex;

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// CSRF: derived from the session, never stored
// ---------------------------------------------------------------------------

function csrfFor(sessionTokenHash) {
  if (!sessionTokenHash) return '';
  return crypto.createHmac('sha256', config.ticketSigningKey || 'seatwise')
    .update('csrf:' + sessionTokenHash).digest('base64url');
}

function csrfValid(sessionTokenHash, presented) {
  if (!sessionTokenHash || !presented) return false;
  return safeEqual(csrfFor(sessionTokenHash), presented);
}

// ---------------------------------------------------------------------------
// QR tokens (R12.1): signed with TICKET_SIGNING_KEY, never stored
// ---------------------------------------------------------------------------

function ticketTokenSignature(ticketId, version) {
  return crypto.createHmac('sha256', config.ticketSigningKey || '')
    .update(`ticket:${ticketId}:${version}`).digest('base64url').slice(0, 32);
}

function makeTicketToken(ticketId, version) {
  return `SWT1.${ticketId}.${version}.${ticketTokenSignature(ticketId, version)}`;
}

/** @returns {{ticketId:number, version:number}|null} */
function parseTicketToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'SWT1') return null;
  if (!/^\d{1,18}$/.test(parts[1]) || !/^\d{1,9}$/.test(parts[2])) return null;
  const ticketId = Number(parts[1]);
  const version = Number(parts[2]);
  if (!Number.isSafeInteger(ticketId) || !Number.isSafeInteger(version)) return null;
  if (!safeEqual(ticketTokenSignature(ticketId, version), parts[3])) return null;
  return { ticketId, version };
}

module.exports = {
  hashPassword,
  verifyPassword,
  hashDeviceKey,
  verifyDeviceKey,
  randomToken,
  hashToken,
  sha256hex,
  safeEqual,
  csrfFor,
  csrfValid,
  makeTicketToken,
  parseTicketToken,
};
