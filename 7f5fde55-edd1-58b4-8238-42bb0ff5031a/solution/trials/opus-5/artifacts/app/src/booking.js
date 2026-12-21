'use strict';
// Appointment operations: holds, confirmation, cancellation, rescheduling,
// the waitlist, and the payment side effects that go with them.

const crypto = require('node:crypto');
const { pool } = require('./db');
const domain = require('./domain');
const tz = require('./tz');
const config = require('./config');
const notify = require('./notify');
const payments = require('./payments');
const { randomToken, sha256hex, normEmail } = require('./util');

const LOCK_NS = 778811;

async function lockClinic(c, clinicId) {
  await c.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [LOCK_NS, clinicId]);
}

const APPT_SELECT = `
  SELECT a.id, a.patient_id, a.clinician_id, a.type_id, a.room_id, a.local_start, a.fold,
         a.status, a.deposit_cents, a.created_at,
         c.clinic_id, c.max_per_day, c.active AS clinician_active,
         cu.full_name AS clinician_name, cu.id AS clinician_user_id,
         cl.name AS clinic_name, cl.timezone,
         t.code AS type_code, t.name AS type_name, t.duration_minutes, t.buffer_minutes,
         t.room_type, t.active AS type_active,
         pu.full_name AS patient_name, pu.email AS patient_email, pu.active AS patient_active,
         r.name AS room_name,
         (aa.appointment_id IS NOT NULL) AS app_made,
         aa.hold_expires_at, aa.checkout_session_id, aa.checkout_url, aa.payment_intent,
         aa.paid_cents, aa.refund_cents, aa.refund_status, aa.cancelled_at,
         aa.rescheduled_to, aa.rescheduled_from, aa.booked_by, aa.start_utc
    FROM appointments a
    JOIN clinicians c ON c.id = a.clinician_id
    JOIN users cu ON cu.id = c.user_id
    JOIN clinics cl ON cl.id = c.clinic_id
    JOIN appointment_types t ON t.id = a.type_id
    JOIN users pu ON pu.id = a.patient_id
    LEFT JOIN rooms r ON r.id = a.room_id
    LEFT JOIN app_appointments aa ON aa.appointment_id = a.id`;

function decorate(row, nowMs) {
  if (!row) return null;
  row.startMs = domain.apptInstant(row);
  row.endMs = row.startMs + row.duration_minutes * domain.MIN;
  row.busyEndMs = row.startMs + (row.duration_minutes + row.buffer_minutes) * domain.MIN;
  row.effectiveStatus = domain.effectiveStatus(row, nowMs === undefined ? Date.now() : nowMs);
  row.localDate = tz.localDate(row.timezone, row.startMs);
  row.localTime = tz.localTime(row.timezone, row.startMs);
  row.abbr = tz.zoneAbbr(row.timezone, row.startMs);
  row.refund_cents = row.refund_cents === null || row.refund_cents === undefined ? 0 : row.refund_cents;
  row.refund_status = row.refund_status || 'none';
  row.paid_cents = row.paid_cents || 0;
  return row;
}

async function loadAppointment(q, id, nowMs) {
  if (!Number.isInteger(id)) return null;
  const r = await q.query(`${APPT_SELECT} WHERE a.id = $1::int`, [id]);
  return decorate(r.rows[0] || null, nowMs);
}

async function lockAppointmentRow(c, id) {
  await c.query('SELECT id FROM appointments WHERE id=$1::int FOR UPDATE', [id]);
}

function infoOf(appt) {
  return {
    clinicName: appt.clinic_name,
    clinicianName: appt.clinician_name,
    typeName: appt.type_name,
    typeCode: appt.type_code,
    timezone: appt.timezone,
    startMs: appt.startMs,
  };
}

function localStartLiteral(zone, startMs) {
  const p = tz.localParts(zone, startMs);
  return `${tz.pad(p.year, 4)}-${tz.pad(p.month)}-${tz.pad(p.day)} ${tz.pad(p.hour)}:${tz.pad(p.minute)}:${tz.pad(p.second)}`;
}

/** Insert a new appointment row the way the old system stored times (R12.2). */
async function insertAppointment(c, { patientId, clinicianId, typeId, roomId, zone, startMs, status, depositCents }) {
  const r = await c.query(
    `INSERT INTO appointments(patient_id, clinician_id, type_id, room_id, local_start, fold, status, deposit_cents)
     VALUES ($1::int,$2::int,$3::int,$4::int,$5::timestamp,$6::smallint,$7,$8::int) RETURNING id`,
    [patientId, clinicianId, typeId, roomId, localStartLiteral(zone, startMs), tz.foldFor(zone, startMs), status, depositCents]);
  return r.rows[0].id;
}

// ---------------------------------------------------------------- booking

/**
 * Hold a slot and start a Checkout Session (R6.1, R6.7).
 * Returns { ok, appointmentId, checkoutUrl, depositCents, holdExpiresAt } or { ok:false, status, message }.
 */
async function holdAndCheckout({ clinicianId, typeCode, startInput, patient, bookedBy, sendDepositEmail }) {
  const clinician = await domain.getClinician(pool, clinicianId);
  if (!clinician) return { ok: false, status: 409, message: 'That is not a bookable slot.' };
  const type = await domain.getType(pool, typeCode);
  if (!type) return { ok: false, status: 409, message: 'That is not a bookable slot.' };
  const startMs = tz.parseInstantInput(startInput, clinician.timezone);
  if (startMs === null) return { ok: false, status: 409, message: 'That is not a bookable slot.' };

  const dateStr = tz.localDate(clinician.timezone, startMs);

  let created;
  try {
    created = await pool.tx(async (c) => {
      await lockClinic(c, clinician.clinic_id);
      const slot = await domain.slotAt(c, { clinician, type, dateStr, nowMs: Date.now() }, startMs);
      if (!slot) return null;
      const fee = await domain.feeFor(c, type.id, dateStr);
      if (!fee) return null;
      const deposit = domain.depositFor(fee);
      const id = await insertAppointment(c, {
        patientId: patient.id, clinicianId: clinician.id, typeId: type.id, roomId: slot.roomId,
        zone: clinician.timezone, startMs, status: 'held', depositCents: deposit,
      });
      const holdExpires = new Date(Date.now() + config.holdTtl * 1000);
      await c.query(
        `INSERT INTO app_appointments(appointment_id, start_utc, hold_expires_at, booked_by)
         VALUES ($1::int,$2::timestamptz,$3::timestamptz,$4::int)`,
        [id, new Date(startMs), holdExpires, bookedBy || null]);
      return { id, deposit, holdExpires, roomId: slot.roomId };
    });
  } catch (e) {
    console.error('[book] hold failed', e.message);
    return { ok: false, status: 500, message: 'The booking could not be completed. Please try again.' };
  }
  if (!created) return { ok: false, status: 409, message: 'That slot is no longer available. Please choose another time.' };

  let session;
  try {
    session = await payments.createCheckoutSession({
      amountCents: created.deposit,
      productName: `${type.name} deposit (${type.code})`,
      customerEmail: normEmail(patient.email),
      appointmentId: created.id,
      successUrl: `${config.publicBaseUrl}/appointments/${created.id}?checkout=success`,
      cancelUrl: `${config.publicBaseUrl}/appointments/${created.id}?checkout=cancelled`,
      idempotencyKey: `checkout-appointment-${created.id}`,
    });
    if (!session || !session.url) throw new Error('provider returned no session url');
  } catch (e) {
    console.error('[book] checkout session failed', e.message);
    // R6.1: the hold is removed at once and the slot stays free.
    await pool.tx(async (c) => {
      await lockClinic(c, clinician.clinic_id);
      await c.query("UPDATE appointments SET status='released' WHERE id=$1::int AND status='held'", [created.id]);
      await c.query('UPDATE app_appointments SET hold_expires_at=now() WHERE appointment_id=$1::int', [created.id]);
      await runWaitlistTrigger(c, clinician.id, dateStr, Date.now());
    }).catch(() => {});
    return { ok: false, status: 502, message: 'We could not reach the payment provider, so the slot was not held. Please try again.' };
  }

  await pool.query(
    'UPDATE app_appointments SET checkout_session_id=$1, checkout_url=$2 WHERE appointment_id=$3::int',
    [session.id, session.url, created.id]);

  if (sendDepositEmail) {
    const appt = await loadAppointment(pool, created.id);
    await pool.tx(async (c) => notify.payYourDeposit(c, {
      patient,
      info: infoOf(appt),
      depositCents: created.deposit,
      appointmentId: created.id,
      checkoutUrl: session.url,
      holdExpiresAt: created.holdExpires.getTime(),
    }));
  }

  return {
    ok: true,
    appointmentId: created.id,
    checkoutUrl: session.url,
    depositCents: created.deposit,
    holdExpiresAt: created.holdExpires,
  };
}

// ------------------------------------------------------- release / expiry

async function releaseHold(appointmentId, actor) {
  const result = await pool.tx(async (c) => {
    await lockAppointmentRow(c, appointmentId);
    const appt = await loadAppointment(c, appointmentId);
    if (!appt) return { status: 404 };
    if (!appt.app_made) return { status: 409, message: 'This appointment cannot be changed here.' };
    if (actor && appt.patient_id !== actor.id) return { status: 403 };
    if (appt.effectiveStatus !== 'held') return { status: 409, message: 'This hold is no longer active.' };
    await lockClinic(c, appt.clinic_id);
    await c.query("UPDATE appointments SET status='released' WHERE id=$1::int", [appointmentId]);
    await c.query('UPDATE app_appointments SET hold_expires_at = LEAST(hold_expires_at, now()) WHERE appointment_id=$1::int', [appointmentId]);
    await runWaitlistTrigger(c, appt.clinician_id, appt.localDate, Date.now());
    return { status: 200, sessionId: appt.checkout_session_id };
  });
  if (result.status === 200 && result.sessionId) {
    payments.expireSession(result.sessionId).catch(() => {});
  }
  return result;
}

/** Expire holds whose time is up (R6.3) — called by the background worker. */
async function expireDueHolds() {
  const due = await pool.query(
    `SELECT a.id FROM appointments a JOIN app_appointments aa ON aa.appointment_id = a.id
      WHERE a.status = 'held' AND aa.hold_expires_at IS NOT NULL AND aa.hold_expires_at <= now()
      ORDER BY a.id LIMIT 200`);
  for (const row of due.rows) {
    let sessionId = null;
    try {
      sessionId = await pool.tx(async (c) => {
        await lockAppointmentRow(c, row.id);
        const appt = await loadAppointment(c, row.id);
        if (!appt || appt.status !== 'held') return null;
        if (appt.hold_expires_at && appt.hold_expires_at.getTime() > Date.now()) return null;
        await lockClinic(c, appt.clinic_id);
        await c.query("UPDATE appointments SET status='expired' WHERE id=$1::int", [row.id]);
        await runWaitlistTrigger(c, appt.clinician_id, appt.localDate, Date.now());
        return appt.checkout_session_id;
      });
    } catch (e) {
      console.error('[holds] expiry failed', row.id, e.message);
      continue;
    }
    if (sessionId) payments.expireSession(sessionId).catch(() => {});
  }
}

// ------------------------------------------------------------ confirmation

/** A verified checkout.session.completed (R6.4, R6.5). Runs inside a transaction. */
async function applyCheckoutCompleted(c, obj) {
  const idRaw = obj && obj.metadata ? obj.metadata.appointment_id : null;
  const apptId = idRaw !== null && idRaw !== undefined && /^\d+$/.test(String(idRaw).trim())
    ? parseInt(String(idRaw).trim(), 10) : null;
  if (!apptId) return { action: 'ignored' };
  await lockAppointmentRow(c, apptId);
  const appt = await loadAppointment(c, apptId);
  if (!appt || !appt.app_made) return { action: 'ignored' };
  if (String(obj.payment_status || '') !== 'paid') return { action: 'ignored' };

  const nowMs = Date.now();
  const live = appt.status === 'held' && appt.hold_expires_at && appt.hold_expires_at.getTime() > nowMs;

  if (live) {
    await c.query('UPDATE appointments SET status=$2 WHERE id=$1::int', [apptId, 'confirmed']);
    await c.query(
      'UPDATE app_appointments SET payment_intent=$2, paid_cents=$3::int WHERE appointment_id=$1::int',
      [apptId, obj.payment_intent || null, appt.deposit_cents]);
    const patient = { id: appt.patient_id, full_name: appt.patient_name, email: appt.patient_email, active: appt.patient_active };
    await notify.appointmentConfirmed(c, {
      patient, info: infoOf(appt), depositCents: appt.deposit_cents, appointmentId: apptId,
    });
    return { action: 'confirmed', appointmentId: apptId };
  }

  const expiredHold = appt.status === 'held';
  if (expiredHold || appt.status === 'expired' || appt.status === 'released') {
    if (expiredHold) await c.query("UPDATE appointments SET status='expired' WHERE id=$1::int", [apptId]);
    const amount = Number(obj.amount_total || 0);
    const intent = obj.payment_intent || null;
    if (amount > 0 && intent) {
      const key = `late-${apptId}-${obj.id || 'session'}`;
      const ins = await c.query(
        `INSERT INTO app_refund_jobs(appointment_id, idem_key, payment_intent, amount_cents)
         VALUES ($1::int,$2,$3,$4::int) ON CONFLICT (idem_key) DO NOTHING RETURNING id`,
        [apptId, key, intent, amount]);
      if (ins.rows.length) {
        await c.query(
          `UPDATE app_appointments SET refund_cents=$2::int, refund_status='pending', payment_intent=COALESCE(payment_intent,$3), paid_cents=$2::int
            WHERE appointment_id=$1::int`,
          [apptId, amount, intent]);
      }
    }
    return { action: 'refunded-late', appointmentId: apptId };
  }
  return { action: 'ignored' };
}

/** A verified refund.created (R7.5). Runs inside a transaction. */
async function applyRefundCreated(c, obj) {
  const idRaw = obj && obj.metadata ? obj.metadata.appointment_id : null;
  const apptId = idRaw !== null && idRaw !== undefined && /^\d+$/.test(String(idRaw).trim())
    ? parseInt(String(idRaw).trim(), 10) : null;
  if (!apptId) return { action: 'ignored' };
  await lockAppointmentRow(c, apptId);
  const appt = await loadAppointment(c, apptId);
  if (!appt || !appt.app_made) return { action: 'ignored' };
  const amount = Number(obj.amount || appt.refund_cents || 0);
  await c.query(
    "UPDATE app_appointments SET refund_status='refunded' WHERE appointment_id=$1::int AND refund_status <> 'none'",
    [apptId]);
  const job = await c.query(
    "UPDATE app_refund_jobs SET status='refunded', refund_id=$2 WHERE appointment_id=$1::int AND status <> 'refunded' RETURNING id",
    [apptId, obj.id || null]);
  const patient = { id: appt.patient_id, full_name: appt.patient_name, email: appt.patient_email, active: appt.patient_active };
  await notify.refundIssued(c, {
    patient, info: infoOf(appt), appointmentId: apptId, amountCents: amount,
    jobId: job.rows.length ? job.rows[0].id : `appt-${apptId}`,
  });
  return { action: 'refund-recorded', appointmentId: apptId };
}

// ------------------------------------------------------------ cancellation

async function cancelAppointment(appointmentId, actor) {
  return pool.tx(async (c) => {
    await lockAppointmentRow(c, appointmentId);
    const appt = await loadAppointment(c, appointmentId);
    if (!appt) return { status: 404 };
    const isPatient = actor.id === appt.patient_id;
    const isStaffHere = actor.role === 'admin'
      || ((actor.role === 'front_desk' || actor.role === 'manager') && Number(actor.clinic_id) === Number(appt.clinic_id));
    if (!isPatient && !isStaffHere) return { status: 403 };
    if (!appt.app_made) return { status: 409, message: 'Appointments from the old system cannot be cancelled here.' };
    if (appt.status === 'held') return { status: 409, message: 'This appointment is only held. Release the hold instead.' };
    if (appt.effectiveStatus !== 'confirmed') return { status: 409, message: 'This appointment is not confirmed, so it cannot be cancelled.' };
    const nowMs = Date.now();
    if (appt.startMs <= nowMs) return { status: 409, message: 'This appointment has already started and cannot be cancelled.' };

    const paid = appt.paid_cents || 0;
    const refund = (isPatient && !isStaffHere)
      ? domain.refundForCancellation(paid, nowMs, appt.startMs)
      : paid;

    await lockClinic(c, appt.clinic_id);
    await c.query("UPDATE appointments SET status='cancelled' WHERE id=$1::int", [appointmentId]);
    await c.query(
      `UPDATE app_appointments SET refund_cents=$2::int, refund_status=$3, cancelled_at=now(), cancelled_by=$4::int
        WHERE appointment_id=$1::int`,
      [appointmentId, refund, refund > 0 ? 'pending' : 'none', actor.id]);

    if (refund > 0 && appt.payment_intent) {
      await c.query(
        `INSERT INTO app_refund_jobs(appointment_id, idem_key, payment_intent, amount_cents)
         VALUES ($1::int,$2,$3,$4::int) ON CONFLICT (idem_key) DO NOTHING`,
        [appointmentId, `cancel-${appointmentId}`, appt.payment_intent, refund]);
    }

    const patient = { id: appt.patient_id, full_name: appt.patient_name, email: appt.patient_email, active: appt.patient_active };
    await notify.appointmentCancelled(c, {
      patient, info: infoOf(appt), appointmentId, refundCents: refund,
    });

    await runWaitlistTrigger(c, appt.clinician_id, appt.localDate, nowMs);
    return { status: 200, refundCents: refund, refundStatus: refund > 0 ? 'pending' : 'none' };
  });
}

// ------------------------------------------------------------- reschedule

async function rescheduleAppointment(appointmentId, { clinicianId, startInput }, actor) {
  return pool.tx(async (c) => {
    await lockAppointmentRow(c, appointmentId);
    const appt = await loadAppointment(c, appointmentId);
    if (!appt) return { status: 404 };
    if (appt.patient_id !== actor.id) return { status: 403 };
    if (!appt.app_made) return { status: 409, message: 'Appointments from the old system cannot be rescheduled here.' };
    if (appt.effectiveStatus !== 'confirmed') return { status: 409, message: 'Only a confirmed appointment can be rescheduled.' };
    const nowMs = Date.now();
    if (appt.startMs - nowMs < 24 * 3600000) {
      return { status: 409, message: 'An appointment can only be rescheduled 24 hours or more before it starts.' };
    }
    const newClinician = await domain.getClinician(c, clinicianId);
    if (!newClinician) return { status: 409, message: 'That clinician is not available.' };
    if (Number(newClinician.clinic_id) !== Number(appt.clinic_id)) {
      return { status: 409, message: 'The new clinician must work at the same clinic.' };
    }
    const startMs = tz.parseInstantInput(startInput, newClinician.timezone);
    if (startMs === null) return { status: 409, message: 'That is not a bookable slot.' };
    const dateStr = tz.localDate(newClinician.timezone, startMs);
    const type = await domain.getTypeById(c, appt.type_id);

    await lockClinic(c, appt.clinic_id);
    const slot = await domain.slotAt(c, {
      clinician: newClinician, type, dateStr, nowMs, ignoreAppointmentId: appointmentId,
    }, startMs);
    if (!slot) return { status: 409, message: 'That is not a bookable slot.' };

    const carried = appt.paid_cents || 0;
    const newId = await insertAppointment(c, {
      patientId: appt.patient_id, clinicianId: newClinician.id, typeId: appt.type_id, roomId: slot.roomId,
      zone: newClinician.timezone, startMs, status: 'confirmed', depositCents: carried,
    });
    await c.query(
      `INSERT INTO app_appointments(appointment_id, start_utc, payment_intent, paid_cents, rescheduled_from)
       VALUES ($1::int,$2::timestamptz,$3,$4::int,$5::int)`,
      [newId, new Date(startMs), appt.payment_intent, carried, appointmentId]);
    await c.query("UPDATE appointments SET status='rescheduled' WHERE id=$1::int", [appointmentId]);
    await c.query('UPDATE app_appointments SET rescheduled_to=$2::int WHERE appointment_id=$1::int', [appointmentId, newId]);

    const fresh = await loadAppointment(c, newId);
    const patient = { id: appt.patient_id, full_name: appt.patient_name, email: appt.patient_email, active: appt.patient_active };
    await notify.appointmentRescheduled(c, {
      patient, info: infoOf(fresh), appointmentId: newId, depositCents: carried,
    });

    await runWaitlistTrigger(c, appt.clinician_id, appt.localDate, nowMs);
    return { status: 200, newId };
  });
}

// ---------------------------------------------------------------- waitlist

/**
 * R9.2: after an occupying appointment of C on date D stops occupying, offer the
 * earliest slot to the first waiting entry whose type can use it. At most one offer.
 */
async function runWaitlistTrigger(c, clinicianId, dateStr, nowMs) {
  const clinician = await domain.getClinician(c, clinicianId);
  if (!clinician) return null;
  const entries = (await c.query(
    `SELECT w.id, w.patient_id, w.type_id FROM app_waitlist w
      WHERE w.clinician_id = $1::int AND w.on_date = $2::date AND w.status = 'waiting'
      ORDER BY w.created_at, w.id`, [clinicianId, dateStr])).rows;
  if (!entries.length) return null;

  for (const entry of entries) {
    const type = await domain.getTypeById(c, entry.type_id);
    if (!type) continue;
    const slots = await domain.computeSlots(c, { clinician, type, dateStr, nowMs });
    if (!slots.length) continue;
    const slot = slots[0];
    const token = randomToken(32);
    const expiresAt = new Date(nowMs + config.offerTtl * 1000);
    const ins = await c.query(
      `INSERT INTO app_offers(entry_id, token_hash, clinician_id, type_id, room_id, start_utc, on_date, expires_at)
       VALUES ($1::int,$2,$3::int,$4::int,$5::int,$6::timestamptz,$7::date,$8::timestamptz) RETURNING id`,
      [entry.id, sha256hex(token), clinicianId, type.id, slot.roomId, new Date(slot.start), dateStr, expiresAt]);
    const offerId = ins.rows[0].id;
    await c.query("UPDATE app_waitlist SET status='offered' WHERE id=$1::int", [entry.id]);
    const pu = await c.query('SELECT id, full_name, email, active FROM users WHERE id=$1::int', [entry.patient_id]);
    const patient = pu.rows[0];
    await notify.slotOpenedUp(c, {
      patient,
      info: {
        clinicName: clinician.clinic_name,
        clinicianName: clinician.full_name,
        typeName: type.name,
        typeCode: type.code,
        timezone: clinician.timezone,
        startMs: slot.start,
      },
      offerId, token, expiresAtMs: expiresAt.getTime(),
    });
    return { offerId, token, entryId: entry.id };
  }
  return null;
}

async function findOfferByToken(q, token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{16,128}$/.test(token)) return null;
  const r = await q.query(
    `SELECT o.*, w.patient_id, w.status AS entry_status, t.code AS type_code, t.name AS type_name,
            t.duration_minutes, t.buffer_minutes,
            c.clinic_id, cl.timezone, cl.name AS clinic_name, cu.full_name AS clinician_name
       FROM app_offers o
       JOIN app_waitlist w ON w.id = o.entry_id
       JOIN appointment_types t ON t.id = o.type_id
       JOIN clinicians c ON c.id = o.clinician_id
       JOIN users cu ON cu.id = c.user_id
       JOIN clinics cl ON cl.id = c.clinic_id
      WHERE o.token_hash = $1`, [sha256hex(token)]);
  const row = r.rows[0];
  if (!row) return null;
  row.startMs = row.start_utc.getTime();
  row.expiresMs = row.expires_at.getTime();
  row.effectiveStatus = row.status === 'offered' && row.expiresMs <= Date.now() ? 'expired' : row.status;
  return row;
}

async function acceptOffer(token, actor) {
  const outcome = await pool.tx(async (c) => {
    const offer = await findOfferByToken(c, token);
    if (!offer) return { status: 404 };
    if (offer.patient_id !== actor.id) return { status: 403 };
    if (offer.effectiveStatus !== 'offered') return { status: 409, message: 'This offer is no longer open.' };
    await lockClinic(c, offer.clinic_id);
    const recheck = await c.query("SELECT status, expires_at FROM app_offers WHERE id=$1::int FOR UPDATE", [offer.id]);
    const row = recheck.rows[0];
    if (!row || row.status !== 'offered' || row.expires_at.getTime() <= Date.now()) {
      return { status: 409, message: 'This offer is no longer open.' };
    }
    const clinician = await domain.getClinician(c, offer.clinician_id);
    const dateStr = tz.localDate(clinician.timezone, offer.startMs);
    const fee = await domain.feeFor(c, offer.type_id, dateStr);
    if (!fee) return { status: 409, message: 'This appointment type cannot be booked on that date.' };
    const deposit = domain.depositFor(fee);
    const id = await insertAppointment(c, {
      patientId: offer.patient_id, clinicianId: offer.clinician_id, typeId: offer.type_id,
      roomId: offer.room_id, zone: clinician.timezone, startMs: offer.startMs,
      status: 'held', depositCents: deposit,
    });
    const holdExpires = new Date(Date.now() + config.holdTtl * 1000);
    await c.query(
      `INSERT INTO app_appointments(appointment_id, start_utc, hold_expires_at)
       VALUES ($1::int,$2::timestamptz,$3::timestamptz)`,
      [id, new Date(offer.startMs), holdExpires]);
    await c.query("UPDATE app_offers SET status='accepted', appointment_id=$2::int WHERE id=$1::int", [offer.id, id]);
    await c.query("UPDATE app_waitlist SET status='booked' WHERE id=$1::int", [offer.entry_id]);
    return { status: 200, appointmentId: id, depositCents: deposit, clinician, offer };
  });

  if (outcome.status !== 200) return outcome;

  const appt = await loadAppointment(pool, outcome.appointmentId);
  try {
    const session = await payments.createCheckoutSession({
      amountCents: outcome.depositCents,
      productName: `${appt.type_name} deposit (${appt.type_code})`,
      customerEmail: normEmail(appt.patient_email),
      appointmentId: outcome.appointmentId,
      successUrl: `${config.publicBaseUrl}/appointments/${outcome.appointmentId}?checkout=success`,
      cancelUrl: `${config.publicBaseUrl}/appointments/${outcome.appointmentId}?checkout=cancelled`,
      idempotencyKey: `checkout-appointment-${outcome.appointmentId}`,
    });
    if (!session || !session.url) throw new Error('provider returned no session url');
    await pool.query(
      'UPDATE app_appointments SET checkout_session_id=$1, checkout_url=$2 WHERE appointment_id=$3::int',
      [session.id, session.url, outcome.appointmentId]);
    return { status: 303, url: session.url, appointmentId: outcome.appointmentId };
  } catch (e) {
    console.error('[offer] checkout session failed', e.message);
    await pool.tx(async (c) => {
      await c.query("UPDATE appointments SET status='released' WHERE id=$1::int AND status='held'", [outcome.appointmentId]);
      await c.query('UPDATE app_appointments SET hold_expires_at=now() WHERE appointment_id=$1::int', [outcome.appointmentId]);
    }).catch(() => {});
    return { status: 502, message: 'We could not reach the payment provider. Please try again.' };
  }
}

async function declineOffer(token, actor) {
  return pool.tx(async (c) => {
    const offer = await findOfferByToken(c, token);
    if (!offer) return { status: 404 };
    if (offer.patient_id !== actor.id) return { status: 403 };
    if (offer.effectiveStatus !== 'offered') return { status: 409, message: 'This offer is no longer open.' };
    await lockClinic(c, offer.clinic_id);
    const r = await c.query(
      "UPDATE app_offers SET status='declined' WHERE id=$1::int AND status='offered' RETURNING id", [offer.id]);
    if (!r.rows.length) return { status: 409, message: 'This offer is no longer open.' };
    await c.query("UPDATE app_waitlist SET status='declined' WHERE id=$1::int", [offer.entry_id]);
    const dateStr = tz.localDate(offer.timezone, offer.startMs);
    await runWaitlistTrigger(c, offer.clinician_id, dateStr, Date.now());
    return { status: 200 };
  });
}

/** Offers whose time is up free their slot, which is itself a trigger (R9.5). */
async function expireDueOffers() {
  const due = await pool.query(
    "SELECT id FROM app_offers WHERE status='offered' AND expires_at <= now() ORDER BY id LIMIT 200");
  for (const row of due.rows) {
    try {
      await pool.tx(async (c) => {
        const r = await c.query(
          "SELECT * FROM app_offers WHERE id=$1::int AND status='offered' AND expires_at <= now() FOR UPDATE", [row.id]);
        const offer = r.rows[0];
        if (!offer) return;
        const clinician = await domain.getClinician(c, offer.clinician_id);
        await lockClinic(c, clinician.clinic_id);
        await c.query("UPDATE app_offers SET status='expired' WHERE id=$1::int", [offer.id]);
        await c.query("UPDATE app_waitlist SET status='expired' WHERE id=$1::int AND status='offered'", [offer.entry_id]);
        const dateStr = tz.localDate(clinician.timezone, offer.start_utc.getTime());
        await runWaitlistTrigger(c, offer.clinician_id, dateStr, Date.now());
      });
    } catch (e) {
      console.error('[offers] expiry failed', row.id, e.message);
    }
  }
}

module.exports = {
  APPT_SELECT, decorate, loadAppointment, lockClinic, lockAppointmentRow, insertAppointment,
  localStartLiteral, infoOf, holdAndCheckout, releaseHold, expireDueHolds,
  applyCheckoutCompleted, applyRefundCreated, cancelAppointment, rescheduleAppointment,
  runWaitlistTrigger, findOfferByToken, acceptOffer, declineOffer, expireDueOffers,
};
