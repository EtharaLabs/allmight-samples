'use strict';
// Pure proleptic-Gregorian date helpers on YYYY-MM-DD strings; no Date objects,
// so no timezone can interfere.

function isValidDate(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1 || y > 9999 || m < 1 || m > 12 || d < 1) return false;
  return d <= daysInMonth(y, m);
}

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y, m) {
  const t = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (m === 2 && isLeap(y)) return 29;
  return t[m - 1];
}

// Parses YYYY-MM-DD strictly; returns the normalised string or null.
function parseISO(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!isValidDate(y, mo, d)) return null;
  return t;
}

function parts(iso) {
  return [Number(iso.slice(0, 4)), Number(iso.slice(5, 7)), Number(iso.slice(8, 10))];
}

function fmt(y, m, d) {
  return (
    String(y).padStart(4, '0') + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0')
  );
}

// Howard Hinnant's days_from_civil.
function toEpochDay(iso) {
  const [y0, m, d] = parts(iso);
  const y = m <= 2 ? y0 - 1 : y0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function fromEpochDay(z0) {
  let z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return fmt(m <= 2 ? y + 1 : y, m, d);
}

function addDays(iso, n) {
  return fromEpochDay(toEpochDay(iso) + n);
}

function diffDays(a, b) {
  return toEpochDay(a) - toEpochDay(b);
}

// R6.7: the anniversary of a holding-period start; February 29 becomes
// February 28.
function anniversary(iso) {
  const [y, m, d] = parts(iso);
  if (m === 2 && d === 29) return fmt(y + 1, 2, 28);
  return fmt(y + 1, m, d);
}

// Long-term when the sale date is later than the anniversary.
function isLongTerm(holdingStart, saleDate) {
  return saleDate > anniversary(holdingStart);
}

function yearOf(iso) {
  return Number(iso.slice(0, 4));
}

function todayUTC() {
  const now = new Date();
  return fmt(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
}

module.exports = {
  parseISO,
  toEpochDay,
  fromEpochDay,
  addDays,
  diffDays,
  anniversary,
  isLongTerm,
  yearOf,
  todayUTC,
  isValidDate,
  daysInMonth,
  fmt,
};
