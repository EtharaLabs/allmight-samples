'use strict';
const { pool } = require('../db');
const web = require('../web');
const views = require('../views');
const domain = require('../domain');
const booking = require('../booking');
const partials = require('../partials');
const tz = require('../tz');
const config = require('../config');
const { html, money } = require('../util');
const { HttpError } = web;

// ------------------------------------------------------- availability API

async function availabilityApi(ctx) {
  const dateStr = ctx.query.str('date');
  const typeCode = ctx.query.str('type');
  const clinicianId = ctx.query.int('clinician_id');

  const clinician = clinicianId === null ? null : await domain.getClinician(pool, clinicianId);
  if (!clinician) throw new HttpError(404, 'That clinician does not exist.');
  const type = await domain.getType(pool, typeCode);
  if (!type) throw new HttpError(404, 'That appointment type does not exist.');
  if (!tz.isValidDateStr(dateStr)) throw new HttpError(400, 'The date must be given as YYYY-MM-DD.');

  const slots = await domain.computeSlots(pool, {
    clinician, type, dateStr, nowMs: Date.now(),
  });
  ctx.json(200, {
    clinician_id: clinician.id,
    type: type.code,
    date: dateStr,
    slots: slots.map((s) => ({
      start: tz.isoWithOffset(clinician.timezone, s.start),
      end: tz.isoWithOffset(clinician.timezone, s.end),
    })),
  });
}

// ------------------------------------------------------------ /book page

async function bookGet(ctx) {
  const clinicianId = ctx.query.int('clinician_id');
  const typeCode = ctx.query.str('type');
  const dateStr = ctx.query.str('date');
  const clinicians = await domain.listClinicians(pool, null);
  const types = await domain.listTypes(pool, true);
  const isPatient = ctx.user.role === 'patient';

  const search = partials.searchForm(ctx, {
    clinicians: clinicians.filter((c) => c.active), types,
    clinicianId, typeCode, date: dateStr,
  });

  if (clinicianId === null || !typeCode || !dateStr) {
    return views.page(ctx, 200, {
      title: 'Find a time',
      body: html`${search}<p class="muted">Choose a clinician, an appointment type and a date to see the times that are free.</p>`,
    });
  }

  const clinician = await domain.getClinician(pool, clinicianId);
  const type = await domain.getType(pool, typeCode);
  if (!clinician || !type) {
    return views.page(ctx, 404, {
      title: 'Find a time',
      body: html`${search}${views.msg('err', 'That clinician or appointment type does not exist.')}`,
    });
  }
  if (!tz.isValidDateStr(dateStr)) {
    return views.page(ctx, 400, {
      title: 'Find a time',
      body: html`${search}${views.msg('err', 'The date must be given as YYYY-MM-DD.')}`,
    });
  }

  const slots = await domain.computeSlots(pool, { clinician, type, dateStr, nowMs: Date.now() });
  const fee = await domain.feeFor(pool, type.id, dateStr);
  const deposit = fee ? domain.depositFor(fee) : null;
  const abbr = tz.zoneAbbr(clinician.timezone, tz.instantFromDateTime(clinician.timezone, dateStr, '12:00'));

  const list = slots.length
    ? html`<div class="slots">${slots.map((s) => {
      const label = `${tz.localTime(clinician.timezone, s.start)}`;
      if (!isPatient) return html`<div class="chip" style="padding:.5rem;text-align:center">${label}</div>`;
      return html`<form method="post" action="/book">
          ${views.csrfField(ctx)}
          <input type="hidden" name="clinician_id" value="${clinician.id}">
          <input type="hidden" name="type" value="${type.code}">
          <input type="hidden" name="start" value="${tz.isoWithOffset(clinician.timezone, s.start)}">
          <button type="submit" data-action="book-slot">${label}</button>
        </form>`;
    })}</div>`
    : partials.emptyNote('There are no free times for that clinician, type and date.');

  views.page(ctx, 200, {
    title: 'Find a time',
    body: html`${search}
      <div class="card">
        <h2>${type.name} with ${clinician.full_name}</h2>
        <dl class="kv">
          <dt>Clinic</dt><dd>${clinician.clinic_name}</dd>
          <dt>Date</dt><dd>${dateStr} — times shown in ${abbr} (local time at ${clinician.clinic_name})</dd>
          <dt>Appointment</dt><dd>${type.duration_minutes} minutes</dd>
          <dt>Deposit due</dt><dd>${deposit === null ? 'no fee is set for that date' : `${money(deposit)} of ${money(fee.fee_cents)}`}</dd>
        </dl>
        ${isPatient ? '' : html`<p class="small muted">Only patients can book from this page.</p>`}
        ${list}
      </div>`,
  });
}

async function bookPost(ctx) {
  if (ctx.user.role !== 'patient') throw new HttpError(403, 'Only patients can book from this page.');
  const clinicianId = ctx.body.int('clinician_id');
  const typeCode = ctx.body.str('type');
  const start = ctx.body.str('start');

  const result = await booking.holdAndCheckout({
    clinicianId, typeCode, startInput: start, patient: ctx.user, bookedBy: ctx.user.id,
  });
  if (!result.ok) {
    return views.page(ctx, result.status, {
      title: 'That slot is not available',
      body: html`${views.msg('err', result.message)}
        <p><a href="/book?clinician_id=${clinicianId === null ? '' : clinicianId}&type=${typeCode}&date=${start.slice(0, 10)}">Choose another time</a></p>`,
    });
  }
  ctx.redirect(303, result.checkoutUrl);
}

// --------------------------------------------------------------- waitlist

async function waitlistPage(ctx, { error, notice, status = 200 } = {}) {
  const entries = (await pool.query(
    `SELECT w.id, w.clinician_id, w.type_id, w.on_date, w.status, w.created_at,
            t.code AS type_code, t.name AS type_name,
            cu.full_name AS clinician_name, cl.name AS clinic_name, cl.timezone,
            o.id AS offer_id, o.start_utc, o.expires_at, o.status AS offer_status
       FROM app_waitlist w
       JOIN appointment_types t ON t.id = w.type_id
       JOIN clinicians c ON c.id = w.clinician_id
       JOIN users cu ON cu.id = c.user_id
       JOIN clinics cl ON cl.id = c.clinic_id
       LEFT JOIN LATERAL (
         SELECT id, start_utc, expires_at, status FROM app_offers
          WHERE entry_id = w.id ORDER BY id DESC LIMIT 1) o ON true
      WHERE w.patient_id = $1::int
      ORDER BY w.created_at DESC, w.id DESC`, [ctx.user.id])).rows;

  const clinicians = (await domain.listClinicians(pool, null)).filter((c) => c.active);
  const types = await domain.listTypes(pool, true);

  const rows = entries.map((e) => {
    const entryStatus = e.status === 'offered' && e.expires_at && e.expires_at.getTime() <= ctx.now ? 'expired' : e.status;
    return html`<div class="item" data-clinician-id="${e.clinician_id}" data-type="${e.type_code}" data-date="${tz.pgDateStr(e.on_date)}" data-entry-status="${entryStatus}">
      <span class="when">${tz.pgDateStr(e.on_date)}</span>
      <span class="grow">${e.type_name} (${e.type_code}) with ${e.clinician_name} · <span class="muted small">${e.clinic_name}</span></span>
      ${entryStatus === 'offered' && e.start_utc
        ? html`<span class="small">offered ${partials.fmtWhen(e.timezone, e.start_utc.getTime())}</span>`
        : ''}
      <span class="chip ${entryStatus === 'offered' ? 'warn' : entryStatus === 'booked' ? 'ok' : ''}">${entryStatus}</span>
    </div>`;
  });

  views.page(ctx, status, {
    title: 'Waitlist',
    body: html`
      ${views.msg('err', error)}
      ${notice ? views.msg('ok', notice) : ''}
      <div class="card">
        <h2>Join the waitlist</h2>
        <p class="small muted">If a slot frees up on that date, the first person waiting who can use it is offered it by email.
          The offer is held for ${Math.round(config.offerTtl / 60)} minutes.</p>
        <form method="post" action="/waitlist">
          ${views.csrfField(ctx)}
          <div class="row">
            <div class="field" style="flex:2 1 16rem">
              <label for="clinician_id">Clinician</label>
              ${partials.clinicianSelect('clinician_id', clinicians, ctx.body.get('clinician_id'))}
            </div>
            <div class="field" style="flex:2 1 14rem">
              <label for="type">Appointment type</label>
              ${partials.typeSelect('type', types, ctx.body.get('type'))}
            </div>
            <div class="field" style="flex:1 1 9rem">
              <label for="date">Date</label>
              <input type="date" id="date" name="date" value="${ctx.body.str('date')}">
            </div>
            <div class="field" style="flex:0 0 auto">
              <button type="submit" data-action="join-waitlist">Join the waitlist</button>
            </div>
          </div>
        </form>
      </div>
      <h2>Your entries</h2>
      ${rows.length ? html`<div class="list">${rows}</div>` : partials.emptyNote('You are not on any waitlist.')}`,
  });
}

async function waitlistGet(ctx) {
  if (ctx.user.role !== 'patient') throw new HttpError(403, 'Only patients use the waitlist.');
  return waitlistPage(ctx);
}

async function waitlistPost(ctx) {
  if (ctx.user.role !== 'patient') throw new HttpError(403, 'Only patients use the waitlist.');
  const clinicianId = ctx.body.int('clinician_id');
  const typeCode = ctx.body.str('type');
  const dateStr = ctx.body.str('date');

  const clinician = clinicianId === null ? null : await domain.getClinician(pool, clinicianId);
  if (!clinician) return waitlistPage(ctx, { status: 400, error: 'Please choose a clinician.' });
  const type = await domain.getType(pool, typeCode);
  if (!type) return waitlistPage(ctx, { status: 400, error: 'Please choose an appointment type.' });
  if (!tz.isValidDateStr(dateStr)) return waitlistPage(ctx, { status: 400, error: 'The date must be given as YYYY-MM-DD.' });

  const today = tz.localDate(clinician.timezone, ctx.now);
  const ahead = tz.daysBetween(today, dateStr);
  if (ahead < 0 || ahead > config.bookingHorizonDays) {
    return waitlistPage(ctx, {
      status: 400,
      error: `The date must be between today (${today}) and ${tz.addDays(today, config.bookingHorizonDays)} at that clinic.`,
    });
  }

  const dup = await pool.query(
    `SELECT id FROM app_waitlist
      WHERE patient_id=$1::int AND clinician_id=$2::int AND type_id=$3::int AND on_date=$4::date AND status='waiting'`,
    [ctx.user.id, clinician.id, type.id, dateStr]);
  if (dup.rows.length) {
    return waitlistPage(ctx, { status: 409, error: 'You are already waiting for that clinician, type and date.' });
  }
  try {
    await pool.query(
      `INSERT INTO app_waitlist(patient_id, clinician_id, type_id, on_date, status)
       VALUES ($1::int,$2::int,$3::int,$4::date,'waiting')`,
      [ctx.user.id, clinician.id, type.id, dateStr]);
  } catch (e) {
    return waitlistPage(ctx, { status: 409, error: 'You are already waiting for that clinician, type and date.' });
  }
  return waitlistPage(ctx, { notice: 'You are on the waitlist. We will email you if a slot opens up.' });
}

// ----------------------------------------------------------------- offers

async function offerGet(ctx) {
  const offer = await booking.findOfferByToken(pool, ctx.params.token);
  if (!offer) throw new HttpError(404, 'That offer does not exist.');
  if (offer.patient_id !== ctx.user.id) throw new HttpError(403, 'That offer is not yours.');
  const status = offer.effectiveStatus;
  const canAct = status === 'offered';
  const deposit = await (async () => {
    const dateStr = tz.localDate(offer.timezone, offer.startMs);
    const fee = await domain.feeFor(pool, offer.type_id, dateStr);
    return fee ? domain.depositFor(fee) : null;
  })();

  views.page(ctx, 200, {
    title: 'A slot opened up',
    body: html`
      <div class="card" data-offer-status="${status}" data-start="${tz.isoWithOffset(offer.timezone, offer.startMs)}" data-clinician-id="${offer.clinician_id}" data-type="${offer.type_code}">
        <h2>${offer.type_name} with ${offer.clinician_name}</h2>
        <dl class="kv">
          <dt>Clinic</dt><dd>${offer.clinic_name}</dd>
          <dt>When</dt><dd>${partials.fmtWhen(offer.timezone, offer.startMs)}</dd>
          <dt>Offer status</dt><dd>${status}</dd>
          <dt>Offer expires</dt><dd>${partials.fmtWhen(offer.timezone, offer.expiresMs)}${canAct ? ` (in about ${partials.minutesUntil(offer.expiresMs)})` : ''}</dd>
          <dt>Deposit</dt><dd>${deposit === null ? 'unknown' : money(deposit)}</dd>
        </dl>
        ${canAct
          ? html`<p>Accepting holds this slot for you for ${Math.round(config.holdTtl / 60)} minutes and takes you to the payment page for the deposit.
              The appointment is confirmed once the deposit is paid.</p>
            <div class="actions">
              <form method="post" action="/offers/${encodeURIComponent(ctx.params.token)}/accept">
                ${views.csrfField(ctx)}
                <button type="submit" data-action="accept-offer">Accept and pay the deposit</button>
              </form>
              <form method="post" action="/offers/${encodeURIComponent(ctx.params.token)}/decline">
                ${views.csrfField(ctx)}
                <button type="submit" data-action="decline-offer" class="secondary">Decline</button>
              </form>
            </div>`
          : html`${views.msg('info', status === 'accepted'
            ? 'You accepted this offer. See your appointments for the hold and the deposit.'
            : 'This offer is no longer open. You can join the waitlist again if you would like.')}
            <p><a href="/waitlist">Back to the waitlist</a></p>`}
      </div>`,
  });
}

async function offerAccept(ctx) {
  const result = await booking.acceptOffer(ctx.params.token, ctx.user);
  if (result.status === 303) return ctx.redirect(303, result.url);
  if (result.status === 404) throw new HttpError(404, 'That offer does not exist.');
  if (result.status === 403) throw new HttpError(403, 'That offer is not yours.');
  throw new HttpError(result.status === 200 ? 500 : result.status, result.message || 'That offer could not be accepted.');
}

async function offerDecline(ctx) {
  const result = await booking.declineOffer(ctx.params.token, ctx.user);
  if (result.status === 404) throw new HttpError(404, 'That offer does not exist.');
  if (result.status === 403) throw new HttpError(403, 'That offer is not yours.');
  if (result.status !== 200) throw new HttpError(result.status, result.message || 'That offer could not be declined.');
  views.page(ctx, 200, {
    title: 'Offer declined',
    body: html`${views.msg('ok', 'You declined the offer and the slot has been released.')}
      <p><a href="/waitlist">Back to the waitlist</a></p>`,
  });
}

module.exports = (router) => {
  router.get('/api/availability', availabilityApi, { anon: true });
  router.get('/book', bookGet);
  router.post('/book', bookPost);
  router.get('/waitlist', waitlistGet);
  router.post('/waitlist', waitlistPost);
  router.get('/offers/:token', offerGet);
  router.post('/offers/:token/accept', offerAccept);
  router.post('/offers/:token/decline', offerDecline);
};
