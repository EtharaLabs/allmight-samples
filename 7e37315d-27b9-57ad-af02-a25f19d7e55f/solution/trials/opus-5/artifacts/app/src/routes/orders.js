'use strict';
const db = require('../db');
const tz = require('../tz');
const config = require('../config');
const { html, raw } = require('../html');
const ordersModel = require('../model/orders');
const eventsModel = require('../model/events');
const checkout = require('../model/checkout');
const waitlistModel = require('../model/waitlist');
const { csrf, fmtMoney, notFound } = require('./helpers');
const { normPromoCode } = require('../util');

const STATUS_WORDS = {
  pending: 'Seats held — payment due',
  paid: 'Paid',
  expired: 'The hold ran out',
  released: 'Released',
  unavailable: 'Seats were gone — payment refunded',
};

async function loadOwnOrder(ctx) {
  const orderId = Number(ctx.params.order);
  if (!Number.isSafeInteger(orderId)) {
    notFound(ctx, 'No such order.');
    return null;
  }
  const order = await ordersModel.load(orderId);
  if (!order || order.buyerUserId !== ctx.user.id) {
    notFound(ctx, 'No such order.');
    return null;
  }
  return order;
}

function codesChangeable(order) {
  return order.effectiveStatus === 'pending' && !order.row.pay_started_at;
}

function renderOrder(ctx, order) {
  const event = order.event;
  const zone = event.venue.timezone;
  const p = order.pricing;
  const status = order.effectiveStatus;
  const live = status === 'pending';
  const holdSeconds = order.holdExpiresAt
    ? Math.max(0, Math.round((order.holdExpiresAt.getTime() - Date.now()) / 1000)) : 0;

  const body = html`
    <div data-order-id="${String(order.id)}" data-order-status="${status}"
         data-hold-expires-at="${order.holdExpiresAt ? tz.toRfc3339(order.holdExpiresAt) : ''}"
         data-subtotal-cents="${String(p.subtotalCents)}"
         data-discount-cents="${String(p.discountCents)}"
         data-service-fee-cents="${String(p.serviceFeeCents)}"
         data-facility-fee-cents="${String(p.facilityFeeCents)}"
         data-tax-cents="${String(p.taxCents)}"
         data-total-cents="${String(p.totalCents)}">
      <h1>Order ${String(order.id)}</h1>
      <div class="panel">
        <div class="spread">
          <div>
            <p style="margin:0"><a href="/events/${event.id}"><strong>${event.name}</strong></a></p>
            <p class="small muted" style="margin:0">${event.venue.name} ·
               ${tz.formatLocal(zone, event.startsAt)}</p>
          </div>
          <span class="tag ${status}">${STATUS_WORDS[status] || status}</span>
        </div>
        ${live
          ? html`<p>These seats are held for you until
              <strong>${tz.formatLocal(zone, order.holdExpiresAt)}</strong>
              (${tz.toRfc3339(order.holdExpiresAt)}) —
              about ${String(Math.floor(holdSeconds / 60))} minute(s)
              ${String(holdSeconds % 60)} second(s) from now.
              Pay before then or the seats go back on sale.</p>`
          : status === 'expired'
            ? html`<p>The ${String(config.holdTtlSeconds)}-second hold on these seats has ended
                and they are available to other people again.</p>`
            : status === 'released'
              ? html`<p>You released this hold; the seats went back on sale.</p>`
              : status === 'unavailable'
                ? html`<p>The payment arrived after the hold had ended and the seats were gone.
                    The whole amount has been refunded to your card.</p>`
                : html`<p>Paid on ${tz.formatLocal(zone, order.paidAt)}. Your tickets are in
                    <a href="/tickets">My tickets</a>.</p>`}
      </div>

      <div class="panel">
        <h2 style="margin-top:0">Seats and prices</h2>
        <div class="tablewrap"><table>
          <thead><tr>
            <th>Seat</th><th>Face</th><th>Discount</th><th>Service fee</th>
            <th>Facility fee</th><th>Tax</th><th>Total</th>
          </tr></thead>
          <tbody>
          ${order.lines.map((l) => html`
            <tr data-seat="${l.label}" data-face-cents="${String(l.faceCents)}"
                data-discount-cents="${String(l.discountCents)}"
                data-service-fee-cents="${String(l.serviceFeeCents)}"
                data-facility-fee-cents="${String(l.facilityFeeCents)}"
                data-tax-cents="${String(l.taxCents)}"
                data-total-cents="${String(l.totalCents)}"
                ${raw(l.ticket ? `data-ticket-id="${l.ticket.id}"` : '')}>
              <td>${l.label}${l.accessible ? html` <span class="tag">accessible</span>` : ''}
                <div class="small muted">${l.sectionName}</div></td>
              <td>${fmtMoney(l.faceCents)}</td>
              <td>${l.discountCents ? '−' + fmtMoney(l.discountCents) : fmtMoney(0)}</td>
              <td>${fmtMoney(l.serviceFeeCents)}</td>
              <td>${fmtMoney(l.facilityFeeCents)}</td>
              <td>${fmtMoney(l.taxCents)}</td>
              <td><strong>${fmtMoney(l.totalCents)}</strong></td>
            </tr>`)}
          </tbody>
        </table></div>

        <dl class="breakdown">
          <dt>Face prices (${String(order.lines.length)} seat(s))</dt>
            <dd>${fmtMoney(p.subtotalCents)}</dd>
          <dt>Discount</dt><dd>${p.discountCents ? '−' + fmtMoney(p.discountCents) : fmtMoney(0)}</dd>
          <dt>Service fees (7.5% of each face price)</dt><dd>${fmtMoney(p.serviceFeeCents)}</dd>
          <dt>Facility fees (${fmtMoney(order.row.facility_fee_cents)} per ticket)</dt>
            <dd>${fmtMoney(p.facilityFeeCents)}</dd>
          <dt>Tax (8.875%)</dt><dd>${fmtMoney(p.taxCents)}</dd>
          <dt class="total">Total</dt><dd class="total">${fmtMoney(p.totalCents)}</dd>
        </dl>
      </div>

      <div class="panel">
        <h2 style="margin-top:0">Promo codes</h2>
        ${order.codes.length
          ? html`<ul class="plain">${order.codes.map((c) => html`
              <li data-applied-code="${c.code}">
                <div class="spread">
                  <span><code>${c.code}</code> —
                    ${c.kind === 'percent' ? `${c.value}% off` : `${fmtMoney(c.value)} off`}</span>
                  ${codesChangeable(order)
                    ? html`<form method="post" action="/orders/${order.id}/codes/${c.code}/remove"
                             class="inline">${csrf(ctx)}
                        <button data-action="remove-code" class="secondary" type="submit">Remove</button>
                      </form>`
                    : ''}
                </div>
              </li>`)}</ul>`
          : html`<p class="muted small">No codes applied.</p>`}
        ${codesChangeable(order)
          ? html`<form method="post" action="/orders/${order.id}/codes" class="row">
              ${csrf(ctx)}
              <label for="code" style="margin:0">Promo code</label>
              <input id="code" name="code" type="text" style="max-width:14rem" autocomplete="off">
              <button data-action="apply-code" class="secondary" type="submit">Apply code</button>
            </form>
            <p class="small muted">An order can carry one percentage code and one fixed-amount code.</p>`
          : ''}
      </div>

      ${live ? html`
        <div class="panel">
          <div class="row">
            <form method="post" action="/orders/${order.id}/pay" class="inline">
              ${csrf(ctx)}
              <button data-action="pay" type="submit">Pay ${fmtMoney(p.totalCents)}</button>
            </form>
            <form method="post" action="/orders/${order.id}/release" class="inline">
              ${csrf(ctx)}
              <button data-action="release-hold" class="secondary" type="submit">Release these seats</button>
            </form>
          </div>
        </div>` : ''}
    </div>`;
  ctx.page(200, `Order ${order.id}`, body);
}

module.exports = function register(router) {
  router.get('/orders/:order', async (ctx) => {
    const order = await loadOwnOrder(ctx);
    if (!order) return;
    renderOrder(ctx, order);
  }, { auth: true });

  // --------------------------------------------------------- apply a code
  router.post('/orders/:order/codes', async (ctx) => {
    const order = await loadOwnOrder(ctx);
    if (!order) return;
    const typed = normPromoCode(ctx.form.code);
    const message = await db.transaction(async (tx) => {
      await tx.lock(db.LOCK.ORDER, Number(order.id) % 2147483647);
      const fresh = await ordersModel.load(order.id, tx);
      if (!codesChangeable(fresh)) return 'This order can no longer change its codes.';
      if (!typed) return 'Enter a promo code.';
      const code = await tx.one(
        `select * from app_promo_codes where event_id = $1 and code = $2`,
        [fresh.eventId, typed],
      );
      if (!code) return 'That is not a promo code for this event.';
      if (fresh.codes.some((c) => c.id === code.id)) return 'That code is already applied.';
      if (fresh.codes.some((c) => c.kind === code.kind)) {
        return code.kind === 'percent'
          ? 'This order already carries a percentage code.'
          : 'This order already carries a fixed-amount code.';
      }
      if (fresh.pricing.subtotalCents < code.min_subtotal_cents) {
        return `That code needs a face subtotal of at least ${
          require('../money').formatDollars(code.min_subtotal_cents)}.`;
      }
      if (code.max_redemptions !== null && code.max_redemptions !== undefined) {
        await tx.lock(db.LOCK.PROMO, Number(code.id) % 2147483647);
        const used = await ordersModel.codeRedemptionsInUse(tx, code.id, fresh.id);
        if (used >= code.max_redemptions) return 'That code has no redemptions left.';
      }
      await tx.query(
        `insert into app_order_codes (order_id, promo_code_id, kind) values ($1, $2, $3)
         on conflict do nothing`,
        [fresh.id, code.id, code.kind],
      );
      return null;
    });
    if (message) ctx.flash(message, 'error');
    else ctx.flash('Code applied.', 'ok');
    ctx.redirect(`/orders/${order.id}`, 303);
  }, { auth: true });

  // -------------------------------------------------------- remove a code
  router.post('/orders/:order/codes/:code/remove', async (ctx) => {
    const order = await loadOwnOrder(ctx);
    if (!order) return;
    const typed = normPromoCode(ctx.params.code);
    const message = await db.transaction(async (tx) => {
      const fresh = await ordersModel.load(order.id, tx);
      if (!codesChangeable(fresh)) return 'This order can no longer change its codes.';
      const applied = fresh.codes.find((c) => c.code === typed);
      if (!applied) return 'That code is not applied to this order.';
      await tx.query('delete from app_order_codes where order_id = $1 and promo_code_id = $2',
        [fresh.id, applied.id]);
      return null;
    });
    if (message) ctx.flash(message, 'error');
    else ctx.flash('Code removed.', 'ok');
    ctx.redirect(`/orders/${order.id}`, 303);
  }, { auth: true });

  // ------------------------------------------------------------------ pay
  router.post('/orders/:order/pay', async (ctx) => {
    const order = await loadOwnOrder(ctx);
    if (!order) return;
    const result = await checkout.startPayment(order, ctx.user);
    if (!result.ok) {
      ctx.flash(result.message, 'error');
      ctx.redirect(`/orders/${order.id}`, 303);
      return;
    }
    ctx.redirect(result.url, 303);
  }, { auth: true });

  // -------------------------------------------------------------- release
  router.post('/orders/:order/release', async (ctx) => {
    const order = await loadOwnOrder(ctx);
    if (!order) return;
    const released = await db.transaction(async (tx) => {
      await tx.lock(db.LOCK.EVENT, order.eventId);
      const row = await tx.one(
        `update app_orders set status = 'released', ended_at = now(), session_expire_pending = true
          where id = $1 and status = 'pending' returning id`,
        [order.id],
      );
      return !!row;
    });
    if (released) {
      ctx.flash('The hold is released and the seats are back on sale.', 'ok');
      waitlistModel.makeOffers(order.eventId).catch(() => {});
      checkout.expireAbandonedSessions().catch(() => {});
    } else {
      ctx.flash('That hold had already ended.', 'info');
    }
    ctx.redirect(`/orders/${order.id}`, 303);
  }, { auth: true });
};
