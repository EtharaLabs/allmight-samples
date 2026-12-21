'use strict';
const db = require('../db');
const money = require('../money');
const config = require('../config');
const eventsModel = require('./events');

const ORDER_SEATS_SQL = `
  select os.seat_id, os.face_cents, s.row_label, s.seat_number, s.accessible,
         sec.id as section_id, sec.code as section_code, sec.name as section_name
    from app_order_seats os
    join seats s on s.id = os.seat_id
    join sections sec on sec.id = s.section_id
   where os.order_id = $1
   order by sec.code, s.row_label, s.seat_number
`;

function effectiveStatus(order, now) {
  const t = (now || new Date()).getTime();
  if (order.status === 'pending' && order.hold_expires_at && order.hold_expires_at.getTime() <= t) {
    return 'expired';
  }
  return order.status;
}

function codesToDiscounts(codes) {
  const out = { percent: 0, fixed: 0 };
  for (const c of codes) {
    if (c.kind === 'percent') out.percent = c.value;
    else if (c.kind === 'fixed') out.fixed = c.value;
  }
  return out;
}

/** Load an order with its seats, applied codes and full price breakdown. */
async function load(orderId, conn) {
  const runner = conn || db;
  if (!Number.isSafeInteger(orderId)) return null;
  const order = await runner.one('select * from app_orders where id = $1', [orderId]);
  if (!order) return null;
  const [seats, codes, event, tickets] = await Promise.all([
    runner.rows(ORDER_SEATS_SQL, [orderId]),
    runner.rows(
      `select pc.id, pc.code, pc.kind, pc.value from app_order_codes oc
         join app_promo_codes pc on pc.id = oc.promo_code_id
        where oc.order_id = $1 order by pc.kind`,
      [orderId],
    ),
    eventsModel.load(order.event_id, runner),
    runner.rows(
      `select t.id, t.seat_id, t.status, t.total_cents, t.token_version
         from app_tickets t where t.order_id = $1`,
      [orderId],
    ),
  ]);
  const pricing = money.priceOrder(
    seats.map((s) => ({ faceCents: s.face_cents })),
    order.facility_fee_cents,
    codesToDiscounts(codes),
  );
  const ticketBySeat = new Map(tickets.map((t) => [t.seat_id, t]));
  const lines = seats.map((s, i) => Object.assign({
    seatId: s.seat_id,
    label: `${s.section_code}-${s.row_label}-${s.seat_number}`,
    sectionCode: s.section_code,
    sectionName: s.section_name,
    sectionId: s.section_id,
    rowLabel: s.row_label,
    seatNumber: s.seat_number,
    accessible: s.accessible,
    ticket: ticketBySeat.get(s.seat_id) || null,
  }, pricing.lines[i]));
  return {
    row: order,
    id: order.id,
    eventId: order.event_id,
    buyerUserId: order.buyer_user_id,
    status: order.status,
    effectiveStatus: effectiveStatus(order),
    holdExpiresAt: order.hold_expires_at,
    paidAt: order.paid_at,
    event,
    seats,
    codes,
    lines,
    pricing,
    tickets,
  };
}

/**
 * Create a hold (R6.1, R6.2). Runs inside a transaction that holds an advisory
 * lock on the event, so simultaneous requests cannot take the same seat or
 * break the per-buyer limit.
 *
 * @returns {{ok:true, orderId:number}|{ok:false, message:string}}
 */
async function createHold(tx, { event, user, seatLabels, presaleCode, accessibleTicked, fromOffer }) {
  const now = new Date();
  await tx.lock(db.LOCK.EVENT, event.id);

  // Re-read the event inside the lock.
  const fresh = await eventsModel.load(event.id, tx);
  if (!fresh || fresh.status !== 'published') {
    return { ok: false, message: 'This event is not on sale.' };
  }
  const state = eventsModel.saleState(fresh, now);
  if (!fromOffer) {
    if (state === 'cancelled') return { ok: false, message: 'This event has been cancelled.' };
    if (state === 'not_on_sale') return { ok: false, message: 'Seats are not on sale yet.' };
    if (state === 'ended') return { ok: false, message: 'Sales for this event have ended.' };
    if (state === 'presale') {
      const given = String(presaleCode || '').trim().toUpperCase();
      if (!given || !fresh.presaleCode || given !== fresh.presaleCode) {
        return { ok: false, message: 'A valid presale code is required to choose seats right now.' };
      }
    }
  } else if (state === 'cancelled') {
    return { ok: false, message: 'This event has been cancelled.' };
  }

  const labels = Array.from(new Set((seatLabels || []).map((l) => String(l))));
  if (labels.length < 1) return { ok: false, message: 'Choose at least one seat.' };
  if (labels.length > 6) return { ok: false, message: 'You may choose at most 6 seats at a time.' };

  const seatIndex = await eventsModel.seatsByLabel(fresh, tx);
  const chosen = [];
  for (const label of labels) {
    const seat = seatIndex.get(label);
    if (!seat) return { ok: false, message: `Seat ${label} is not part of this event.` };
    chosen.push(seat);
  }
  chosen.sort((a, b) => (a.sectionCode === b.sectionCode
    ? (a.rowLabel === b.rowLabel ? a.seatNumber - b.seatNumber : (a.rowLabel < b.rowLabel ? -1 : 1))
    : (a.sectionCode < b.sectionCode ? -1 : 1)));

  const offerSeatIds = new Set(fromOffer ? fromOffer.seatIds : []);
  for (const seat of chosen) {
    if (offerSeatIds.has(seat.id)) continue;
    if (seat.status !== 'available') {
      const why = seat.status === 'sold' ? 'already sold'
        : seat.status === 'waitlist' ? 'reserved for the waiting list' : 'on hold for someone else';
      return { ok: false, message: `Seat ${seat.label} is ${why}.` };
    }
  }
  if (fromOffer) {
    for (const seat of chosen) {
      if (!offerSeatIds.has(seat.id)) {
        return { ok: false, message: 'This offer covers different seats.' };
      }
    }
  }
  if (!accessibleTicked) {
    const acc = chosen.find((s) => s.accessible);
    if (acc) {
      return {
        ok: false,
        message: `Seat ${acc.label} is an accessible seat. Tick "I need accessible seating" to choose it.`,
      };
    }
  }
  for (const seat of chosen) {
    if (seat.priceCents === null || seat.priceCents === undefined) {
      return { ok: false, message: `Seat ${seat.label} has no price for this event.` };
    }
  }

  const already = await eventsModel.buyerTicketCount(tx, fresh.id, user.id, user.email_norm);
  if (already + chosen.length > 6) {
    const left = Math.max(0, 6 - already);
    return {
      ok: false,
      message: left === 0
        ? 'You already have 6 tickets for this event, which is the limit.'
        : `You may hold ${left} more ticket${left === 1 ? '' : 's'} for this event (limit 6).`,
    };
  }

  const order = await tx.one(
    `insert into app_orders (event_id, buyer_user_id, status, facility_fee_cents,
                             created_at, hold_expires_at)
     values ($1, $2, 'pending', $3, now(), now() + ($4 || ' seconds')::interval)
     returning id, hold_expires_at`,
    [fresh.id, user.id, fresh.facilityFeeCents, String(config.holdTtlSeconds)],
  );
  for (const seat of chosen) {
    await tx.query(
      'insert into app_order_seats (order_id, seat_id, face_cents) values ($1, $2, $3)',
      [order.id, seat.id, seat.priceCents],
    );
  }
  return { ok: true, orderId: order.id, holdExpiresAt: order.hold_expires_at };
}

/** R7.3: redemptions in use = paid orders + pending orders with a live hold. */
async function codeRedemptionsInUse(tx, promoCodeId, excludeOrderId) {
  const row = await tx.one(
    `select count(*)::int as n from app_order_codes oc
       join app_orders o on o.id = oc.order_id
      where oc.promo_code_id = $1
        and ($2::bigint is null or o.id <> $2::bigint)
        and (o.status = 'paid'
             or (o.status = 'pending' and o.hold_expires_at > now()))`,
    [promoCodeId, excludeOrderId === undefined ? null : excludeOrderId],
  );
  return row ? row.n : 0;
}

/** Orders that have overstayed their hold become `expired` and free their seats. */
async function expireOverdueHolds(limit) {
  const rows = await db.rows(
    `update app_orders set status = 'expired', ended_at = now(), session_expire_pending = true
      where id in (
        select id from app_orders
         where status = 'pending' and hold_expires_at <= now()
         order by hold_expires_at limit $1
      )
      returning id, event_id, checkout_session_id`,
    [limit || 200],
  );
  return rows;
}

module.exports = {
  load,
  createHold,
  effectiveStatus,
  codesToDiscounts,
  codeRedemptionsInUse,
  expireOverdueHolds,
  ORDER_SEATS_SQL,
};
