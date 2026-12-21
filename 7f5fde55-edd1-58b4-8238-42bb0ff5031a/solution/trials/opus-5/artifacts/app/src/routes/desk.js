'use strict';
const { pool } = require('../db');
const web = require('../web');
const views = require('../views');
const domain = require('../domain');
const booking = require('../booking');
const accounts = require('../accounts');
const partials = require('../partials');
const notify = require('../notify');
const tz = require('../tz');
const config = require('../config');
const { html, raw, money, normEmail } = require('../util');
const { daySheetRows } = require('./clinical');
const { HttpError } = web;

function requireClinicAccess(ctx, clinicId) {
  if (!accounts.staffCoversClinic(ctx.user, clinicId)) {
    throw new HttpError(403, 'You can only work with your own clinic.');
  }
}

async function resolveClinic(ctx, raw) {
  const clinics = await domain.getClinics(pool);
  let id = raw;
  if (id === null || id === undefined) {
    id = ctx.user.clinic_id !== null && ctx.user.clinic_id !== undefined ? ctx.user.clinic_id : (clinics[0] && clinics[0].id);
  }
  const clinic = clinics.find((c) => Number(c.id) === Number(id));
  if (!clinic) throw new HttpError(404, 'That clinic does not exist.');
  requireClinicAccess(ctx, clinic.id);
  return { clinic, clinics };
}

function clinicPicker(ctx, clinics, clinicId, dateStr, action, buttonLabel) {
  const allowed = clinics.filter((c) => accounts.staffCoversClinic(ctx.user, c.id));
  return html`<form method="get" action="${action}" class="card row">
    <div class="field" style="flex:2 1 16rem">
      <label for="clinic_id">Clinic</label>
      <select id="clinic_id" name="clinic_id">
        ${allowed.map((c) => html`<option value="${c.id}"${Number(c.id) === Number(clinicId) ? raw(' selected') : ''}>${c.name}</option>`)}
      </select>
    </div>
    <div class="field" style="flex:1 1 10rem">
      <label for="date">Date</label>
      <input type="date" id="date" name="date" value="${dateStr}">
    </div>
    <div class="field" style="flex:0 0 auto"><button type="submit">${buttonLabel}</button></div>
  </form>`;
}

// ------------------------------------------------------------- day sheet

async function deskDay(ctx) {
  if (!accounts.isStaff(ctx.user)) throw new HttpError(403, 'Only the front desk, managers and administrators can see a day sheet.');
  const { clinic, clinics } = await resolveClinic(ctx, ctx.query.int('clinic_id'));
  let dateStr = ctx.query.str('date');
  if (!tz.isValidDateStr(dateStr)) {
    if (dateStr) throw new HttpError(400, 'The date must be given as YYYY-MM-DD.');
    dateStr = tz.localDate(clinic.timezone, ctx.now);
  }
  const rows = await daySheetRows(pool, { clinicId: clinic.id, dateStr });

  views.page(ctx, 200, {
    title: `Day sheet — ${dateStr}`,
    heading: `${clinic.name} — ${dateStr}`,
    body: html`
      ${clinicPicker(ctx, clinics, clinic.id, dateStr, '/desk/day', 'Show')}
      <p class="muted small">Times are local (${tz.zoneAbbr(clinic.timezone, tz.instantFromDateTime(clinic.timezone, dateStr, '12:00'))}).
        ${rows.length} appointment${rows.length === 1 ? '' : 's'}.
        <a href="/desk/export.csv?clinic_id=${clinic.id}&from=${dateStr}&to=${dateStr}">Export this day</a> ·
        <a href="/desk/reminders?clinic_id=${clinic.id}&date=${dateStr}">Send reminders</a></p>
      ${rows.length ? html`<div class="list">${rows.map((a) => html`
        <div class="item" data-appointment-id="${a.id}" data-start="${tz.isoWithOffset(a.timezone, a.startMs)}" data-status="${a.effectiveStatus}" data-clinician-id="${a.clinician_id}">
          <span class="when">${a.localTime}</span>
          <span class="grow"><a href="/appointments/${a.id}"><strong>${a.patient_name}</strong></a> · ${a.type_name} (${a.type_code})
            <span class="muted small"> · ${a.clinician_name}${a.room_name ? ` · ${a.room_name}` : ''}</span></span>
          ${partials.statusChip(a.effectiveStatus)}
        </div>`)}</div>` : partials.emptyNote('Nothing booked on that date.')}`,
  });
}

// ------------------------------------------------------------- reminders

async function remindersPage(ctx, { clinic, clinics, dateStr, sent, error, status = 200 } = {}) {
  const rows = await daySheetRows(pool, { clinicId: clinic.id, dateStr });
  const pending = [];
  for (const a of rows) {
    if (!['booked', 'confirmed'].includes(a.effectiveStatus)) continue;
    pending.push(a);
  }
  const already = (await pool.query(
    'SELECT appointment_id FROM app_reminders WHERE appointment_id = ANY($1::int[])',
    [`{${pending.map((p) => p.id).join(',')}}`])).rows.map((r) => r.appointment_id);
  const todo = pending.filter((p) => !already.includes(p.id) && p.patient_active);

  views.page(ctx, status, {
    title: 'Reminders',
    heading: `Reminders — ${clinic.name}, ${dateStr}`,
    body: html`
      ${views.msg('err', error)}
      ${sent === undefined ? '' : html`<div class="msg ok" data-reminders-sent="${sent}">${sent} reminder${sent === 1 ? '' : 's'} sent.</div>`}
      ${clinicPicker(ctx, clinics, clinic.id, dateStr, '/desk/reminders', 'Show')}
      <div class="card">
        <p>${todo.length} appointment${todo.length === 1 ? '' : 's'} on ${dateStr} ${todo.length === 1 ? 'has' : 'have'} not been reminded yet
          (of ${pending.length} booked or confirmed). No appointment is ever reminded twice.</p>
        <form method="post" action="/desk/reminders">
          ${views.csrfField(ctx)}
          <input type="hidden" name="clinic_id" value="${clinic.id}">
          <input type="hidden" name="date" value="${dateStr}">
          <button type="submit" data-action="send-reminders">Send reminders</button>
        </form>
      </div>
      ${pending.length ? html`<div class="list">${pending.map((a) => html`
        <div class="item" data-appointment-id="${a.id}" data-start="${tz.isoWithOffset(a.timezone, a.startMs)}" data-status="${a.effectiveStatus}" data-clinician-id="${a.clinician_id}">
          <span class="when">${a.localTime}</span>
          <span class="grow">${a.patient_name} · ${a.type_code} <span class="muted small">· ${a.clinician_name}</span></span>
          <span class="chip ${already.includes(a.id) ? 'ok' : ''}">${already.includes(a.id) ? 'reminded' : a.patient_active ? 'to remind' : 'inactive patient'}</span>
        </div>`)}</div>` : partials.emptyNote('Nothing booked on that date.')}`,
  });
}

async function remindersGet(ctx) {
  if (!accounts.isStaff(ctx.user)) throw new HttpError(403, 'Only the front desk, managers and administrators can send reminders.');
  const { clinic, clinics } = await resolveClinic(ctx, ctx.query.int('clinic_id'));
  let dateStr = ctx.query.str('date');
  if (!tz.isValidDateStr(dateStr)) {
    if (dateStr) throw new HttpError(400, 'The date must be given as YYYY-MM-DD.');
    dateStr = tz.localDate(clinic.timezone, ctx.now);
  }
  return remindersPage(ctx, { clinic, clinics, dateStr });
}

async function remindersPost(ctx) {
  if (!accounts.isStaff(ctx.user)) throw new HttpError(403, 'Only the front desk, managers and administrators can send reminders.');
  const { clinic, clinics } = await resolveClinic(ctx, ctx.body.int('clinic_id'));
  const dateStr = ctx.body.str('date');
  if (!tz.isValidDateStr(dateStr)) throw new HttpError(400, 'The date must be given as YYYY-MM-DD.');

  const rows = await daySheetRows(pool, { clinicId: clinic.id, dateStr });
  let sent = 0;
  for (const a of rows) {
    if (!['booked', 'confirmed'].includes(a.effectiveStatus)) continue;
    if (!a.patient_active) continue;
    const done = await pool.tx(async (c) => {
      const ins = await c.query(
        'INSERT INTO app_reminders(appointment_id) VALUES ($1::int) ON CONFLICT (appointment_id) DO NOTHING RETURNING appointment_id',
        [a.id]);
      if (!ins.rows.length) return false;
      await notify.appointmentReminder(c, {
        patient: { id: a.patient_id, full_name: a.patient_name, email: a.patient_email, active: a.patient_active },
        info: booking.infoOf(a),
        appointmentId: a.id,
      });
      return true;
    });
    if (done) sent++;
  }
  return remindersPage(ctx, { clinic, clinics, dateStr, sent });
}

// --------------------------------------------------------- book for patient

async function deskBookPage(ctx, { error, notice, result, status = 200, values = {} } = {}) {
  const clinics = await domain.getClinics(pool);
  const allowed = clinics.filter((c) => accounts.staffCoversClinic(ctx.user, c.id));
  const clinicians = (await domain.listClinicians(pool, null))
    .filter((c) => c.active && allowed.some((cl) => Number(cl.id) === Number(c.clinic_id)));
  const types = await domain.listTypes(pool, true);

  const clinicianId = values.clinician_id !== undefined ? values.clinician_id : ctx.query.int('clinician_id');
  const typeCode = values.type !== undefined ? values.type : ctx.query.str('type');
  const dateStr = values.date !== undefined ? values.date : ctx.query.str('date');

  let suggestions = [];
  let slotInfo = null;
  if (clinicianId !== null && typeCode && tz.isValidDateStr(dateStr)) {
    const clinician = await domain.getClinician(pool, Number(clinicianId));
    const type = await domain.getType(pool, typeCode);
    if (clinician && type && accounts.staffCoversClinic(ctx.user, clinician.clinic_id)) {
      const slots = await domain.computeSlots(pool, { clinician, type, dateStr, nowMs: ctx.now });
      suggestions = slots.map((s) => ({
        value: tz.isoWithOffset(clinician.timezone, s.start),
        label: `${tz.localTime(clinician.timezone, s.start)} ${tz.zoneAbbr(clinician.timezone, s.start)}`,
      }));
      const fee = await domain.feeFor(pool, type.id, dateStr);
      slotInfo = { clinician, type, deposit: fee ? domain.depositFor(fee) : null };
    }
  }

  views.page(ctx, status, {
    title: 'Book for a patient',
    body: html`
      ${views.msg('err', error)}
      ${notice ? views.msg('ok', notice) : ''}
      ${result ? html`
        <div class="card" data-appointment-id="${result.appointmentId}">
          <h2>Slot held for ${result.patientName}</h2>
          <p>The deposit of <strong>${money(result.depositCents)}</strong> has not been paid yet. The patient has been emailed this payment link,
            and the hold lasts until ${partials.fmtWhen(result.timezone, result.holdExpiresAt)}.</p>
          <p class="break">Payment page: <a data-checkout-url="${result.checkoutUrl}" href="${result.checkoutUrl}">${result.checkoutUrl}</a></p>
          <p><a href="/appointments/${result.appointmentId}">Appointment ${result.appointmentId}</a></p>
        </div>` : ''}
      <form method="get" action="/desk/book" class="card">
        <h2>Find free times</h2>
        <div class="row">
          <div class="field" style="flex:2 1 16rem">
            <label for="clinician_id_pick">Clinician</label>
            <select id="clinician_id_pick" name="clinician_id">
              <option value="">Choose a clinician…</option>
              ${clinicians.map((c) => html`<option value="${c.id}"${Number(clinicianId) === Number(c.id) ? raw(' selected') : ''}>${c.full_name} — ${c.clinic_name}</option>`)}
            </select>
          </div>
          <div class="field" style="flex:2 1 14rem">
            <label for="type_pick">Type</label>
            ${partials.typeSelect('type', types, typeCode)}
          </div>
          <div class="field" style="flex:1 1 9rem">
            <label for="date">Date</label>
            <input type="date" id="date" name="date" value="${dateStr || ''}">
          </div>
          <div class="field" style="flex:0 0 auto"><button type="submit" class="secondary">Show times</button></div>
        </div>
        ${slotInfo ? html`<p class="small muted">Deposit ${slotInfo.deposit === null ? 'unknown' : money(slotInfo.deposit)} ·
          free times: ${suggestions.length ? suggestions.map((s) => s.label).join(', ') : 'none'}</p>` : ''}
      </form>

      <form method="post" action="/desk/book" class="card">
        ${views.csrfField(ctx)}
        <h2>Book</h2>
        <div class="field">
          <label for="patient_email">Patient email address</label>
          <input id="patient_email" name="patient_email" type="email" value="${values.patient_email || ''}" required>
        </div>
        <div class="row">
          <div class="field" style="flex:2 1 16rem">
            <label for="clinician_id">Clinician</label>
            <select id="clinician_id" name="clinician_id">
              <option value="">Choose a clinician…</option>
              ${clinicians.map((c) => html`<option value="${c.id}"${Number(clinicianId) === Number(c.id) ? raw(' selected') : ''}>${c.full_name} — ${c.clinic_name}</option>`)}
            </select>
          </div>
          <div class="field" style="flex:1 1 10rem">
            <label for="type">Type</label>
            <select id="type" name="type">
              <option value="">Choose…</option>
              ${types.map((t) => html`<option value="${t.code}"${String(typeCode) === String(t.code) ? raw(' selected') : ''}>${t.code}</option>`)}
            </select>
          </div>
          <div class="field" style="flex:2 1 16rem">
            <label for="start">Start</label>
            <input id="start" name="start" list="desk-times" value="${values.start || (suggestions.length ? suggestions[0].value : '')}" placeholder="YYYY-MM-DDTHH:MM:SS−08:00">
            <datalist id="desk-times">
              ${suggestions.map((s) => html`<option value="${s.value}" label="${dateStr} ${s.label}"></option>`)}
            </datalist>
          </div>
        </div>
        <button type="submit" data-action="desk-book">Hold the slot and email the payment link</button>
      </form>`,
  });
}

async function deskBookGet(ctx) {
  if (!accounts.isStaff(ctx.user)) throw new HttpError(403, 'Only the front desk, managers and administrators can book for a patient.');
  return deskBookPage(ctx);
}

async function deskBookPost(ctx) {
  if (!accounts.isStaff(ctx.user)) throw new HttpError(403, 'Only the front desk, managers and administrators can book for a patient.');
  const email = ctx.body.str('patient_email');
  const clinicianId = ctx.body.int('clinician_id');
  const typeCode = ctx.body.str('type');
  const start = ctx.body.str('start');
  const values = { patient_email: email, clinician_id: clinicianId, type: typeCode, start };

  const clinician = clinicianId === null ? null : await domain.getClinician(pool, clinicianId);
  if (!clinician) {
    return deskBookPage(ctx, { status: 400, error: 'Please choose a clinician.', values });
  }
  // A clinician at another clinic is refused with 403 (R6.7).
  if (!accounts.staffCoversClinic(ctx.user, clinician.clinic_id)) {
    throw new HttpError(403, 'That clinician works at another clinic.');
  }
  const patient = await accounts.accountForEmail(pool, email);
  if (!patient || patient.role !== 'patient') {
    return deskBookPage(ctx, { status: 400, error: 'That email address does not have a patient account.', values });
  }

  const result = await booking.holdAndCheckout({
    clinicianId: clinician.id, typeCode, startInput: start, patient, bookedBy: ctx.user.id, sendDepositEmail: true,
  });
  if (!result.ok) {
    return deskBookPage(ctx, { status: result.status, error: result.message, values });
  }
  return deskBookPage(ctx, {
    values,
    result: {
      appointmentId: result.appointmentId,
      checkoutUrl: result.checkoutUrl,
      depositCents: result.depositCents,
      holdExpiresAt: result.holdExpiresAt.getTime(),
      timezone: clinician.timezone,
      patientName: patient.full_name,
    },
  });
}

// ----------------------------------------------------------------- export

const CSV_HEADER = 'appointment_id,local_date,local_time,utc_start,clinician_id,clinician_name,patient_name,patient_email,type,status,deposit_cents,refund_cents';

function csvField(value, { guardFormula = false } = {}) {
  let s = value === null || value === undefined ? '' : String(value);
  if (guardFormula && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function exportCsv(ctx) {
  if (!accounts.isStaff(ctx.user)) throw new HttpError(403, 'Only the front desk, managers and administrators can export appointments.');
  const clinicId = ctx.query.int('clinic_id');
  const clinics = await domain.getClinics(pool);
  const clinic = clinics.find((c) => Number(c.id) === Number(clinicId));
  if (!clinic) throw new HttpError(404, 'That clinic does not exist.');
  requireClinicAccess(ctx, clinic.id);

  const from = ctx.query.str('from');
  const to = ctx.query.str('to');
  if (!tz.isValidDateStr(from) || !tz.isValidDateStr(to)) throw new HttpError(400, 'Both dates must be given as YYYY-MM-DD.');
  const span = tz.daysBetween(from, to);
  if (span < 0) throw new HttpError(400, 'The end of the range comes before its start.');
  if (span + 1 > 31) throw new HttpError(400, 'A range of more than 31 days cannot be exported.');

  const rows = (await pool.query(
    `${booking.APPT_SELECT}
      WHERE c.clinic_id = $1::int
        AND a.local_start >= $2::date AND a.local_start < ($3::date + 1)
        AND ( (aa.appointment_id IS NOT NULL AND a.status = ANY('{confirmed,cancelled,rescheduled}'))
           OR (aa.appointment_id IS NULL AND a.status = ANY('{booked,completed,no_show,cancelled}')) )`,
    [clinic.id, from, to])).rows.map((r) => booking.decorate(r, ctx.now));

  rows.sort((a, b) => a.startMs - b.startMs || a.id - b.id);

  const lines = [CSV_HEADER];
  for (const a of rows) {
    lines.push([
      csvField(a.id),
      csvField(a.localDate),
      csvField(a.localTime),
      csvField(tz.isoUtcSeconds(a.startMs)),
      csvField(a.clinician_id),
      csvField(a.clinician_name, { guardFormula: true }),
      csvField(a.patient_name, { guardFormula: true }),
      csvField(normEmail(a.patient_email)),
      csvField(a.type_code),
      csvField(a.status),
      csvField(a.deposit_cents),
      csvField(a.refund_cents || 0),
    ].join(','));
  }
  const body = lines.join('\r\n') + '\r\n';
  ctx.send(200, 'text/csv; charset=utf-8', body, {
    'Content-Disposition': `attachment; filename="harborview-${clinic.id}-${from}-to-${to}.csv"`,
  });
}

module.exports = (router) => {
  router.get('/desk/day', deskDay);
  router.get('/desk/reminders', remindersGet);
  router.post('/desk/reminders', remindersPost);
  router.get('/desk/book', deskBookGet);
  router.post('/desk/book', deskBookPost);
  router.get('/desk/export.csv', exportCsv);
};
