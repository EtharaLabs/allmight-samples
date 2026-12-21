'use strict';
const db = require('../db');
const config = require('../config');
const payments = require('../payments');
const money = require('../money');
const mailer = require('../mailer');
const secrets = require('../secrets');
const emails = require('./emails');
const ordersModel = require('./orders');
const eventsModel = require('./events');
const refundsModel = require('./refunds');

/** R8.1: start (or re-use) the Checkout Session for a pending order. */
async function startPayment(order, user) {
  if (order.effectiveStatus !== 'pending') {
    return { ok: false, message: 'This order can no longer be paid for.' };
  }
  if (order.row.checkout_session_id && order.row.checkout_url) {
    await db.query(`update app_orders set pay_started_at = coalesce(pay_started_at, now()) where id = $1`,
      [order.id]);
    return { ok: true, url: order.row.checkout_url };
  }
  const orderUrl = `${config.publicBaseUrl}/orders/${order.id}`;
  let session;
  try {
    session = await payments.createCheckoutSession({
      amountTotal: order.pricing.totalCents,
      productName: `${order.event.name} — ${order.lines.length} ticket${order.lines.length === 1 ? '' : 's'}`,
      successUrl: `${orderUrl}?paid=1`,
      cancelUrl: `${orderUrl}?cancelled=1`,
      metadata: { order_id: String(order.id) },
      customerEmail: undefined,
      idempotencyKey: `order-${order.id}-${order.pricing.totalCents}`,
    });
  } catch (err) {
    return { ok: false, message: 'The card payment service did not answer. Please try again.' };
  }
  if (!session || !session.id || !session.url) {
    return { ok: false, message: 'The card payment service did not answer. Please try again.' };
  }
  const updated = await db.one(
    `update app_orders
        set checkout_session_id = coalesce(checkout_session_id, $2),
            checkout_url = coalesce(checkout_url, $3),
            pay_started_at = coalesce(pay_started_at, now())
      where id = $1
      returning checkout_url`,
    [order.id, session.id, session.url],
  );
  return { ok: true, url: updated.checkout_url || session.url };
}

/** Issue one ticket per seat and send the confirmation (R8.3, R8.5). */
async function issueTickets(tx, orderId) {
  const order = await ordersModel.load(orderId, tx);
  const buyer = await tx.one('select id, email, full_name from users where id = $1', [order.buyerUserId]);
  const created = [];
  for (const line of order.lines) {
    const row = await tx.one(
      `insert into app_tickets
         (order_id, event_id, seat_id, holder_email, holder_name, status,
          face_cents, discount_cents, service_fee_cents, facility_fee_cents,
          tax_cents, total_cents, token_version)
       values ($1, $2, $3, $4, $5, 'valid', $6, $7, $8, $9, $10, $11, 1)
       returning id, token_version`,
      [orderId, order.eventId, line.seatId, String(buyer.email).trim(), buyer.full_name,
        line.faceCents, line.discountCents, line.serviceFeeCents, line.facilityFeeCents,
        line.taxCents, line.totalCents],
    );
    created.push({
      id: Number(row.id),
      label: line.label,
      token: secrets.makeTicketToken(Number(row.id), row.token_version),
    });
  }
  await emails.sendOrderConfirmation(tx, {
    toEmail: String(buyer.email).trim(),
    toName: buyer.full_name,
    order: { id: order.id, totalCents: order.pricing.totalCents },
    event: order.event,
    tickets: created,
  });
  return created;
}

/** Are all of an order's seats still free for someone else to take? (R8.4) */
async function seatsStillAvailable(tx, orderId, eventId) {
  const row = await tx.one(
    `select count(*)::int as taken
       from app_order_seats os
      where os.order_id = $1
        and (
          exists (select 1 from legacy_tickets lt join legacy_orders lo on lo.id = lt.order_id
                   where lt.seat_id = os.seat_id and lo.event_id = $2 and lt.status in ('valid','comp'))
          or exists (select 1 from app_tickets t
                      where t.seat_id = os.seat_id and t.event_id = $2
                        and t.status in ('valid','refund_pending'))
          or exists (select 1 from app_order_seats os2 join app_orders o2 on o2.id = os2.order_id
                      where os2.seat_id = os.seat_id and o2.event_id = $2 and o2.id <> $1
                        and o2.status = 'pending' and o2.hold_expires_at > now())
          or exists (select 1 from app_waitlist_offer_seats wos
                       join app_waitlist_offers wo on wo.id = wos.offer_id
                       join app_waitlist_entries we on we.id = wo.entry_id
                      where wos.seat_id = os.seat_id and we.event_id = $2
                        and wo.status = 'open' and wo.expires_at > now())
        )`,
    [orderId, eventId],
  );
  return !row || row.taken === 0;
}

/**
 * Handle a verified `checkout.session.completed` (R8.3, R8.4).
 */
async function completeCheckout(session) {
  const rawOrderId = session && session.metadata ? session.metadata.order_id : null;
  const orderId = Number(rawOrderId);
  if (!Number.isSafeInteger(orderId)) return;
  const amountPaid = Number(session.amount_total);
  const paymentIntentId = session.payment_intent || null;

  await db.transaction(async (tx) => {
    const base = await tx.one('select * from app_orders where id = $1 for update', [orderId]);
    if (!base) return;
    await tx.lock(db.LOCK.EVENT, base.event_id);
    const order = await tx.one('select * from app_orders where id = $1', [orderId]);
    if (order.checkout_session_id && session.id && order.checkout_session_id !== session.id) return;
    if (order.status === 'paid' || order.status === 'unavailable') return;

    const event = await eventsModel.load(order.event_id, tx);
    const holdLive = order.status === 'pending'
      && order.hold_expires_at && order.hold_expires_at.getTime() > Date.now();

    let acceptable = false;
    if (event && event.status !== 'cancelled') {
      if (holdLive) acceptable = true;
      else acceptable = await seatsStillAvailable(tx, orderId, order.event_id);
    }

    if (acceptable) {
      await tx.query(
        `update app_orders
            set status = 'paid', paid_at = now(), payment_intent_id = coalesce(payment_intent_id, $2),
                amount_paid_cents = $3, checkout_session_id = coalesce(checkout_session_id, $4),
                session_expire_pending = false, ended_at = null
          where id = $1`,
        [orderId, paymentIntentId, Number.isFinite(amountPaid) ? amountPaid : null, session.id || null],
      );
      await issueTickets(tx, orderId);
      return;
    }

    // R8.4: refund the whole payment and tell the buyer.
    await tx.query(
      `update app_orders
          set status = 'unavailable', ended_at = now(),
              payment_intent_id = coalesce(payment_intent_id, $2),
              amount_paid_cents = $3,
              checkout_session_id = coalesce(checkout_session_id, $4),
              session_expire_pending = false
        where id = $1`,
      [orderId, paymentIntentId, Number.isFinite(amountPaid) ? amountPaid : null, session.id || null],
    );
    const refundAmount = Number.isFinite(amountPaid) && amountPaid > 0 ? amountPaid : null;
    if (refundAmount) {
      await refundsModel.createLatePaymentRefund(tx, {
        orderId,
        eventId: order.event_id,
        amountCents: refundAmount,
        paymentIntentId,
      });
    }
    const buyer = await tx.one('select email, full_name from users where id = $1', [order.buyer_user_id]);
    if (buyer && event) {
      await emails.sendLatePaymentRefunded(tx, {
        toEmail: String(buyer.email).trim(),
        toName: buyer.full_name,
        order: { id: orderId },
        event,
        amountCents: refundAmount || 0,
      });
    }
  });

  mailer.scheduleFlush();
  refundsModel.processPending();
}

/** Dispatch a verified provider event. */
async function handleEvent(providerEvent) {
  const type = providerEvent && providerEvent.type;
  const object = providerEvent && providerEvent.data ? providerEvent.data.object : null;
  if (!type || !object) return;
  if (type === 'checkout.session.completed') {
    await completeCheckout(object);
  } else if (type === 'refund.created') {
    await refundsModel.completeFromProvider(object);
  }
  // Every other type is informational and changes nothing (R8.3).
}

/**
 * R8.4: expire the Checkout Session of an order whose hold has ended, so the
 * provider stops accepting the payment.
 */
async function expireAbandonedSessions() {
  const rows = await db.rows(
    `select id, checkout_session_id from app_orders
      where session_expire_pending = true and checkout_session_id is not null
      order by id limit 50`,
  );
  for (const row of rows) {
    try {
      await payments.expireCheckoutSession(row.checkout_session_id);
      await db.query('update app_orders set session_expire_pending = false where id = $1', [row.id]);
    } catch (err) {
      // Leave the flag set; the next tick retries.
    }
  }
  // Orders with no session never need the call.
  await db.query(
    `update app_orders set session_expire_pending = false
      where session_expire_pending = true and checkout_session_id is null`,
  );
}

module.exports = {
  startPayment,
  completeCheckout,
  handleEvent,
  expireAbandonedSessions,
  issueTickets,
  seatsStillAvailable,
};
