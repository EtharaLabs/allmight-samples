'use strict';
// Time-zone arithmetic built on Intl, with a cached transition table per zone so
// the hot paths (availability, exports) never call Intl.

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;

const zones = new Map();

function rawOffsetMinutes(tz, ms) {
  // Offset (minutes east of UTC) in force at instant ms.
  const dtf = zoneFmt(tz);
  const parts = dtf.formatToParts(new Date(ms));
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  const asUTC = Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour % 24, +o.minute, +o.second);
  return Math.round((asUTC - ms) / MIN);
}

const fmtCache = new Map();
function zoneFmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, era: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

const abbrCache = new Map();
function zoneAbbr(tz, ms) {
  const off = offsetAt(tz, ms);
  const key = tz + '|' + off;
  let a = abbrCache.get(key);
  if (a) return a;
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short', year: 'numeric' });
  const part = f.formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName');
  a = part ? part.value : 'UTC';
  abbrCache.set(key, a);
  return a;
}

class Zone {
  constructor(tz) {
    this.tz = tz;
    // Transition table covering a generous range around "now".
    this.from = Date.UTC(1990, 0, 1);
    this.to = Date.UTC(2100, 0, 1);
    this.points = [];   // sorted instants where offset changes
    this.offsets = [];  // offset in force from points[i] (offsets[0] applies before points[0] too)
    this._build();
  }

  _build() {
    const step = 7 * DAY;
    let prev = rawOffsetMinutes(this.tz, this.from);
    this.offsets.push(prev);
    let t = this.from;
    while (t < this.to) {
      const next = Math.min(t + step, this.to);
      const off = rawOffsetMinutes(this.tz, next);
      if (off !== prev) {
        // binary search the transition instant to the minute
        let lo = t, hi = next;
        while (hi - lo > MIN) {
          const mid = lo + Math.floor((hi - lo) / 2 / MIN) * MIN;
          if (mid <= lo) break;
          if (rawOffsetMinutes(this.tz, mid) === prev) lo = mid; else hi = mid;
        }
        this.points.push(hi);
        this.offsets.push(off);
        prev = off;
      }
      t = next;
    }
  }

  offsetAt(ms) {
    const p = this.points;
    let lo = 0, hi = p.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ms < p[mid]) hi = mid; else lo = mid + 1;
    }
    return this.offsets[lo];
  }
}

function zone(tz) {
  let z = zones.get(tz);
  if (!z) { z = new Zone(tz); zones.set(tz, z); }
  return z;
}

function offsetAt(tz, ms) { return zone(tz).offsetAt(ms); }

// ---- local <-> instant -------------------------------------------------

function pad(n, w = 2) { return String(n).padStart(w, '0'); }

/** Civil (wall-clock) fields at the instant. */
function localParts(tz, ms) {
  const off = offsetAt(tz, ms);
  const d = new Date(ms + off * MIN);
  return {
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
    offset: off,
  };
}

function localDate(tz, ms) {
  const p = localParts(tz, ms);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

function localTime(tz, ms) {
  const p = localParts(tz, ms);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * Instant for a wall-clock time in tz.
 * fold = 0 -> first occurrence of an ambiguous time, 1 -> second.
 * A time that does not exist is read with the offset in force just before the change.
 */
function instantFromLocal(tz, y, mo, d, h, mi, s = 0, fold = 0) {
  const z = zone(tz);
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  const offBefore = z.offsetAt(naive - 2 * DAY);
  const offAfter = z.offsetAt(naive + 2 * DAY);
  const candidates = [];
  for (const off of offBefore === offAfter ? [offBefore] : [offBefore, offAfter]) {
    const cand = naive - off * MIN;
    if (z.offsetAt(cand) === off) candidates.push(cand);
  }
  if (candidates.length === 0) return naive - offBefore * MIN;   // gap
  if (candidates.length === 1) return candidates[0];
  candidates.sort((a, b) => a - b);
  return fold ? candidates[candidates.length - 1] : candidates[0];
}

/** fold value the old system would store for this instant (R12.2). */
function foldFor(tz, ms) {
  const p = localParts(tz, ms);
  const first = instantFromLocal(tz, p.year, p.month, p.day, p.hour, p.minute, p.second, 0);
  return ms === first ? 0 : 1;
}

/** 'YYYY-MM-DD' + 'HH:MM[:SS]' (or 24:00) -> instant */
function instantFromDateTime(tz, dateStr, timeStr, fold = 0) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const tm = parseTimeStr(timeStr);
  if (tm === null) return null;
  if (tm >= 1440) {
    const base = Date.UTC(y, mo - 1, d) + Math.floor(tm / 1440) * DAY;
    const nd = new Date(base);
    return instantFromLocal(tz, nd.getUTCFullYear(), nd.getUTCMonth() + 1, nd.getUTCDate(), tm % 1440 / 60 | 0, tm % 60, 0, fold);
  }
  return instantFromLocal(tz, y, mo, d, Math.floor(tm / 60), tm % 60, 0, fold);
}

/** 'HH:MM' / 'HH:MM:SS' -> minutes since local midnight (24:00 -> 1440). null if invalid. */
function parseTimeStr(s) {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s.trim());
  if (!m) return null;
  const h = +m[1], mi = +m[2], sec = m[3] ? +m[3] : 0;
  if (mi > 59 || sec > 59) return null;
  if (h > 24 || (h === 24 && (mi !== 0 || sec !== 0))) return null;
  return h * 60 + mi;
}

function isValidDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d) + n * DAY;
  const dt = new Date(t);
  return `${pad(dt.getUTCFullYear(), 4)}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function daysBetween(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / DAY);
}

/** ISO weekday 1=Mon..7=Sun for a local date string. */
function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun
  return w === 0 ? 7 : w;
}

/** ISO 8601 with explicit offset, e.g. 2026-12-08T09:15:00-08:00 */
function isoWithOffset(tz, ms) {
  const p = localParts(tz, ms);
  const off = p.offset;
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

function isoUtcSeconds(ms) {
  const d = new Date(ms);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

/** Parse an instant given by the client: ISO with offset/Z, or wall-clock in tz. */
function parseInstantInput(s, tz) {
  if (typeof s !== 'string') return null;
  const v = s.trim();
  if (!v) return null;
  let m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.exec(v);
  if (m) {
    const base = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0);
    if (m[7] === 'Z') return base;
    const o = m[7].replace(':', '');
    const sign = o[0] === '-' ? -1 : 1;
    const oh = +o.slice(1, 3), om = +o.slice(3, 5);
    return base - sign * (oh * 60 + om) * MIN;
  }
  m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(v);
  if (m && tz) {
    if (!isValidDateStr(`${m[1]}-${m[2]}-${m[3]}`)) return null;
    return instantFromLocal(tz, +m[1], +m[2], +m[3], +m[4], +m[5], m[6] ? +m[6] : 0, 0);
  }
  return null;
}

/** 'YYYY-MM-DD HH:MM:SS' (postgres timestamp text) -> parts */
function parsePgTimestamp(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s));
  if (!m) return null;
  return { year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5], second: m[6] ? +m[6] : 0 };
}

/** postgres `date` value (string or Date) -> 'YYYY-MM-DD' */
function pgDateStr(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return `${pad(v.getUTCFullYear(), 4)}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  return String(v).slice(0, 10);
}

module.exports = {
  MIN, HOUR, DAY, offsetAt, localParts, localDate, localTime, instantFromLocal,
  instantFromDateTime, foldFor, parseTimeStr, isValidDateStr, addDays, daysBetween,
  weekdayOf, isoWithOffset, isoUtcSeconds, parseInstantInput, parsePgTimestamp,
  pgDateStr, zoneAbbr, pad,
};
