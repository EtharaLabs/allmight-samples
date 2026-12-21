'use strict';
// Scheduling core: working time (R4), occupancy and slots (R5), money (R3).

const tz = require('./tz');
const config = require('./config');
const { depositCents } = require('./util');

const MIN = 60000;

// ---------- reference lookups ----------

async function getClinics(q) {
  const r = await q.query('SELECT id, name, timezone FROM clinics ORDER BY id');
  return r.rows;
}

async function getClinic(q, id) {
  const r = await q.query('SELECT id, name, timezone FROM clinics WHERE id=$1::int', [id]);
  return r.rows[0] || null;
}

async function getClinician(q, id) {
  if (!Number.isInteger(id)) return null;
  const r = await q.query(
    `SELECT c.id, c.user_id, c.clinic_id, c.max_per_day, c.active,
            u.full_name, u.email, u.active AS user_active,
            cl.timezone, cl.name AS clinic_name
       FROM clinicians c JOIN users u ON u.id=c.user_id JOIN clinics cl ON cl.id=c.clinic_id
      WHERE c.id=$1::int`, [id]);
  return r.rows[0] || null;
}

async function listClinicians(q, clinicId) {
  const r = await q.query(
    `SELECT c.id, c.clinic_id, c.max_per_day, c.active, u.full_name, cl.timezone, cl.name AS clinic_name
       FROM clinicians c JOIN users u ON u.id=c.user_id JOIN clinics cl ON cl.id=c.clinic_id
      ${clinicId ? 'WHERE c.clinic_id=$1::int' : ''}
      ORDER BY u.full_name, c.id`, clinicId ? [clinicId] : []);
  return r.rows;
}

async function getType(q, code) {
  const r = await q.query(
    `SELECT id, code, name, duration_minutes, buffer_minutes, room_type, active
       FROM appointment_types WHERE code=$1`, [String(code === undefined || code === null ? '' : code)]);
  return r.rows[0] || null;
}

async function getTypeById(q, id) {
  const r = await q.query(
    `SELECT id, code, name, duration_minutes, buffer_minutes, room_type, active
       FROM appointment_types WHERE id=$1::int`, [id]);
  return r.rows[0] || null;
}

async function listTypes(q, activeOnly) {
  const r = await q.query(
    `SELECT id, code, name, duration_minutes, buffer_minutes, room_type, active
       FROM appointment_types ${activeOnly ? 'WHERE active' : ''} ORDER BY code`);
  return r.rows;
}

/** Fee row in effect for a type on a local date (R3.3). */
async function feeFor(q, typeId, dateStr) {
  const r = await q.query(
    `SELECT fee_cents, deposit_bp, effective_from FROM type_fees
      WHERE type_id=$1::int AND effective_from <= $2::date
      ORDER BY effective_from DESC LIMIT 1`, [typeId, dateStr]);
  return r.rows[0] || null;
}

async function isClinicClosed(q, clinicId, dateStr) {
  const r = await q.query('SELECT 1 FROM clinic_closures WHERE clinic_id=$1::int AND on_date=$2::date', [clinicId, dateStr]);
  return r.rows.length > 0;
}

// ---------- working time (R4) ----------

function mergeIntervals(list) {
  const s = list.filter((x) => x[1] > x[0]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const iv of s) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push([iv[0], iv[1]]);
  }
  return out;
}

function subtractIntervals(base, cuts) {
  let cur = base.map((x) => [x[0], x[1]]);
  for (const [cs, ce] of mergeIntervals(cuts)) {
    const next = [];
    for (const [s, e] of cur) {
      if (ce <= s || cs >= e) { next.push([s, e]); continue; }
      if (cs > s) next.push([s, cs]);
      if (ce < e) next.push([ce, e]);
    }
    cur = next;
  }
  return cur.filter((x) => x[1] > x[0]);
}

/**
 * Continuous stretches of working time for a clinician on a local date, as instants.
 * Returns [] when the clinic is closed that day.
 */
async function workingStretches(q, clinician, dateStr) {
  if (await isClinicClosed(q, clinician.clinic_id, dateStr)) return [];
  const zone = clinician.timezone;

  const vr = await q.query(
    `SELECT id FROM schedule_versions WHERE clinician_id=$1::int AND effective_from <= $2::date
      ORDER BY effective_from DESC, id DESC LIMIT 1`, [clinician.id, dateStr]);
  const base = [];
  if (vr.rows.length) {
    const weekday = tz.weekdayOf(dateStr);
    const wr = await q.query(
      'SELECT start_time, end_time FROM schedule_windows WHERE version_id=$1::int AND weekday=$2::int',
      [vr.rows[0].id, weekday]);
    for (const w of wr.rows) {
      const iv = rangeToInstants(zone, dateStr, w.start_time, w.end_time);
      if (iv) base.push(iv);
    }
  }

  const er = await q.query(
    'SELECT kind, start_time, end_time FROM schedule_exceptions WHERE clinician_id=$1::int AND on_date=$2::date ORDER BY id',
    [clinician.id, dateStr]);
  const cuts = [];
  let wholeDayOff = false;
  for (const e of er.rows) {
    if (e.kind === 'extra') {
      const iv = rangeToInstants(zone, dateStr, e.start_time, e.end_time);
      if (iv) base.push(iv);
    } else if (e.kind === 'off') {
      if (!e.start_time || !e.end_time) { wholeDayOff = true; continue; }
      const iv = rangeToInstants(zone, dateStr, e.start_time, e.end_time);
      if (iv) cuts.push(iv);
    }
  }
  if (wholeDayOff) return [];
  return subtractIntervals(mergeIntervals(base), cuts);
}

/** A window/range of wall-clock times on a date -> instants, or null when it is ignored. */
function rangeToInstants(zone, dateStr, startTime, endTime) {
  const s = tz.parseTimeStr(startTime);
  const e = tz.parseTimeStr(endTime);
  if (s === null || e === null) return null;
  if (e <= s) return null; // R4.3: end not after start is ignored
  const si = tz.instantFromDateTime(zone, dateStr, fmtMinutes(s));
  const ei = e === 1440
    ? tz.instantFromDateTime(zone, tz.addDays(dateStr, 1), '00:00')
    : tz.instantFromDateTime(zone, dateStr, fmtMinutes(e));
  if (ei <= si) return null;
  return [si, ei];
}

function fmtMinutes(m) {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// ---------- occupancy (R5.2) ----------

function apptInstant(row) {
  const p = tz.parsePgTimestamp(row.local_start);
  return tz.instantFromLocal(row.timezone, p.year, p.month, p.day, p.hour, p.minute, p.second, row.fold ? 1 : 0);
}

function isOccupying(row, nowMs) {
  if (!row.app_made) return row.status === 'booked' || row.status === 'completed' || row.status === 'no_show';
  if (row.status === 'confirmed') return true;
  if (row.status === 'held') return row.hold_expires_at && row.hold_expires_at.getTime() > nowMs;
  return false;
}

function effectiveStatus(row, nowMs) {
  if (row.app_made && row.status === 'held' && row.hold_expires_at && row.hold_expires_at.getTime() <= nowMs) {
    return 'expired';
  }
  return row.status;
}

const OCC_COLUMNS = `
  a.id, a.clinician_id, a.room_id, a.type_id, a.patient_id, a.status, a.local_start, a.fold,
  cl.timezone, t.duration_minutes, t.buffer_minutes, t.room_type,
  (aa.appointment_id IS NOT NULL) AS app_made, aa.hold_expires_at`;

const OCC_FROM = `
  FROM appointments a
  JOIN clinicians c ON c.id = a.clinician_id
  JOIN clinics cl ON cl.id = c.clinic_id
  JOIN appointment_types t ON t.id = a.type_id
  LEFT JOIN app_appointments aa ON aa.appointment_id = a.id`;

/**
 * Everything that occupies clinician C and the candidate rooms around a local date.
 * Window spans the day before and after so busy intervals that straddle are caught.
 */
async function loadOccupancy(q, { clinician, dateStr, roomIds, nowMs, ignoreAppointmentId }) {
  const from = tz.addDays(dateStr, -1);
  const to = tz.addDays(dateStr, 2);
  const clinicianBusy = [];
  const roomBusy = new Map();
  for (const rid of roomIds || []) roomBusy.set(rid, []);
  let dayCount = 0;

  const rows = (await q.query(
    `SELECT ${OCC_COLUMNS} ${OCC_FROM}
      WHERE (a.clinician_id = $1::int ${roomIds && roomIds.length ? 'OR a.room_id = ANY($4::int[])' : ''})
        AND a.local_start >= $2::timestamp AND a.local_start < $3::timestamp`,
    roomIds && roomIds.length
      ? [clinician.id, from, to, `{${roomIds.join(',')}}`]
      : [clinician.id, from, to])).rows;

  for (const row of rows) {
    if (ignoreAppointmentId && row.id === ignoreAppointmentId) continue;
    if (!isOccupying(row, nowMs)) continue;
    const start = apptInstant(row);
    const busyEnd = start + (row.duration_minutes + row.buffer_minutes) * MIN;
    if (row.clinician_id === clinician.id) {
      clinicianBusy.push([start, busyEnd]);
      if (tz.localDate(clinician.timezone, start) === dateStr) dayCount++;
    }
    if (row.room_id !== null && roomBusy.has(row.room_id)) roomBusy.get(row.room_id).push([start, busyEnd]);
  }

  // Unexpired waitlist offers occupy too (R5.2 / R9.3).
  const winFrom = new Date(tz.instantFromDateTime(clinician.timezone, from, '00:00') - 86400000);
  const winTo = new Date(tz.instantFromDateTime(clinician.timezone, to, '00:00') + 86400000);
  const offers = (await q.query(
    `SELECT o.id, o.clinician_id, o.room_id, o.start_utc, o.appointment_id,
            t.duration_minutes, t.buffer_minutes
       FROM app_offers o JOIN appointment_types t ON t.id = o.type_id
      WHERE o.status = 'offered' AND o.expires_at > now()
        AND o.start_utc >= $2::timestamptz AND o.start_utc < $3::timestamptz
        AND (o.clinician_id = $1::int ${roomIds && roomIds.length ? 'OR o.room_id = ANY($4::int[])' : ''})`,
    roomIds && roomIds.length
      ? [clinician.id, winFrom, winTo, `{${roomIds.join(',')}}`]
      : [clinician.id, winFrom, winTo])).rows;

  for (const o of offers) {
    const start = o.start_utc.getTime();
    const busyEnd = start + (o.duration_minutes + o.buffer_minutes) * MIN;
    if (o.clinician_id === clinician.id) {
      clinicianBusy.push([start, busyEnd]);
      if (tz.localDate(clinician.timezone, start) === dateStr) dayCount++;
    }
    if (o.room_id !== null && roomBusy.has(o.room_id)) roomBusy.get(o.room_id).push([start, busyEnd]);
  }

  return { clinicianBusy, roomBusy, dayCount };
}

function overlapsAny(list, s, e) {
  for (const [bs, be] of list) if (s < be && bs < e) return true;
  return false;
}

async function activeRoomsOfType(q, clinicId, roomType) {
  const r = await q.query(
    'SELECT id, name FROM rooms WHERE clinic_id=$1::int AND room_type=$2 AND active ORDER BY id',
    [clinicId, roomType]);
  return r.rows;
}

// ---------- slots (R5.1) ----------

/**
 * All bookable starts for (clinician, type, local date).
 * Returns [{ start, end, roomId }], start/end in epoch ms, in time order.
 */
async function computeSlots(q, { clinician, type, dateStr, nowMs, ignoreAppointmentId }) {
  const out = [];
  if (!clinician || !type) return out;
  if (!clinician.active || !type.active) return out;
  if (!tz.isValidDateStr(dateStr)) return out;

  const zone = clinician.timezone;
  const todayLocal = tz.localDate(zone, nowMs);
  if (tz.daysBetween(todayLocal, dateStr) > config.bookingHorizonDays) return out;

  const fee = await feeFor(q, type.id, dateStr);
  if (!fee) return out;

  const stretches = await workingStretches(q, clinician, dateStr);
  if (!stretches.length) return out;

  const rooms = await activeRoomsOfType(q, clinician.clinic_id, type.room_type);
  if (!rooms.length) return out;

  const occ = await loadOccupancy(q, {
    clinician, dateStr, roomIds: rooms.map((r) => r.id), nowMs, ignoreAppointmentId,
  });
  if (occ.dayCount >= clinician.max_per_day) return out;

  const dur = type.duration_minutes * MIN;
  const busyLen = (type.duration_minutes + type.buffer_minutes) * MIN;
  const earliest = nowMs + config.minNoticeMinutes * MIN;
  const QUARTER = 15 * MIN;

  for (const [ws, we] of stretches) {
    let s = Math.ceil(ws / QUARTER) * QUARTER;
    for (; s + dur <= we; s += QUARTER) {
      if (s < earliest) continue;
      const busyEnd = s + busyLen;
      if (overlapsAny(occ.clinicianBusy, s, busyEnd)) continue;
      let roomId = null;
      for (const r of rooms) {
        if (!overlapsAny(occ.roomBusy.get(r.id) || [], s, busyEnd)) { roomId = r.id; break; }
      }
      if (roomId === null) continue;
      out.push({ start: s, end: s + dur, roomId });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

/** The single slot matching an exact start instant, or null. */
async function slotAt(q, opts, startMs) {
  const slots = await computeSlots(q, opts);
  return slots.find((s) => s.start === startMs) || null;
}

// ---------- money ----------

function depositFor(fee) {
  return depositCents(fee.fee_cents, fee.deposit_bp);
}

/** Refund due for a patient-initiated cancellation (R7.1). */
function refundForCancellation(paidCents, nowMs, startMs) {
  const elapsed = startMs - nowMs; // time from cancelling to the start
  if (elapsed >= 24 * 3600000) return paidCents;
  if (elapsed >= 2 * 3600000) return Math.floor(paidCents / 2 + 0.5);
  return 0;
}

function noticeBand(nowMs, startMs) {
  const d = startMs - nowMs;
  if (d >= 24 * 3600000) return '24 hours or more before the appointment';
  if (d >= 2 * 3600000) return 'at least 2 hours but less than 24 hours before the appointment';
  return 'less than 2 hours before the appointment';
}

module.exports = {
  MIN, getClinics, getClinic, getClinician, listClinicians, getType, getTypeById, listTypes,
  feeFor, isClinicClosed, workingStretches, rangeToInstants, mergeIntervals, subtractIntervals,
  apptInstant, isOccupying, effectiveStatus, loadOccupancy, activeRoomsOfType, computeSlots,
  slotAt, depositFor, refundForCancellation, noticeBand, overlapsAny, OCC_COLUMNS, OCC_FROM,
};
