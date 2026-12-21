'use strict';
const crypto = require('crypto');
const db = require('../db');
const payments = require('../payments');
const emails = require('./emails');
const mailer = require('../mailer');

/**
 * Record a refund that is owed and mark the ticket `refund_pending`.
 * The money is sent to the provider by `processPending()`.
 */
async function createTicketRefund(tx, { ticket, orderId, eventId, amountCents, kind, notify, paymentIntentId }) {
  if (!(amountCents > 0)) return null;
  const idempotencyKey = `rf_${crypto.randomUUID()}`;
  const row = await tx.one(
    `insert into app_refunds
       (ticket_id, order_id, event_id, kind, amount_cents, idempotency_key,
        payment_intent_id, status, notify)
     values ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)
     returning id`,
    [ticket.id, orderId, eventId, kind, amountCents, idempotencyKey,
      paymentIntentId || null, notify || 'refund'],
  );
  await tx.query(
    `update app_tickets set status = 'refund_pending' where id = $1 and status = 'valid'`,
    [ticket.id],
  );
  return row.id;
}

/** R8.4: one refund of the whole payment, not tied to a ticket. */
async function createLatePaymentRefund(tx, { orderId, eventId, amountCents, paymentIntentId }) {
  const idempotencyKey = `rf_${crypto.randomUUID()}`;
  const row = await tx.one(
    `insert into app_refunds
       (ticket_id, order_id, event_id, kind, amount_cents, idempotency_key,
        payment_intent_id, status, notify)
     values (null, $1, $2, 'late_payment', $3, $4, $5, 'pending', 'none')
     returning id`,
    [orderId, eventId, amountCents, idempotencyKey, paymentIntentId || null],
  );
  return row.id;
}

let working = false;

/**
 * Send every refund that has not reached the provider yet. On any failure the
 * same request is retried with the same Idempotency-Key soon afterwards
 * (R10.1), so the provider performs each refund exactly once.
 */
async function processPending() {
  if (working) return;
  working = true;
  try {
    const pending = await db.rows(
      `select id, ticket_id, order_id, amount_cents, idempotency_key, payment_intent_id, attempts
         from app_refunds
        where status = 'pending' and next_attempt_at <= now()
        order by id limit 50`,
    );
    // Send them side by side so one slow call cannot hold the others past the
    // 10-second retry budget of R10.1.
    await Promise.all(pending.map((refund) => sendOne(refund).catch(() => {})));
  } catch (err) {
    // try again on the next tick
  } finally {
    working = false;
  }
}

/**
 * How long to wait before trying a failed refund again. R10.1 asks for a
 * retry well inside ten seconds, so the first attempts come three seconds
 * apart; something the provider keeps rejecting then backs off to five-minute
 * intervals instead of hammering it for ever.
 */
function retryDelaySeconds(attempts) {
  if (attempts <= 10) return 3;
  return Math.min(300, 3 * 2 ** Math.min(attempts - 10, 7));
}

/** One attempt at one refund; failures are rescheduled a few seconds later. */
async function sendOne(refund) {
  const delay = retryDelaySeconds(Number(refund.attempts || 0) + 1);
  let paymentIntentId = refund.payment_intent_id;
  if (!paymentIntentId) {
    const order = await db.one(
      'select payment_intent_id from app_orders where id = $1', [refund.order_id]);
    paymentIntentId = order ? order.payment_intent_id : null;
  }
  if (!paymentIntentId) {
    await db.query(
      `update app_refunds
          set attempts = attempts + 1,
              next_attempt_at = now() + make_interval(secs => $2),
              last_error = 'no payment to refund'
        where id = $1`,
      [refund.id, delay],
    );
    return;
  }
  try {
    const result = await payments.createRefund({
      paymentIntent: paymentIntentId,
      amount: refund.amount_cents,
      metadata: refund.ticket_id ? { ticket_id: String(refund.ticket_id) } : undefined,
      idempotencyKey: refund.idempotency_key,
    });
    await db.query(
      `update app_refunds
          set status = case when status = 'pending' then 'sent' else status end,
              provider_refund_id = coalesce(provider_refund_id, $2),
              payment_intent_id = coalesce(payment_intent_id, $3),
              attempts = attempts + 1,
              last_error = null
        where id = $1`,
      [refund.id, result && result.id ? result.id : null, paymentIntentId],
    );
    // The provider already tells us here that the money has gone back, so the
    // refund is finished now rather than whenever its event turns up. The
    // `refund.created` event does the same thing again, harmlessly (R10.4).
    if (result && result.id && result.status === 'succeeded') {
      await completeFromProvider(result);
    }
  } catch (err) {
    // R10.1: the very same request, with the same Idempotency-Key, goes out
    // again well inside ten seconds.
    await db.query(
      `update app_refunds
          set attempts = attempts + 1,
              next_attempt_at = now() + make_interval(secs => $2),
              last_error = $3
        where id = $1 and status = 'pending'`,
      [refund.id, delay, String(err && err.message ? err.message : err).slice(0, 400)],
    );
  }
}

let reconciling = false;

/**
 * Backstop for a `refund.created` event that never arrives (R10.4): ask the
 * provider about every refund it has been holding for a while and finish it
 * here. Asking again about a refund that is already finished changes nothing.
 */
async function reconcileSent() {
  if (reconciling) return;
  reconciling = true;
  try {
    const rows = await db.rows(
      `select id, provider_refund_id from app_refunds
        where status = 'sent' and provider_refund_id is not null
          and next_attempt_at <= now() - interval '10 seconds'
        order by id limit 20`,
    );
    for (const row of rows) {
      // Space the questions out even when the answer is not the one we want.
      await db.query('update app_refunds set next_attempt_at = now() where id = $1', [row.id]);
      try {
        const remote = await payments.getRefund(row.provider_refund_id);
        if (remote && remote.status === 'succeeded') {
          await completeFromProvider(remote);
        } else if (remote && remote.status) {
          await db.query(
            `update app_refunds set last_error = $2 where id = $1 and status = 'sent'`,
            [row.id, `provider reports ${String(remote.status).slice(0, 60)}`],
          );
        }
      } catch (err) {
        // The next sweep asks again.
      }
    }
  } catch (err) {
    // try again on the next tick
  } finally {
    reconciling = false;
  }
}

/**
 * Find the row a provider refund belongs to and lock it.
 *
 * The event can overtake the reply to the POST that caused it, so the row may
 * not carry the provider's id yet. Each lookup below runs on its own snapshot,
 * and the identifier is looked for again after the fallback, so a reply landing
 * in the middle of this cannot hide the row from either search.
 */
async function findRefund(tx, refundId, amount, metaTicket) {
  const byId = () => tx.one('select id from app_refunds where provider_refund_id = $1', [refundId]);
  let found = await byId();
  if (!found) {
    found = await tx.one(
      `select id from app_refunds
        where provider_refund_id is null
          and status in ('pending','sent')
          and amount_cents = $1
          and ((ticket_id is null and $2::bigint is null) or ticket_id = $2::bigint)
        order by id limit 1`,
      [Number.isFinite(amount) ? amount : -1, Number.isFinite(metaTicket) ? metaTicket : null],
    );
  }
  if (!found) found = await byId();
  if (!found) return null;

  const refund = await tx.one('select * from app_refunds where id = $1 for update', [found.id]);
  if (!refund) return null;
  // Someone else claimed this row for a different refund while we waited.
  if (refund.provider_refund_id && refund.provider_refund_id !== refundId) return null;
  if (!refund.provider_refund_id) {
    await tx.query('update app_refunds set provider_refund_id = $2 where id = $1',
      [refund.id, refundId]);
    refund.provider_refund_id = refundId;
  }
  return refund;
}

/**
 * A verified `refund.created` event arrived: finish the refund exactly once
 * (R10.4). Duplicate or out-of-order deliveries change nothing more.
 */
async function completeFromProvider(providerRefund) {
  if (!providerRefund || !providerRefund.id) return;
  const refundId = String(providerRefund.id);
  const metaTicket = providerRefund.metadata && providerRefund.metadata.ticket_id
    ? Number(providerRefund.metadata.ticket_id) : null;
  const amount = Number(providerRefund.amount);

  const outcome = await db.transaction(async (tx) => {
    const refund = await findRefund(tx, refundId, amount, metaTicket);
    if (!refund || refund.status === 'completed') return null;

    await tx.query(
      `update app_refunds set status = 'completed', completed_at = now() where id = $1`,
      [refund.id],
    );

    if (!refund.ticket_id) return null; // late-payment refund: no ticket, no email

    const ticket = await tx.one(
      `select t.id, t.status, t.order_id, t.event_id, t.seat_id, t.total_cents
         from app_tickets t where t.id = $1 for update`,
      [refund.ticket_id],
    );
    if (ticket) {
      await tx.query(`update app_tickets set status = 'refunded' where id = $1`, [ticket.id]);
    }
    if (refund.notify !== 'refund') return null;

    const info = await tx.one(
      `select o.buyer_user_id, u.email as buyer_email, u.full_name as buyer_name,
              e.name as event_name,
              sec.code || '-' || s.row_label || '-' || s.seat_number as seat_label
         from app_tickets t
         join app_orders o on o.id = t.order_id
         join users u on u.id = o.buyer_user_id
         join events e on e.id = t.event_id
         join seats s on s.id = t.seat_id
         join sections sec on sec.id = s.section_id
        where t.id = $1`,
      [refund.ticket_id],
    );
    if (info) {
      await emails.sendRefundCompleted(tx, {
        toEmail: String(info.buyer_email).trim(),
        toName: info.buyer_name,
        refundId: refund.id,
        amountCents: refund.amount_cents,
        seatLabel: info.seat_label,
        eventName: info.event_name,
      });
    }
    return { eventId: refund.event_id };
  });

  mailer.scheduleFlush();
  return outcome;
}

module.exports = {
  createTicketRefund,
  createLatePaymentRefund,
  processPending,
  reconcileSent,
  completeFromProvider,
};
