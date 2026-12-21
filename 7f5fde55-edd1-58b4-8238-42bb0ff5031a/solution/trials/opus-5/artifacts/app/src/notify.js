'use strict';
// Email composition and the outbox. Every message is enqueued inside the same
// transaction as the change that caused it, with a unique key, so a message is
// never sent twice however often a delivery or a restart is retried.

const tz = require('./tz');
const config = require('./config');
const { money, normEmail } = require('./util');

async function enqueue(q, { key, toEmail, toName, subject, body }) {
  const r = await q.query(
    `INSERT INTO app_emails(dedupe_key, to_email, to_name, subject, body)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [key, normEmail(toEmail), String(toName || ''), subject, body]);
  return r.rows.length > 0;
}

/** Only active users may receive email (R1.1). */
async function enqueueToUser(q, user, { key, subject, body }) {
  if (!user || user.active === false) return false;
  return enqueue(q, { key, toEmail: user.email, toName: user.full_name, subject, body });
}

function when(zone, startMs) {
  return {
    date: tz.localDate(zone, startMs),
    time: tz.localTime(zone, startMs),
    abbr: tz.zoneAbbr(zone, startMs),
  };
}

function appointmentLines(info) {
  const w = when(info.timezone, info.startMs);
  return [
    `Clinic: ${info.clinicName}`,
    `Clinician: ${info.clinicianName}`,
    `Appointment: ${info.typeName} (${info.typeCode})`,
    `Date: ${w.date}`,
    `Time: ${w.time} ${w.abbr} (local time at ${info.clinicName})`,
  ];
}

function signature() {
  return ['', 'Harborview Physio', config.publicBaseUrl];
}

async function appointmentConfirmed(q, { patient, info, depositCents, appointmentId }) {
  const body = [
    `Hello ${patient.full_name},`,
    '',
    'Your appointment is confirmed.',
    '',
    ...appointmentLines(info),
    `Deposit paid: ${money(depositCents)}`,
    '',
    `You can see it at ${config.publicBaseUrl}/appointments/${appointmentId}`,
    ...signature(),
  ].join('\n');
  return enqueueToUser(q, patient, {
    key: `confirmed:${appointmentId}`,
    subject: `Appointment confirmed for ${when(info.timezone, info.startMs).date} ${when(info.timezone, info.startMs).time}`,
    body,
  });
}

async function payYourDeposit(q, { patient, info, depositCents, appointmentId, checkoutUrl, holdExpiresAt }) {
  const w = when(info.timezone, info.startMs);
  const expiry = when(info.timezone, holdExpiresAt);
  const body = [
    `Hello ${patient.full_name},`,
    '',
    'We have held an appointment for you. To confirm it, please pay the deposit.',
    '',
    ...appointmentLines(info),
    `Deposit due: ${money(depositCents)}`,
    '',
    `Pay here: ${checkoutUrl}`,
    `This hold expires at ${expiry.date} ${expiry.time} ${expiry.abbr}. After that the slot is released.`,
    '',
    `Appointment page: ${config.publicBaseUrl}/appointments/${appointmentId}`,
    ...signature(),
  ].join('\n');
  return enqueueToUser(q, patient, {
    key: `deposit:${appointmentId}`,
    subject: `Pay your deposit for your appointment on ${w.date} at ${w.time}`,
    body,
  });
}

async function appointmentCancelled(q, { patient, info, appointmentId, refundCents }) {
  const w = when(info.timezone, info.startMs);
  const body = [
    `Hello ${patient.full_name},`,
    '',
    'Your appointment has been cancelled.',
    '',
    ...appointmentLines(info),
    '',
    refundCents > 0
      ? `Refund: ${money(refundCents)} will be returned to the card you paid with.`
      : 'Refund: none. No refund is due for this cancellation.',
    ...signature(),
  ].join('\n');
  return enqueueToUser(q, patient, {
    key: `cancelled:${appointmentId}`,
    subject: `Appointment cancelled: ${w.date} ${w.time}`,
    body,
  });
}

async function refundIssued(q, { patient, info, appointmentId, amountCents, jobId }) {
  const body = [
    `Hello ${patient.full_name},`,
    '',
    `Refund issued: ${money(amountCents)}.`,
    '',
    ...appointmentLines(info),
    '',
    'The refund has been sent to the card you paid with.',
    ...signature(),
  ].join('\n');
  return enqueueToUser(q, patient, {
    key: `refunded:${jobId || appointmentId}`,
    subject: `Refund issued: ${money(amountCents)}`,
    body,
  });
}

async function appointmentRescheduled(q, { patient, info, appointmentId, depositCents }) {
  const w = when(info.timezone, info.startMs);
  const body = [
    `Hello ${patient.full_name},`,
    '',
    'Your appointment has been rescheduled.',
    '',
    'New details:',
    ...appointmentLines(info),
    `Deposit already paid: ${money(depositCents)}`,
    '',
    `Appointment page: ${config.publicBaseUrl}/appointments/${appointmentId}`,
    ...signature(),
  ].join('\n');
  return enqueueToUser(q, patient, {
    key: `rescheduled:${appointmentId}`,
    subject: `Appointment rescheduled to ${w.date} at ${w.time}`,
    body,
  });
}

async function slotOpenedUp(q, { patient, info, offerId, token, expiresAtMs }) {
  const w = when(info.timezone, info.startMs);
  const exp = when(info.timezone, expiresAtMs);
  const body = [
    `Hello ${patient.full_name},`,
    '',
    'A slot opened up for an appointment you are waiting for.',
    '',
    ...appointmentLines(info),
    '',
    `Accept or decline here: ${config.publicBaseUrl}/offers/${token}`,
    `This offer expires at ${exp.date} ${exp.time} ${exp.abbr}.`,
    'Accepting holds the slot for you while you pay the deposit.',
    ...signature(),
  ].join('\n');
  return enqueueToUser(q, patient, {
    key: `offer:${offerId}`,
    subject: `A slot opened up on ${w.date} at ${w.time}`,
    body,
  });
}

async function appointmentReminder(q, { patient, info, appointmentId }) {
  const w = when(info.timezone, info.startMs);
  const body = [
    `Hello ${patient.full_name},`,
    '',
    'This is a reminder of your upcoming appointment.',
    '',
    ...appointmentLines(info),
    '',
    `Appointment page: ${config.publicBaseUrl}/appointments/${appointmentId}`,
    ...signature(),
  ].join('\n');
  return enqueueToUser(q, patient, {
    key: `reminder:${appointmentId}`,
    subject: `Appointment reminder for ${w.date} at ${w.time}`,
    body,
  });
}

async function passwordReset(q, { user, token, tokenHash, expiresAtMs }) {
  const body = [
    `Hello ${user.full_name},`,
    '',
    'Someone asked to set a password for your Harborview Physio account.',
    '',
    `Use this link: ${config.publicBaseUrl}/password-reset/${token}`,
    '',
    `The link can be used once and expires at ${new Date(expiresAtMs).toISOString().replace('T', ' ').slice(0, 19)} UTC.`,
    'If this was not you, you can ignore this message.',
    ...signature(),
  ].join('\n');
  return enqueueToUser(q, user, {
    key: `reset:${tokenHash}`,
    subject: 'Set your Harborview Physio password',
    body,
  });
}

module.exports = {
  enqueue, enqueueToUser, appointmentConfirmed, payYourDeposit, appointmentCancelled,
  refundIssued, appointmentRescheduled, slotOpenedUp, appointmentReminder, passwordReset,
  appointmentLines, when,
};
