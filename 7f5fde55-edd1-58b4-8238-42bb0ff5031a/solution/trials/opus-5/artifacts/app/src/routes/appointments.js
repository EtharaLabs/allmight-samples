'use strict';
const { pool } = require('../db');
const web = require('../web');
const views = require('../views');
const domain = require('../domain');
const booking = require('../booking');
const accounts = require('../accounts');
const partials = require('../partials');
const tz = require('../tz');
const config = require('../config');
const { html, raw, money } = require('../util');
const { HttpError } = web;

function canView(user, appt) {
  if (!user) return false;
  if (user.id === appt.patient_id) return true;
  if (user.role === 'clinician' && user.id === appt.clinician_user_id) return true;
  if (user.role === 'admin') return true;
  if ((user.role === 'front_desk' || user.role === 'manager') && Number(user.clinic_id) === Number(appt.clinic_id)) return true;
  return false;
}

function mayCancel(user, appt, nowMs) {
  if (!appt.app_made) return false;
  if (appt.effectiveStatus !== 'confirmed') return false;
  if (appt.startMs <= nowMs) return false;
  if (user.id === appt.patient_id) return true;
  if (user.role === 'admin') return true;
  if ((user.role === 'front_desk' || user.role === 'manager') && Number(user.clinic_id) === Number(appt.clinic_id)) return true;
  return false;
}

function mayReschedule(user, appt, nowMs) {
  return appt.app_made && appt.effectiveStatus === 'confirmed'
    && user.id === appt.patient_id && (appt.startMs - nowMs) >= 24 * 3600000;
}

async function listMine(ctx) {
  const rows = (await pool.query(
    `${booking.APPT_SELECT} WHERE a.patient_id = $1::int ORDER BY a.local_start DESC`,
    [ctx.user.id])).rows.map((r) => booking.decorate(r, ctx.now));
  const upcoming = rows.filter((r) => r.startMs >= ctx.now).sort((a, b) => a.startMs - b.startMs);
  const past = rows.filter((r) => r.startMs < ctx.now);
  views.page(ctx, 200, {
    title: 'My appointments',
    body: html`
      <h2>Upcoming</h2>
      ${upcoming.length
        ? html`<div class="list">${upcoming.map((a) => partials.appointmentItem(a, { showClinician: true }))}</div>`
        : partials.emptyNote('You have no upcoming appointments.')}
      <h2>Earlier</h2>
      ${past.length
        ? html`<div class="list">${past.map((a) => partials.appointmentItem(a, { showClinician: true }))}</div>`
        : partials.emptyNote('Nothing yet.')}
      <p><a href="/book">Find a time</a></p>`,
  });
}

function refundExplanation(appt, user, nowMs) {
  const paid = appt.paid_cents || 0;
  const staff = user.id !== appt.patient_id;
  if (staff) return { amount: paid, why: 'the front desk cancels on your behalf, so the whole deposit is returned' };
  return { amount: domain.refundForCancellation(paid, nowMs, appt.startMs), why: domain.noticeBand(nowMs, appt.startMs) };
}

async function appointmentPage(ctx, { notice, error, status = 200 } = {}) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  if (id === null) throw new HttpError(404, 'That appointment does not exist.');
  const appt = await booking.loadAppointment(pool, id, ctx.now);
  if (!appt) throw new HttpError(404, 'That appointment does not exist.');
  if (!canView(ctx.user, appt)) throw new HttpError(403, 'That appointment is not yours to see.');

  const st = appt.effectiveStatus;
  const isPatient = ctx.user.id === appt.patient_id;
  const checkout = ctx.query.str('checkout');
  const canRelease = appt.app_made && st === 'held' && isPatient;
  const canCancel = mayCancel(ctx.user, appt, ctx.now);
  const canResched = mayReschedule(ctx.user, appt, ctx.now);
  const refund = canCancel ? refundExplanation(appt, ctx.user, ctx.now) : null;

  // Suggested times for the reschedule form.
  let suggestions = [];
  let rsClinicianId = ctx.query.int('rs_clinician_id');
  let rsDate = ctx.query.str('rs_date');
  let sameClinicClinicians = [];
  if (canResched) {
    sameClinicClinicians = (await domain.listClinicians(pool, appt.clinic_id)).filter((c) => c.active);
    if (rsClinicianId === null) rsClinicianId = appt.clinician_id;
    if (!tz.isValidDateStr(rsDate)) rsDate = appt.localDate;
    const rsClinician = await domain.getClinician(pool, rsClinicianId);
    if (rsClinician && Number(rsClinician.clinic_id) === Number(appt.clinic_id)) {
      const type = await domain.getTypeById(pool, appt.type_id);
      const slots = await domain.computeSlots(pool, {
        clinician: rsClinician, type, dateStr: rsDate, nowMs: ctx.now, ignoreAppointmentId: appt.id,
      });
      suggestions = slots.map((s) => ({
        value: tz.isoWithOffset(rsClinician.timezone, s.start),
        label: `${tz.localTime(rsClinician.timezone, s.start)} ${tz.zoneAbbr(rsClinician.timezone, s.start)}`,
      }));
    }
  }

  const holdNote = st === 'held'
    ? html`${views.msg('info', `This slot is held for you until ${partials.fmtWhen(appt.timezone, appt.hold_expires_at.getTime())} — about ${partials.minutesUntil(appt.hold_expires_at.getTime())} from now. We are waiting for the deposit payment to be confirmed.`)}
        ${appt.checkout_url ? html`<p><a class="btn" href="${appt.checkout_url}">Go to the payment page</a></p>` : ''}`
    : raw('');

  const checkoutNote = checkout === 'success' && st === 'held'
    ? views.msg('info', 'Thank you. Your payment is being confirmed; this page will show the appointment as confirmed as soon as the payment provider tells us it went through.')
    : checkout === 'cancelled' && st === 'held'
      ? views.msg('info', 'You left the payment page, so nothing has been paid yet. The slot stays held until the time shown below.')
      : raw('');

  const deadNote = (st === 'expired' || st === 'released')
    ? views.msg('err', st === 'expired'
      ? 'The hold on this slot expired before the deposit was paid, so the slot was given up and is free for others again. You can book another time.'
      : 'You gave this slot up, so it is free for others again. You can book another time.')
    : raw('');

  views.page(ctx, status, {
    title: `${appt.type_name} — ${appt.localDate} ${appt.localTime}`,
    heading: `${appt.type_name} with ${appt.clinician_name}`,
    body: html`
      ${views.msg('err', error)}
      ${notice ? views.msg('ok', notice) : ''}
      ${checkoutNote}
      ${holdNote}
      ${deadNote}
      <div class="card"
        data-appointment-id="${appt.id}"
        data-status="${st}"
        data-start="${tz.isoWithOffset(appt.timezone, appt.startMs)}"
        data-clinician-id="${appt.clinician_id}"
        data-type="${appt.type_code}"
        data-room-id="${appt.room_id === null ? '' : appt.room_id}"
        data-deposit-cents="${appt.deposit_cents}"
        data-refund-cents="${appt.refund_cents || 0}"
        data-refund-status="${appt.refund_status || 'none'}">
        <dl class="kv">
          <dt>Status</dt><dd>${partials.statusChip(st)}</dd>
          <dt>Clinic</dt><dd>${appt.clinic_name}</dd>
          <dt>When</dt><dd>${appt.localDate} at ${appt.localTime} ${appt.abbr} (local time at ${appt.clinic_name})</dd>
          <dt>Clinician</dt><dd>${appt.clinician_name}</dd>
          <dt>Patient</dt><dd>${appt.patient_name}</dd>
          <dt>Appointment</dt><dd>${appt.type_name} (${appt.type_code}), ${appt.duration_minutes} minutes</dd>
          <dt>Room</dt><dd>${appt.room_name || 'to be allocated'}</dd>
          <dt>Deposit</dt><dd>${money(appt.deposit_cents)}${st === 'confirmed' ? ' — paid' : st === 'held' ? ' — due' : ''}</dd>
          ${appt.refund_status && appt.refund_status !== 'none'
            ? html`<dt>Refund</dt><dd>${money(appt.refund_cents)} — ${appt.refund_status === 'refunded' ? 'refunded' : 'pending with the payment provider'}</dd>`
            : st === 'cancelled' && appt.app_made
              ? html`<dt>Refund</dt><dd>none</dd>` : ''}
          ${appt.rescheduled_to ? html`<dt>Moved to</dt><dd><a href="/appointments/${appt.rescheduled_to}">appointment ${appt.rescheduled_to}</a></dd>` : ''}
          ${appt.rescheduled_from ? html`<dt>Moved from</dt><dd><a href="/appointments/${appt.rescheduled_from}">appointment ${appt.rescheduled_from}</a></dd>` : ''}
        </dl>

        ${canCancel ? html`
          <h3>Cancel</h3>
          <p>Cancelling now refunds <strong>${money(refund.amount)}</strong> because ${refund.why}.</p>
          <div class="actions">
            <form method="post" action="/appointments/${appt.id}/cancel">
              ${views.csrfField(ctx)}
              <button type="submit" data-action="cancel-appointment" class="danger">Cancel this appointment</button>
            </form>
          </div>` : ''}

        ${canRelease ? html`
          <h3>Give up this hold</h3>
          <div class="actions">
            <form method="post" action="/appointments/${appt.id}/release">
              ${views.csrfField(ctx)}
              <button type="submit" data-action="release-hold" class="secondary">Release the hold</button>
            </form>
          </div>` : ''}

        ${canResched ? html`
          <h3>Reschedule</h3>
          <form method="get" action="/appointments/${appt.id}" class="row">
            <div class="field" style="flex:2 1 14rem">
              <label for="rs_clinician_id">Show free times for</label>
              ${partials.clinicianSelect('rs_clinician_id', sameClinicClinicians, rsClinicianId, { includeBlank: false })}
            </div>
            <div class="field" style="flex:1 1 9rem">
              <label for="rs_date">on</label>
              <input type="date" id="rs_date" name="rs_date" value="${rsDate}">
            </div>
            <div class="field" style="flex:0 0 auto"><button type="submit" class="secondary">Show times</button></div>
          </form>
          <p class="small muted">${suggestions.length
            ? `Free times on ${rsDate}: ${suggestions.map((s) => s.label).join(', ')}`
            : `No free times on ${rsDate} for that clinician.`}</p>
          <form method="post" action="/appointments/${appt.id}/reschedule">
            ${views.csrfField(ctx)}
            <div class="row">
              <div class="field" style="flex:2 1 14rem">
                <label for="clinician_id">New clinician (same clinic)</label>
                ${partials.clinicianSelect('clinician_id', sameClinicClinicians, rsClinicianId, { includeBlank: false })}
              </div>
              <div class="field" style="flex:2 1 16rem">
                <label for="start">New start</label>
                <input id="start" name="start" list="rs-times" value="${suggestions.length ? suggestions[0].value : ''}" placeholder="YYYY-MM-DDTHH:MM:SS−08:00">
                <datalist id="rs-times">
                  ${suggestions.map((s) => html`<option value="${s.value}" label="${rsDate} ${s.label}"></option>`)}
                </datalist>
              </div>
              <div class="field" style="flex:0 0 auto">
                <button type="submit" data-action="reschedule">Reschedule</button>
              </div>
            </div>
          </form>` : ''}
      </div>
      ${(ctx.user.role === 'clinician' && ctx.user.id === appt.clinician_user_id) || ctx.user.role === 'admin'
        ? html`<p><a href="/appointments/${appt.id}/notes">Clinical notes</a></p>` : ''}
      <p><a href="${isPatient ? '/appointments' : '/desk/day?clinic_id=' + appt.clinic_id + '&date=' + appt.localDate}">Back</a></p>`,
  });
}

async function release(ctx) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  if (id === null) throw new HttpError(404, 'That appointment does not exist.');
  const appt = await booking.loadAppointment(pool, id, ctx.now);
  if (!appt) throw new HttpError(404, 'That appointment does not exist.');
  if (!canView(ctx.user, appt)) throw new HttpError(403, 'That appointment is not yours.');
  if (ctx.user.id !== appt.patient_id) throw new HttpError(403, 'Only the patient can release this hold.');
  const r = await booking.releaseHold(id, ctx.user);
  if (r.status === 404) throw new HttpError(404, 'That appointment does not exist.');
  if (r.status === 403) throw new HttpError(403, 'That appointment is not yours.');
  if (r.status !== 200) throw new HttpError(r.status, r.message || 'That hold could not be released.');
  return appointmentPage(ctx, { notice: 'You gave up the hold and the slot is free again.' });
}

async function cancel(ctx) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  if (id === null) throw new HttpError(404, 'That appointment does not exist.');
  const appt = await booking.loadAppointment(pool, id, ctx.now);
  if (!appt) throw new HttpError(404, 'That appointment does not exist.');
  if (!canView(ctx.user, appt)) throw new HttpError(403, 'That appointment is not yours.');
  const r = await booking.cancelAppointment(id, ctx.user);
  if (r.status === 404) throw new HttpError(404, 'That appointment does not exist.');
  if (r.status === 403) throw new HttpError(403, 'You are not allowed to cancel that appointment.');
  if (r.status !== 200) throw new HttpError(r.status, r.message || 'That appointment could not be cancelled.');
  return appointmentPage(ctx, {
    notice: r.refundCents > 0
      ? `Cancelled. A refund of ${money(r.refundCents)} is pending with the payment provider.`
      : 'Cancelled. No refund is due.',
  });
}

async function reschedule(ctx) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  if (id === null) throw new HttpError(404, 'That appointment does not exist.');
  const appt = await booking.loadAppointment(pool, id, ctx.now);
  if (!appt) throw new HttpError(404, 'That appointment does not exist.');
  if (!canView(ctx.user, appt)) throw new HttpError(403, 'That appointment is not yours.');
  if (ctx.user.id !== appt.patient_id) throw new HttpError(403, 'Only the patient can reschedule this appointment.');
  const r = await booking.rescheduleAppointment(id, {
    clinicianId: ctx.body.int('clinician_id'),
    startInput: ctx.body.str('start'),
  }, ctx.user);
  if (r.status === 404) throw new HttpError(404, 'That appointment does not exist.');
  if (r.status === 403) throw new HttpError(403, 'That appointment is not yours.');
  if (r.status !== 200) throw new HttpError(r.status, r.message || 'That appointment could not be moved.');
  ctx.redirect(303, `/appointments/${r.newId}`);
}

module.exports = (router) => {
  router.get('/appointments', listMine);
  router.get('/appointments/:id', appointmentPage);
  router.post('/appointments/:id/release', release);
  router.post('/appointments/:id/cancel', cancel);
  router.post('/appointments/:id/reschedule', reschedule);
};
