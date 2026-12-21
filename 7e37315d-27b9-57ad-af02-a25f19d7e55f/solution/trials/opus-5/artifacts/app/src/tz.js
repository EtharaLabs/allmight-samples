'use strict';
// Conversions between wall-clock times in an IANA time zone and absolute
// instants, with explicit handling of the two awkward cases: a wall-clock time
// that happens twice (clocks set back -> "fold") and one that never happens
// (clocks set forward).

const formatterCache = new Map();

function partsFormatter(timeZone) {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      era: 'short',
    });
    formatterCache.set(timeZone, f);
  }
  return f;
}

const nameFormatterCache = new Map();
function nameFormatter(timeZone) {
  let f = nameFormatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
      weekday: 'short',
    });
    nameFormatterCache.set(timeZone, f);
  }
  return f;
}

function isValidTimeZone(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 80) return false;
  if (!/^[A-Za-z0-9_+\-/]+$/.test(name)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch (err) {
    return false;
  }
}

// Wall-clock fields of an instant in a time zone.
function wallPartsOf(timeZone, instantMs) {
  const parts = partsFormatter(timeZone).formatToParts(new Date(instantMs));
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  let year = parseInt(o.year, 10);
  if (o.era === 'BC' || o.era === 'B') year = 1 - year;
  return {
    year,
    month: parseInt(o.month, 10),
    day: parseInt(o.day, 10),
    hour: parseInt(o.hour, 10) % 24,
    minute: parseInt(o.minute, 10),
    second: parseInt(o.second, 10),
  };
}

function asUtcMs(p) {
  const d = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  // Date.UTC maps years 0-99 into 1900+; the data here never uses them, but
  // guard anyway.
  if (p.year >= 0 && p.year < 100) {
    const dd = new Date(d);
    dd.setUTCFullYear(p.year);
    return dd.getTime();
  }
  return d;
}

// Offset (ms) of the zone at a given instant: localWallAsUtc - instant.
function offsetAt(timeZone, instantMs) {
  return asUtcMs(wallPartsOf(timeZone, instantMs)) - instantMs;
}

/**
 * All instants whose wall-clock representation in `timeZone` equals the given
 * fields, in ascending order. Length 0 (skipped time), 1 (normal) or 2 (fold).
 */
function candidateInstants(timeZone, fields) {
  const target = asUtcMs(fields);
  const probes = [target - 86400000, target, target + 86400000];
  const offsets = new Set();
  for (const p of probes) offsets.add(offsetAt(timeZone, p));
  const found = [];
  for (const off of offsets) {
    const t = target - off;
    if (offsetAt(timeZone, t) === off) {
      if (!found.includes(t)) found.push(t);
    }
  }
  found.sort((a, b) => a - b);
  return found;
}

/**
 * Convert a wall-clock time to an instant.
 * @returns {{ok: true, instant: Date, ambiguous: boolean}|{ok: false, reason: 'skipped'}}
 */
function wallToInstant(timeZone, fields, fold) {
  const candidates = candidateInstants(timeZone, fields);
  if (candidates.length === 0) return { ok: false, reason: 'skipped' };
  if (candidates.length === 1) return { ok: true, instant: new Date(candidates[0]), ambiguous: false };
  const pick = fold ? candidates[candidates.length - 1] : candidates[0];
  return { ok: true, instant: new Date(pick), ambiguous: true };
}

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/** Parse `YYYY-MM-DDTHH:MM` (the format organizers type). */
function parseWallString(s) {
  if (typeof s !== 'string') return null;
  const m = WALL_RE.exec(s.trim());
  if (!m) return null;
  const fields = {
    year: parseInt(m[1], 10),
    month: parseInt(m[2], 10),
    day: parseInt(m[3], 10),
    hour: parseInt(m[4], 10),
    minute: parseInt(m[5], 10),
    second: m[6] ? parseInt(m[6], 10) : 0,
  };
  if (fields.month < 1 || fields.month > 12) return null;
  if (fields.day < 1 || fields.day > 31) return null;
  if (fields.hour > 23 || fields.minute > 59 || fields.second > 59) return null;
  // Reject days that do not exist in the month (Date.UTC would roll over).
  const probe = new Date(Date.UTC(fields.year, fields.month - 1, fields.day));
  if (probe.getUTCMonth() !== fields.month - 1 || probe.getUTCDate() !== fields.day) return null;
  return fields;
}

/** Parse a `timestamp without time zone` string returned by Postgres. */
function parsePgTimestamp(s) {
  if (s === null || s === undefined) return null;
  if (s instanceof Date) {
    return {
      year: s.getUTCFullYear(), month: s.getUTCMonth() + 1, day: s.getUTCDate(),
      hour: s.getUTCHours(), minute: s.getUTCMinutes(), second: s.getUTCSeconds(),
    };
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(String(s));
  if (!m) return null;
  return {
    year: parseInt(m[1], 10), month: parseInt(m[2], 10), day: parseInt(m[3], 10),
    hour: parseInt(m[4], 10), minute: parseInt(m[5], 10), second: parseInt(m[6], 10),
  };
}

/** Convert a Postgres local timestamp + fold column into an instant. */
function legacyToInstant(timeZone, pgTimestamp, fold) {
  const fields = parsePgTimestamp(pgTimestamp);
  if (!fields) return null;
  const r = wallToInstant(timeZone, fields, !!fold);
  if (!r.ok) {
    // A stored time that does not exist should not happen; fall back to the
    // instant obtained by treating the zone offset just before the gap.
    const target = asUtcMs(fields);
    return new Date(target - offsetAt(timeZone, target - 86400000));
  }
  return r.instant;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** RFC 3339 UTC to the second, e.g. 2027-06-13T01:00:00Z */
function toRfc3339(date) {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

/** The `YYYY-MM-DDTHH:MM` string an organizer would type for this instant. */
function toWallInputValue(timeZone, date) {
  if (!date) return '';
  const p = wallPartsOf(timeZone, date instanceof Date ? date.getTime() : date);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** Human-readable local time with its zone abbreviation. */
function formatLocal(timeZone, date) {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return nameFormatter(timeZone).format(d);
  } catch (err) {
    return toRfc3339(d);
  }
}

/** Truncate an instant to whole seconds. */
function truncateToSecond(date) {
  const d = date instanceof Date ? date : new Date(date);
  return new Date(Math.floor(d.getTime() / 1000) * 1000);
}

const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})$/;

/** Strict RFC 3339 parse requiring `Z` or an explicit offset. */
function parseRfc3339(s) {
  if (typeof s !== 'string') return null;
  const m = RFC3339_RE.exec(s.trim());
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const hour = parseInt(m[4], 10);
  const minute = parseInt(m[5], 10);
  const second = parseInt(m[6], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 60) return null;
  let offsetMinutes = 0;
  const tz = m[8];
  if (tz !== 'Z' && tz !== 'z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const body = tz.slice(1).replace(':', '');
    offsetMinutes = sign * (parseInt(body.slice(0, 2), 10) * 60 + parseInt(body.slice(2, 4), 10));
  }
  const frac = m[7] ? Math.floor(parseFloat(m[7]) * 1000) : 0;
  const base = Date.UTC(year, month - 1, day, hour, Math.min(second, 59) === second ? minute : minute, second === 60 ? 59 : second, frac);
  const d = new Date(base - offsetMinutes * 60000);
  if (Number.isNaN(d.getTime())) return null;
  // Reject rolled-over dates such as 2026-02-31.
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return d;
}

module.exports = {
  isValidTimeZone,
  wallPartsOf,
  offsetAt,
  candidateInstants,
  wallToInstant,
  parseWallString,
  parsePgTimestamp,
  legacyToInstant,
  toRfc3339,
  toWallInputValue,
  formatLocal,
  truncateToSecond,
  parseRfc3339,
};
