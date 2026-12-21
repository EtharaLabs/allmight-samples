'use strict';
const { pool } = require('../db');
const web = require('../web');
const views = require('../views');
const domain = require('../domain');
const booking = require('../booking');
const accounts = require('../accounts');
const partials = require('../partials');
const tz = require('../tz');
const { html } = require('../util');
const { HttpError } = web;

const DAY_STATUSES = ['booked', 'completed', 'no_show', 'confirmed'];

/** Appointments on one local date (R11.1). */
async function daySheetRows(q, { clinicianId, clinicId, dateStr }) {
  const where = [];
  const params = [dateStr];
  if (clinicianId) { params.push(clinicianId); where.push(`a.clinician_id = $${params.length}::int`); }
  if (clinicId) { params.push(clinicId); where.push(`c.clinic_id = $${params.length}::int`); }
  const rows = (await q.query(
    `${booking.APPT_SELECT}
      WHERE a.local_start >= $1::date AND a.local_start < ($1::date + 1)
        AND a.status = ANY('{booked,completed,no_show,confirmed}')
        ${where.length ? 'AND ' + where.join(' AND ') : ''}
      ORDER BY a.local_start, a.fold, a.id`, params)).rows;
  return rows.map((r) => booking.decorate(r)).sort((a, b) => a.startMs - b.startMs || a.id - b.id);
}

// ---------------------------------------------------------- clinician day

async function clinicianDay(ctx) {
  if (ctx.user.role !== 'clinician' || !ctx.clinician) {
    throw new HttpError(403, 'Only a clinician can see their own day sheet.');
  }
  const clinician = await domain.getClinician(pool, ctx.clinician.id);
  let dateStr = ctx.query.str('date');
  if (!tz.isValidDateStr(dateStr)) {
    if (dateStr) throw new HttpError(400, 'The date must be given as YYYY-MM-DD.');
    dateStr = tz.localDate(clinician.timezone, ctx.now);
  }
  const rows = await daySheetRows(pool, { clinicianId: clinician.id, dateStr });

  views.page(ctx, 200, {
    title: `My day — ${dateStr}`,
    heading: `Your day sheet, ${dateStr}`,
    body: html`
      <form method="get" action="/clinician/day" class="card row">
        <div class="field" style="flex:1 1 10rem">
          <label for="date">Date</label>
          <input type="date" id="date" name="date" value="${dateStr}">
        </div>
        <div class="field" style="flex:0 0 auto"><button type="submit">Show</button></div>
      </form>
      <p class="muted small">${clinician.clinic_name} — times are local (${tz.zoneAbbr(clinician.timezone, tz.instantFromDateTime(clinician.timezone, dateStr, '12:00'))}).</p>
      ${rows.length ? html`<div class="list">${rows.map((a) => html`
        <div class="item" data-appointment-id="${a.id}" data-start="${tz.isoWithOffset(a.timezone, a.startMs)}" data-status="${a.effectiveStatus}" data-clinician-id="${a.clinician_id}">
          <span class="when">${a.localTime}</span>
          <span class="grow"><strong>${a.patient_name}</strong> · ${a.type_name} (${a.type_code}, ${a.duration_minutes} min)
            ${a.room_name ? html`<span class="muted small"> · ${a.room_name}</span>` : ''}</span>
          ${partials.statusChip(a.effectiveStatus)}
          <a href="/appointments/${a.id}/notes">Notes</a>
        </div>`)}</div>` : partials.emptyNote('Nothing booked on that date.')}`,
  });
}

// ------------------------------------------------------------------ notes

async function notesPage(ctx, { error, status = 200 } = {}) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  if (id === null) throw new HttpError(404, 'That appointment does not exist.');
  const appt = await booking.loadAppointment(pool, id, ctx.now);
  if (!appt) throw new HttpError(404, 'That appointment does not exist.');

  const isOwnClinician = ctx.user.role === 'clinician' && ctx.user.id === appt.clinician_user_id;
  const isAdmin = ctx.user.role === 'admin';
  if (!isOwnClinician && !isAdmin) throw new HttpError(403, 'Clinical notes are only visible to the clinician who saw the patient, and to administrators.');

  const notes = (await pool.query(
    `SELECT n.id, n.body, n.created_at, u.full_name AS author_name
       FROM clinical_notes n JOIN users u ON u.id = n.author_id
      WHERE n.appointment_id = $1::int ORDER BY n.created_at, n.id`, [id])).rows;

  views.page(ctx, status, {
    title: `Clinical notes — appointment ${appt.id}`,
    heading: `Clinical notes`,
    body: html`
      ${views.msg('err', error)}
      <div class="card">
        <dl class="kv">
          <dt>Patient</dt><dd>${appt.patient_name}</dd>
          <dt>When</dt><dd>${appt.localDate} ${appt.localTime} ${appt.abbr}</dd>
          <dt>Appointment</dt><dd>${appt.type_name} (${appt.type_code}) with ${appt.clinician_name}</dd>
          <dt>Status</dt><dd>${appt.effectiveStatus}</dd>
        </dl>
        <p><a href="/appointments/${appt.id}">Appointment page</a></p>
      </div>
      <h2>Notes</h2>
      ${notes.length ? html`<div class="list">${notes.map((n) => html`
        <div class="item" data-note-id="${n.id}" style="flex-direction:column;align-items:stretch">
          <div class="small muted">${n.created_at.toISOString().slice(0, 16).replace('T', ' ')} UTC · ${n.author_name}</div>
          <div class="break" style="white-space:pre-wrap">${n.body}</div>
        </div>`)}</div>` : partials.emptyNote('No notes yet.')}
      ${isOwnClinician ? html`
        <h2>Add a note</h2>
        <form method="post" action="/appointments/${appt.id}/notes" class="card">
          ${views.csrfField(ctx)}
          <div class="field">
            <label for="body">Note (1 to 5000 characters)</label>
            <textarea id="body" name="body" required maxlength="5000"></textarea>
          </div>
          <button type="submit" data-action="add-note">Add note</button>
        </form>` : ''}`,
  });
}

async function addNote(ctx) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  if (id === null) throw new HttpError(404, 'That appointment does not exist.');
  const appt = await booking.loadAppointment(pool, id, ctx.now);
  if (!appt) throw new HttpError(404, 'That appointment does not exist.');
  const isOwnClinician = ctx.user.role === 'clinician' && ctx.user.id === appt.clinician_user_id;
  if (!isOwnClinician) throw new HttpError(403, 'Only the clinician who saw the patient can add a note.');
  const body = ctx.body.str('body');
  if (typeof body !== 'string' || body.length < 1 || body.length > 5000) {
    return notesPage(ctx, { status: 400, error: 'A note must be between 1 and 5000 characters.' });
  }
  await pool.query(
    'INSERT INTO clinical_notes(appointment_id, author_id, body) VALUES ($1::int,$2::int,$3)',
    [id, ctx.user.id, body]);
  return notesPage(ctx);
}

// -------------------------------------------------------------- schedules

const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

function parseWindows(text) {
  const out = [];
  if (text === null || text === undefined) return out;
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const m = /^([A-Za-z]{3})\s+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(t);
    if (!m) return null;
    const day = DAYS.indexOf(m[1].toUpperCase());
    if (day < 0) return null;
    const s = tz.parseTimeStr(m[2]);
    const e = tz.parseTimeStr(m[3]);
    if (s === null || e === null) return null;
    if (s >= 1440) return null;           // a start must be 00:00..23:59
    if (e <= s) return null;              // the end must be after the start
    out.push({ weekday: day + 1, start: m[2].padStart(5, '0'), end: e === 1440 ? '24:00' : m[3].padStart(5, '0'), startMin: s, endMin: e });
  }
  return out;
}

function timeLiteral(min) {
  if (min === 1440) return '24:00:00';
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:00`;
}

async function mayEditSchedule(ctx, clinician) {
  if (!clinician) return false;
  if (ctx.user.role === 'admin') return true;
  if (ctx.user.role === 'clinician' && ctx.clinician && ctx.clinician.id === clinician.id) return true;
  if (ctx.user.role === 'manager' && Number(ctx.user.clinic_id) === Number(clinician.clinic_id)) return true;
  return false;
}

async function schedulePage(ctx, { error, notice, status = 200 } = {}) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  const clinician = id === null ? null : await domain.getClinician(pool, id);
  if (!clinician) throw new HttpError(404, 'That clinician does not exist.');
  if (!await mayEditSchedule(ctx, clinician)) throw new HttpError(403, 'You are not allowed to see that schedule.');

  const versions = (await pool.query(
    'SELECT id, effective_from, created_at FROM schedule_versions WHERE clinician_id=$1::int ORDER BY effective_from DESC, id DESC',
    [clinician.id])).rows;
  const windows = (await pool.query(
    `SELECT w.version_id, w.weekday, w.start_time, w.end_time FROM schedule_windows w
       JOIN schedule_versions v ON v.id = w.version_id
      WHERE v.clinician_id = $1::int ORDER BY w.weekday, w.start_time`, [clinician.id])).rows;
  const exceptions = (await pool.query(
    'SELECT id, on_date, kind, start_time, end_time FROM schedule_exceptions WHERE clinician_id=$1::int ORDER BY on_date DESC, id DESC LIMIT 400',
    [clinician.id])).rows;

  const byVersion = new Map();
  for (const w of windows) {
    if (!byVersion.has(w.version_id)) byVersion.set(w.version_id, []);
    byVersion.get(w.version_id).push(w);
  }

  views.page(ctx, status, {
    title: `Schedule — ${clinician.full_name}`,
    heading: `Working schedule: ${clinician.full_name}`,
    body: html`
      ${views.msg('err', error)}
      ${notice ? views.msg('ok', notice) : ''}
      <p class="muted small">${clinician.clinic_name} — all times are local to the clinic.</p>

      <h2>Schedule versions</h2>
      ${versions.length ? html`<div class="list">${versions.map((v) => html`
        <div class="item" style="flex-direction:column;align-items:stretch">
          <div><strong>From ${tz.pgDateStr(v.effective_from)}</strong> <span class="muted small">version ${v.id}</span></div>
          <div class="small">${(byVersion.get(v.id) || []).length
            ? (byVersion.get(v.id) || []).map((w) => `${DAYS[w.weekday - 1]} ${String(w.start_time).slice(0, 5)}-${String(w.end_time).slice(0, 5)}`).join(' · ')
            : 'no windows — not working'}</div>
        </div>`)}</div>` : partials.emptyNote('No versions yet, so this clinician does not work.')}

      <div class="card">
        <h3>Add a version</h3>
        <form method="post" action="/clinicians/${clinician.id}/schedule/versions">
          ${views.csrfField(ctx)}
          <div class="field">
            <label for="effective_from">Effective from (local date)</label>
            <input type="date" id="effective_from" name="effective_from" required>
          </div>
          <div class="field">
            <label for="windows">Windows — one per line, as <code>DAY HH:MM-HH:MM</code> (for example <code>TUE 09:10-12:00</code>)</label>
            <textarea id="windows" name="windows" placeholder="MON 09:00-12:00&#10;MON 13:00-17:00"></textarea>
          </div>
          <button type="submit" data-action="add-version">Add version</button>
        </form>
      </div>

      <h2>Exceptions</h2>
      ${exceptions.length ? html`<div class="list">${exceptions.map((e) => html`
        <div class="item">
          <span class="when">${tz.pgDateStr(e.on_date)}</span>
          <span class="grow">${e.kind === 'off' ? 'off' : 'extra'} ${e.start_time ? `${String(e.start_time).slice(0, 5)}-${String(e.end_time).slice(0, 5)}` : 'all day'}</span>
        </div>`)}</div>` : partials.emptyNote('No exceptions.')}

      <div class="card">
        <h3>Add an exception</h3>
        <form method="post" action="/clinicians/${clinician.id}/schedule/exceptions">
          ${views.csrfField(ctx)}
          <div class="row">
            <div class="field" style="flex:1 1 10rem">
              <label for="on_date">Date</label>
              <input type="date" id="on_date" name="on_date" required>
            </div>
            <div class="field" style="flex:1 1 8rem">
              <label for="kind">Kind</label>
              <select id="kind" name="kind"><option value="off">off</option><option value="extra">extra</option></select>
            </div>
            <div class="field" style="flex:1 1 7rem">
              <label for="start_time">From</label>
              <input id="start_time" name="start_time" placeholder="HH:MM">
            </div>
            <div class="field" style="flex:1 1 7rem">
              <label for="end_time">To</label>
              <input id="end_time" name="end_time" placeholder="HH:MM">
            </div>
            <div class="field" style="flex:0 0 auto"><button type="submit" data-action="add-exception">Add exception</button></div>
          </div>
          <p class="small muted">Leave both times empty with kind “off” for a whole day off. <code>24:00</code> is allowed as an end time.</p>
        </form>
      </div>`,
  });
}

async function addVersion(ctx) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  const clinician = id === null ? null : await domain.getClinician(pool, id);
  if (!clinician) throw new HttpError(404, 'That clinician does not exist.');
  if (!await mayEditSchedule(ctx, clinician)) throw new HttpError(403, 'You are not allowed to edit that schedule.');

  const effectiveFrom = ctx.body.str('effective_from').trim();
  if (!tz.isValidDateStr(effectiveFrom)) throw new HttpError(400, 'The effective date must be given as YYYY-MM-DD.');
  const parsed = parseWindows(ctx.body.has('windows') ? ctx.body.str('windows') : '');
  if (parsed === null) {
    throw new HttpError(400, 'Each window must read DAY HH:MM-HH:MM, with DAY one of MON TUE WED THU FRI SAT SUN, and the end after the start.');
  }

  await pool.tx(async (c) => {
    const v = await c.query(
      'INSERT INTO schedule_versions(clinician_id, effective_from) VALUES ($1::int,$2::date) RETURNING id',
      [clinician.id, effectiveFrom]);
    for (const w of parsed) {
      await c.query(
        'INSERT INTO schedule_windows(version_id, weekday, start_time, end_time) VALUES ($1::int,$2::int,$3::time,$4::time)',
        [v.rows[0].id, w.weekday, timeLiteral(w.startMin), timeLiteral(w.endMin)]);
    }
  });
  return schedulePage(ctx, { notice: `A new schedule version takes effect from ${effectiveFrom}.` });
}

async function addException(ctx) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  const clinician = id === null ? null : await domain.getClinician(pool, id);
  if (!clinician) throw new HttpError(404, 'That clinician does not exist.');
  if (!await mayEditSchedule(ctx, clinician)) throw new HttpError(403, 'You are not allowed to edit that schedule.');

  const onDate = ctx.body.str('on_date').trim();
  const kind = ctx.body.str('kind').trim();
  const startRaw = ctx.body.str('start_time').trim();
  const endRaw = ctx.body.str('end_time').trim();
  if (!tz.isValidDateStr(onDate)) throw new HttpError(400, 'The date must be given as YYYY-MM-DD.');
  if (kind !== 'off' && kind !== 'extra') throw new HttpError(400, 'The kind must be “off” or “extra”.');

  const hasStart = startRaw !== '';
  const hasEnd = endRaw !== '';
  if (kind === 'extra' && (!hasStart || !hasEnd)) throw new HttpError(400, 'An “extra” exception needs both a start and an end time.');
  if (kind === 'off' && hasStart !== hasEnd) throw new HttpError(400, 'Give both times or neither for an “off” exception.');

  let s = null, e = null;
  if (hasStart) {
    s = tz.parseTimeStr(startRaw);
    e = tz.parseTimeStr(endRaw);
    if (s === null || e === null) throw new HttpError(400, 'Times must be given as HH:MM.');
    if (s >= 1440) throw new HttpError(400, 'The start time must be between 00:00 and 23:59.');
    if (e <= s) throw new HttpError(400, 'The end time must be after the start time.');
  }

  await pool.query(
    `INSERT INTO schedule_exceptions(clinician_id, on_date, kind, start_time, end_time)
     VALUES ($1::int,$2::date,$3,$4::time,$5::time)`,
    [clinician.id, onDate, kind, s === null ? null : timeLiteral(s), e === null ? null : timeLiteral(e)]);
  return schedulePage(ctx, { notice: `Exception added for ${onDate}.` });
}

module.exports = (router) => {
  router.get('/clinician/day', clinicianDay);
  router.get('/appointments/:id/notes', notesPage);
  router.post('/appointments/:id/notes', addNote);
  router.get('/clinicians/:id/schedule', schedulePage);
  router.post('/clinicians/:id/schedule/versions', addVersion);
  router.post('/clinicians/:id/schedule/exceptions', addException);
};

module.exports.daySheetRows = daySheetRows;
module.exports.parseWindows = parseWindows;
