'use strict';
const { html, raw, money } = require('./util');
const views = require('./views');
const tz = require('./tz');

const STATUS_LABEL = {
  held: 'held, awaiting deposit',
  confirmed: 'confirmed',
  cancelled: 'cancelled',
  expired: 'hold expired',
  released: 'hold released',
  rescheduled: 'rescheduled',
  booked: 'booked',
  completed: 'completed',
  no_show: 'did not attend',
};

function statusChip(status) {
  const cls = status === 'confirmed' || status === 'booked' || status === 'completed' ? 'ok'
    : status === 'held' ? 'warn'
      : status === 'cancelled' || status === 'expired' || status === 'released' || status === 'no_show' ? 'bad' : '';
  return html`<span class="chip ${cls}">${STATUS_LABEL[status] || status}</span>`;
}

function clinicianSelect(name, clinicians, selectedId, { includeBlank = true } = {}) {
  const opts = clinicians.map((c) => html`<option value="${c.id}"${Number(selectedId) === Number(c.id) ? raw(' selected') : ''}>${c.full_name} — ${c.clinic_name}${c.active ? '' : ' (inactive)'}</option>`);
  return html`<select name="${name}" id="${name}">
    ${includeBlank ? html`<option value="">Choose a clinician…</option>` : ''}
    ${opts}
  </select>`;
}

function typeSelect(name, types, selectedCode, { includeBlank = true } = {}) {
  const opts = types.map((t) => html`<option value="${t.code}"${String(selectedCode) === String(t.code) ? raw(' selected') : ''}>${t.name} (${t.code}, ${t.duration_minutes} min)</option>`);
  return html`<select name="${name}" id="${name}">
    ${includeBlank ? html`<option value="">Choose an appointment type…</option>` : ''}
    ${opts}
  </select>`;
}

function searchForm(ctx, { clinicians, types, clinicianId, typeCode, date, action = '/book', label = 'Show times' }) {
  return html`<form method="get" action="${action}" class="card">
    <div class="row">
      <div class="field" style="flex:2 1 16rem">
        <label for="clinician_id">Clinician</label>
        ${clinicianSelect('clinician_id', clinicians, clinicianId)}
      </div>
      <div class="field" style="flex:2 1 14rem">
        <label for="type">Appointment type</label>
        ${typeSelect('type', types, typeCode)}
      </div>
      <div class="field" style="flex:1 1 9rem">
        <label for="date">Date</label>
        <input type="date" id="date" name="date" value="${date || ''}">
      </div>
      <div class="field" style="flex:0 0 auto">
        <button type="submit">${label}</button>
      </div>
    </div>
  </form>`;
}

/** One appointment in a list, carrying the markers the interface contract names. */
function appointmentItem(appt, { showClinician = false, showPatient = false, href = true } = {}) {
  const status = appt.effectiveStatus || appt.status;
  const link = `/appointments/${appt.id}`;
  return html`<div class="item" data-appointment-id="${appt.id}" data-start="${tz.isoWithOffset(appt.timezone, appt.startMs)}" data-status="${status}" data-clinician-id="${appt.clinician_id}">
    <span class="when">${appt.localDate} ${appt.localTime} ${appt.abbr}</span>
    <span class="grow">
      ${href ? html`<a href="${link}">${appt.type_name} (${appt.type_code})</a>` : html`${appt.type_name} (${appt.type_code})`}
      ${showClinician ? html`<span class="muted small"> · ${appt.clinician_name}</span>` : ''}
      ${showPatient ? html`<span class="muted small"> · ${appt.patient_name}</span>` : ''}
      ${appt.room_name ? html`<span class="muted small"> · ${appt.room_name}</span>` : ''}
    </span>
    ${statusChip(status)}
  </div>`;
}

function emptyNote(text) {
  return html`<p class="muted">${text}</p>`;
}

function fmtWhen(zone, ms) {
  return `${tz.localDate(zone, ms)} ${tz.localTime(zone, ms)} ${tz.zoneAbbr(zone, ms)}`;
}

function minutesUntil(ms) {
  const d = Math.max(0, ms - Date.now());
  const mins = Math.floor(d / 60000);
  if (mins >= 120) return `${Math.floor(mins / 60)} hours`;
  if (mins >= 1) return `${mins} minute${mins === 1 ? '' : 's'}`;
  return `${Math.max(0, Math.floor(d / 1000))} seconds`;
}

module.exports = {
  statusChip, clinicianSelect, typeSelect, searchForm, appointmentItem, emptyNote,
  fmtWhen, minutesUntil, money, views, STATUS_LABEL,
};
