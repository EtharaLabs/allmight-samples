'use strict';

// The whitespace characters trimmed from addresses, matching the SQL
// expression used by the indexes (see schema.js).
const TRIM_RE = /^[ \t\r\n\f]+|[ \t\r\n\f]+$/g;

/** SQL fragment normalising an email column the same way normEmail does. */
function emailNormSql(expr) {
  return `lower(btrim(${expr}, E' \\t\\r\\n\\f'))`;
}

function normEmail(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(TRIM_RE, '').toLowerCase();
}

function trimEmail(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(TRIM_RE, '');
}

const EMAIL_RE = /^[^\s@<>,;:"\\[\]()]+@[^\s@<>,;:"\\[\]()]+\.?[^\s@<>,;:"\\[\]()]*$/;

function isValidEmail(value) {
  const e = trimEmail(value);
  if (!e || e.length > 254) return false;
  if (/[\x00-\x1f\x7f]/.test(e)) return false;
  if (!EMAIL_RE.test(e)) return false;
  const at = e.indexOf('@');
  if (at <= 0 || at === e.length - 1) return false;
  if (e.indexOf('@', at + 1) !== -1) return false;
  return true;
}

function codePointLength(s) {
  let n = 0;
  for (const _ of String(s)) n++;
  return n;
}

function hasControlChars(s) {
  return /[\u0000-\u001f]/.test(String(s));
}

/** R2.2: 1 to 100 characters, nothing below U+0020. */
function isValidName(value) {
  if (typeof value !== 'string') return false;
  if (hasControlChars(value)) return false;
  const n = codePointLength(value);
  return n >= 1 && n <= 100;
}

function isValidFreeText(value, min, max) {
  if (typeof value !== 'string') return false;
  if (hasControlChars(value)) return false;
  const n = codePointLength(value);
  return n >= min && n <= max;
}

/** Promo / presale codes: 4-20 of A-Z0-9, stored in capitals. */
function normPromoCode(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim().toUpperCase();
}

function isValidPromoCode(value) {
  return /^[A-Z0-9]{4,20}$/.test(value);
}

function isValidSectionCode(value) {
  return /^[A-Z0-9]{1,8}$/.test(value);
}

function parseIntStrict(value, min, max) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!/^[+-]?\d{1,15}$/.test(s)) return null;
  const n = parseInt(s, 10);
  if (!Number.isSafeInteger(n)) return null;
  if (min !== undefined && min !== null && n < min) return null;
  if (max !== undefined && max !== null && n > max) return null;
  return n;
}

function seatLabel(sectionCode, rowLabel, seatNumber) {
  return `${sectionCode}-${rowLabel}-${seatNumber}`;
}

/** R4.3 seat order: section code, then row letter, then seat number. */
function compareSeats(a, b) {
  if (a.section_code !== b.section_code) return a.section_code < b.section_code ? -1 : 1;
  if (a.row_label !== b.row_label) return a.row_label < b.row_label ? -1 : 1;
  return a.seat_number - b.seat_number;
}

const SEAT_ORDER_SQL = 'sec.code, s.row_label, s.seat_number';

/** Parse `A-F` into ['A','B',...,'F']; returns null when malformed. */
function parseRowRange(value) {
  const s = String(value === null || value === undefined ? '' : value).trim().toUpperCase();
  let from;
  let to;
  if (/^[A-Z]$/.test(s)) {
    from = s;
    to = s;
  } else {
    const m = /^([A-Z])\s*-\s*([A-Z])$/.exec(s);
    if (!m) return null;
    from = m[1];
    to = m[2];
  }
  const a = from.charCodeAt(0);
  const b = to.charCodeAt(0);
  if (b < a) return null;
  const rows = [];
  for (let c = a; c <= b; c++) rows.push(String.fromCharCode(c));
  return rows;
}

/** Parse `A1 A2 F14` into [{row:'A',num:1},...]; null when malformed. */
function parseAccessibleSeats(value) {
  const s = String(value === null || value === undefined ? '' : value).trim();
  if (!s) return [];
  const parts = s.split(/[\s,]+/).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const m = /^([A-Za-z])(\d{1,3})$/.exec(part);
    if (!m) return null;
    out.push({ row: m[1].toUpperCase(), num: parseInt(m[2], 10) });
  }
  return out;
}

/** R2.7: only same-site absolute paths are safe redirect targets. */
function safeNextPath(value) {
  if (typeof value !== 'string' || value === '') return null;
  if (value[0] !== '/') return null;
  if (value.length > 1 && (value[1] === '/' || value[1] === '\\')) return null;
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return null;
  return value;
}

function uniq(list) {
  return Array.from(new Set(list));
}

module.exports = {
  emailNormSql,
  normEmail,
  trimEmail,
  isValidEmail,
  isValidName,
  isValidFreeText,
  hasControlChars,
  codePointLength,
  normPromoCode,
  isValidPromoCode,
  isValidSectionCode,
  parseIntStrict,
  seatLabel,
  compareSeats,
  SEAT_ORDER_SQL,
  parseRowRange,
  parseAccessibleSeats,
  safeNextPath,
  uniq,
};
