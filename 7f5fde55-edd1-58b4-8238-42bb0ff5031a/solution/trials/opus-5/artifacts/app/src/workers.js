'use strict';
// Background work that must survive restarts: sending queued email, expiring
// holds and offers, and retrying refunds until the provider accepts them.

const { pool } = require('./db');
const config = require('./config');
const mail = require('./mail');
const payments = require('./payments');
const booking = require('./booking');

let running = false;
let timer = null;

async function sendPendingEmails() {
  const r = await pool.query(
    `SELECT id, to_email, to_name, subject, body FROM app_emails
      WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY id LIMIT 25`);
  for (const row of r.rows) {
    // Claim it first so a restart in the middle cannot send it twice in parallel.
    const claim = await pool.query(
      `UPDATE app_emails SET status='sending', attempts = attempts + 1
        WHERE id=$1::int AND status='pending' RETURNING id`, [row.id]);
    if (!claim.rows.length) continue;
    try {
      await mail.sendMail({
        toEmail: row.to_email, toName: row.to_name, subject: row.subject, body: row.body,
      });
      await pool.query("UPDATE app_emails SET status='sent', sent_at=now() WHERE id=$1::int", [row.id]);
    } catch (e) {
      console.error('[mail] send failed', row.id, e.message);
      await pool.query(
        `UPDATE app_emails SET status='pending', next_attempt_at = now() + interval '10 seconds'
          WHERE id=$1::int`, [row.id]);
    }
  }
}

/** Anything claimed by a process that died is retried (R13.6). */
async function requeueStuckEmails() {
  await pool.query("UPDATE app_emails SET status='pending', next_attempt_at=now() WHERE status='sending'");
}

async function retryRefunds() {
  const r = await pool.query(
    `SELECT id, appointment_id, idem_key, payment_intent, amount_cents FROM app_refund_jobs
      WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY id LIMIT 25`);
  for (const job of r.rows) {
    try {
      const refund = await payments.createRefund({
        paymentIntent: job.payment_intent,
        amountCents: job.amount_cents,
        appointmentId: job.appointment_id,
        idempotencyKey: job.idem_key,
      });
      await pool.query(
        "UPDATE app_refund_jobs SET status='accepted', refund_id=$2 WHERE id=$1::int AND status='pending'",
        [job.id, refund && refund.id ? refund.id : null]);
    } catch (e) {
      console.error('[refund] attempt failed', job.id, e.message);
      await pool.query(
        `UPDATE app_refund_jobs SET attempts = attempts + 1,
                next_attempt_at = now() + interval '10 seconds'
          WHERE id=$1::int`, [job.id]);
    }
  }
}

async function tick() {
  if (running) return;
  running = true;
  try {
    await booking.expireDueHolds();
  } catch (e) { console.error('[worker] holds', e.message); }
  try {
    await booking.expireDueOffers();
  } catch (e) { console.error('[worker] offers', e.message); }
  try {
    await retryRefunds();
  } catch (e) { console.error('[worker] refunds', e.message); }
  try {
    await sendPendingEmails();
  } catch (e) { console.error('[worker] mail', e.message); }
  running = false;
}

function start() {
  requeueStuckEmails().catch(() => {});
  timer = setInterval(() => { tick().catch(() => {}); }, 2000);
  if (timer.unref) timer.unref();
  tick().catch(() => {});
}

function stop() { if (timer) clearInterval(timer); }

/** Register the webhook endpoint with the provider (R6.6). Retries until it lands. */
async function registerWebhookEndpoint() {
  const url = `${config.publicBaseUrl}/webhooks/payments`;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const ep = await payments.registerWebhook(url);
      console.log('[payments] webhook endpoint registered', ep && ep.id ? ep.id : '');
      return ep;
    } catch (e) {
      console.error('[payments] webhook registration failed', e.message);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  return null;
}

module.exports = { start, stop, tick, registerWebhookEndpoint, sendPendingEmails, retryRefunds };
