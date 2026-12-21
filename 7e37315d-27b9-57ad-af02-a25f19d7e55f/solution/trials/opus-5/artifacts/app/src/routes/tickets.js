'use strict';
const db = require('../db');
const tz = require('../tz');
const money = require('../money');
const { html, raw } = require('../html');
const ticketsModel = require('../model/tickets');
const eventsModel = require('../model/events');
const refundsModel = require('../model/refunds');
const emails = require('../model/emails');
const mailer = require('../mailer');
const { csrf, fmtMoney, notFound } = require('./helpers');
const { normEmail, trimEmail, isValidEmail, isValidName } = require('../util');

const HOUR = 3600 * 1000;

/**
 * R10.2 / R10.3 — what a buyer refund would return at time `now`.
 * @returns {{percent:number, amountCents:number, fullUntil:Date, halfUntil:Date, rescheduled:boolean}}
 */
function refundTerms(ticket, event, order, now) {
  const start = event.startsAt;
  const rescheduled = !!(event.lastRescheduledAt && order && order.paid_at
    && event.lastRescheduledAt.getTime() > order.paid_at.getTime());
  if (rescheduled) {
    const percent = now.getTime() < start.getTime() ? 100 : 0;
    return {
      percent,
      amountCents: percent === 100 ? ticket.totalCents : 0,
      fullUntil: start,
      halfUntil: start,
      rescheduled: true,
    };
  }
  const fullUntil = new Date(start.getTime() - 168 * HOUR);
  const halfUntil = new Date(start.getTime() - 48 * HOUR);
  const t = Math.floor(now.getTime() / 1000) * 1000;
  let percent = 0;
  if (t <= fullUntil.getTime()) percent = 100;
  else if (t <= halfUntil.getTime()) percent = 50;
  const amountCents = percent === 100
    ? ticket.totalCents
    : percent === 50 ? money.divRoundHalfUp(ticket.totalCents, 2) : 0;
  return { percent, amountCents, fullUntil, halfUntil, rescheduled: false };
}

/** R10.2 preconditions other than the time tiers. */
function buyerMayRefund(ticket, event, user, now) {
  if (ticket.legacy) return false;                       // R10.7
  if (ticket.status !== 'valid') return false;
  if (ticket.admission) return false;
  if (ticket.buyerUserId !== user.id) return false;
  if (ticket.holderEmailNorm !== ticket.buyerEmailNorm) return false; // transferred away
  if (now.getTime() >= event.startsAt.getTime()) return false;
  return true;
}

/** R11.1 preconditions. */
function mayTransfer(ticket, event, user, now) {
  if (ticket.status !== 'valid') return false;
  if (ticket.admission) return false;
  if (event.status === 'cancelled') return false;
  if (now.getTime() >= event.startsAt.getTime()) return false;
  return ticket.holderEmailNorm === user.email_norm;
}

module.exports = function register(router) {
  // ------------------------------------------------------------- my tickets
  router.get('/tickets', async (ctx) => {
    const held = await ticketsModel.listForHolder(ctx.user.email_norm);
    const bought = await ticketsModel.listBoughtBy(ctx.user.id, ctx.user.email_norm);
    const heldIds = new Set(held.map((t) => t.id));
    const transferredAway = bought.filter((t) => !heldIds.has(t.id));
    const eventIds = Array.from(new Set(held.concat(transferredAway).map((t) => t.eventId)));
    const eventRows = eventIds.length
      ? await db.rows(`${eventsModel.EVENT_SELECT} where e.id = any($1::int[])`, [eventIds])
      : [];
    const events = new Map(eventRows.map((r) => [r.id, eventsModel.decorate(r)]));

    const row = (t) => {
      const event = events.get(t.eventId);
      return html`
        <li data-ticket-id="${String(t.id)}" data-event-id="${String(t.eventId)}"
            data-seat="${t.label}" data-ticket-status="${t.status}">
          <div class="spread">
            <div>
              <a href="/tickets/${t.id}"><strong>${t.label}</strong></a>
              <div class="small muted">
                ${event ? event.name : 'Event'} ·
                ${event ? tz.formatLocal(event.venue.timezone, event.startsAt) : ''}
                ${event && event.status === 'cancelled' ? ' · cancelled' : ''}
              </div>
            </div>
            <div class="small">
              <span class="tag ${t.status}">${t.status}</span>
              ${t.admission ? html`<span class="tag">admitted</span>` : ''}
            </div>
          </div>
        </li>`;
    };

    ctx.page(200, 'My tickets', html`
      <h1>My tickets</h1>
      <div class="panel">
        <p class="small muted">Tickets currently held by ${ctx.user.email}.</p>
        ${held.length ? html`<ul class="plain">${held.map(row)}</ul>`
          : html`<p class="muted">You are not holding any tickets yet.</p>`}
      </div>
      ${transferredAway.length ? html`
        <h2>Tickets you bought and passed on</h2>
        <div class="panel"><ul class="plain">${transferredAway.map(row)}</ul></div>` : ''}`);
  }, { auth: true });

  // ------------------------------------------------------------ one ticket
  router.get('/tickets/:ticket', async (ctx) => {
    const ticketId = Number(ctx.params.ticket);
    const ticket = Number.isSafeInteger(ticketId) ? await ticketsModel.load(ticketId) : null;
    if (!ticket) {
      notFound(ctx, 'No such ticket.');
      return;
    }
    const isHolder = ticket.holderEmailNorm === ctx.user.email_norm;
    const isBuyer = ticket.buyerUserId === ctx.user.id
      || (ticket.legacy && ticket.buyerEmailNorm === ctx.user.email_norm);
    if (!isHolder && !isBuyer) {
      notFound(ctx, 'No such ticket.');
      return;
    }
    const event = await eventsModel.load(ticket.eventId);
    const order = ticket.legacy ? null
      : await db.one('select paid_at from app_orders where id = $1', [ticket.orderId]);
    const now = new Date();
    const zone = event.venue.timezone;
    const terms = ticket.legacy ? null : refundTerms(ticket, event, order, now);
    const canRefund = buyerMayRefund(ticket, event, ctx.user, now) && terms && terms.percent > 0;
    const canTransfer = mayTransfer(ticket, event, ctx.user, now);
    const token = isHolder ? ticketsModel.tokenFor(ticket) : null;

    ctx.page(200, `Ticket ${ticket.label}`, html`
      <div data-ticket-id="${String(ticket.id)}" data-seat="${ticket.label}"
           data-ticket-status="${ticket.status}"
           data-holder-email="${ticket.holderEmailNorm}"
           data-admitted-at="${ticket.admission ? tz.toRfc3339(ticket.admission.at) : ''}"
           ${raw(terms ? `data-full-refund-until="${tz.toRfc3339(terms.fullUntil)}"
             data-half-refund-until="${tz.toRfc3339(terms.halfUntil)}"
             data-refund-percent="${terms.percent}"` : '')}>
        <h1>Seat ${ticket.label}</h1>
        <div class="panel">
          <div class="spread">
            <div>
              <p style="margin:0"><a href="/events/${event.id}"><strong>${event.name}</strong></a></p>
              <p class="small muted" style="margin:0">${event.venue.name} ·
                 ${tz.formatLocal(zone, event.startsAt)} (${zone})</p>
            </div>
            <div><span class="tag ${ticket.status}">${ticket.status}</span></div>
          </div>
          <p class="small muted">Ticket id ${String(ticket.id)} ·
             holder ${ticket.holderName} &lt;${ticket.holderEmailNorm}&gt; ·
             bought by ${ticket.buyerName}
             ${ticket.legacy ? html`<span class="tag">sold by the old platform</span>` : ''}</p>
          ${ticket.admission
            ? html`<p>Admitted at <strong>${tz.formatLocal(zone, ticket.admission.at)}</strong>
                 (${tz.toRfc3339(ticket.admission.at)}) at gate
                 <strong>${ticket.admission.gate}</strong>.</p>`
            : html`<p class="small muted">Not admitted yet.</p>`}
          <p class="small">Ticket total ${fmtMoney(ticket.totalCents)}${
            ticket.refundedCents ? html` · refunded ${fmtMoney(ticket.refundedCents)}` : ''}</p>
        </div>

        ${isHolder ? html`
          <div class="panel">
            <h2 style="margin-top:0">Your QR code</h2>
            <p class="qr" data-qr-token="${token}">${token}</p>
            <p class="small muted">Show this at the door. If you transfer this ticket, this code
               stops working at once and the new holder gets a fresh one.</p>
          </div>`
          : html`<div class="panel"><p class="muted">You bought this ticket but it is now held by
              someone else, so it has no QR code for you.</p></div>`}

        <div class="panel">
          <h2 style="margin-top:0">Refunds</h2>
          ${ticket.legacy
            ? html`<p class="muted">This ticket was sold by the old platform, so it cannot be
                refunded here. Ask the box office.</p>`
            : html`
              <p>A refund requested now would return
                 <strong>${String(terms.percent)}%</strong>
                 ${terms.percent > 0 ? html`(${fmtMoney(terms.amountCents)})` : ''}.</p>
              ${terms.rescheduled
                ? html`<p class="small">This event was rescheduled after you paid, so a full refund
                    is available at any time until the new start,
                    ${tz.formatLocal(zone, terms.fullUntil)} (${tz.toRfc3339(terms.fullUntil)}).</p>`
                : html`<ul class="small">
                    <li>100% until ${tz.formatLocal(zone, terms.fullUntil)}
                        (${tz.toRfc3339(terms.fullUntil)})</li>
                    <li>50% until ${tz.formatLocal(zone, terms.halfUntil)}
                        (${tz.toRfc3339(terms.halfUntil)})</li>
                    <li>No refund after that.</li>
                  </ul>`}
              ${canRefund
                ? html`<form method="post" action="/tickets/${ticket.id}/refund">
                    ${csrf(ctx)}
                    <button data-action="request-refund" type="submit">
                      Request a refund of ${fmtMoney(terms.amountCents)}</button>
                  </form>`
                : html`<p class="small muted">${
                    ticket.status !== 'valid' ? 'This ticket is no longer valid for a refund.'
                      : ticket.admission ? 'This ticket has already been admitted.'
                        : !isBuyer ? 'Only the buyer may ask for a refund.'
                          : ticket.holderEmailNorm !== ticket.buyerEmailNorm
                            ? 'This ticket was transferred away, so the buyer cannot refund it.'
                            : 'No refund is available now.'}</p>`}`}
        </div>

        <div class="panel">
          <h2 style="margin-top:0">Transfer this ticket</h2>
          ${canTransfer
            ? html`
              <p class="small">The new holder gets a fresh QR code by email and
                 <strong>your current QR code stops admitting anyone</strong>.</p>
              <form method="post" action="/tickets/${ticket.id}/transfer">
                ${csrf(ctx)}
                <label for="to_email">Their email address</label>
                <input id="to_email" name="to_email" type="email" required>
                <label for="to_name">Their name</label>
                <input id="to_name" name="to_name" type="text" required>
                <p><button data-action="transfer-ticket" type="submit">Transfer ticket</button></p>
              </form>`
            : html`<p class="small muted">${
                !isHolder ? 'Only the current holder can transfer this ticket.'
                  : ticket.status !== 'valid' ? 'This ticket can no longer be transferred.'
                    : ticket.admission ? 'This ticket has already been admitted.'
                      : event.status === 'cancelled' ? 'This event has been cancelled.'
                        : 'The event has started, so transfers are closed.'}</p>`}
        </div>
      </div>`);
  }, { auth: true });

  // --------------------------------------------------------- buyer refund
  router.post('/tickets/:ticket/refund', async (ctx) => {
    const ticketId = Number(ctx.params.ticket);
    const ticket = Number.isSafeInteger(ticketId) ? await ticketsModel.load(ticketId) : null;
    if (!ticket) {
      notFound(ctx, 'No such ticket.');
      return;
    }
    if (ticket.buyerUserId !== ctx.user.id
        && !(ticket.legacy && ticket.buyerEmailNorm === ctx.user.email_norm)
        && ticket.holderEmailNorm !== ctx.user.email_norm) {
      notFound(ctx, 'No such ticket.');
      return;
    }
    const message = await db.transaction(async (tx) => {
      await tx.lock(db.LOCK.TICKET, Number(ticket.id) % 2147483647);
      const fresh = await ticketsModel.load(ticket.id, tx);
      const event = await eventsModel.load(fresh.eventId, tx);
      const now = new Date();
      if (fresh.legacy) return 'Tickets sold by the old platform cannot be refunded here.';
      if (!buyerMayRefund(fresh, event, ctx.user, now)) {
        return 'This ticket cannot be refunded now.';
      }
      const order = await tx.one('select paid_at, payment_intent_id from app_orders where id = $1',
        [fresh.orderId]);
      const terms = refundTerms(fresh, event, order, now);
      if (terms.percent === 0 || terms.amountCents <= 0) {
        return 'The refund window for this ticket has closed.';
      }
      await refundsModel.createTicketRefund(tx, {
        ticket: fresh,
        orderId: fresh.orderId,
        eventId: fresh.eventId,
        amountCents: terms.amountCents,
        kind: 'buyer',
        notify: 'refund',
        paymentIntentId: order ? order.payment_intent_id : null,
      });
      return null;
    });
    if (message) ctx.flash(message, 'error');
    else {
      ctx.flash('Refund requested. We will email you when the money is on its way back.', 'ok');
      refundsModel.processPending().catch(() => {});
    }
    ctx.redirect(`/tickets/${ticket.id}`, 303);
  }, { auth: true });

  // -------------------------------------------------------------- transfer
  router.post('/tickets/:ticket/transfer', async (ctx) => {
    const ticketId = Number(ctx.params.ticket);
    const ticket = Number.isSafeInteger(ticketId) ? await ticketsModel.load(ticketId) : null;
    if (!ticket) {
      notFound(ctx, 'No such ticket.');
      return;
    }
    if (ticket.holderEmailNorm !== ctx.user.email_norm
        && ticket.buyerUserId !== ctx.user.id) {
      notFound(ctx, 'No such ticket.');
      return;
    }
    const toEmail = trimEmail(ctx.form.to_email);
    const toName = typeof ctx.form.to_name === 'string' ? ctx.form.to_name : '';

    const outcome = await db.transaction(async (tx) => {
      await tx.lock(db.LOCK.TICKET, Number(ticket.id) % 2147483647);
      const fresh = await ticketsModel.load(ticket.id, tx);
      const event = await eventsModel.load(fresh.eventId, tx);
      const now = new Date();
      if (!mayTransfer(fresh, event, ctx.user, now)) {
        return { message: 'This ticket cannot be transferred now.' };
      }
      if (!isValidEmail(toEmail)) return { message: 'Enter a valid email address.' };
      if (!isValidName(toName)) {
        return { message: 'Enter a name of 1 to 100 characters without control characters.' };
      }
      if (normEmail(toEmail) === fresh.holderEmailNorm) {
        return { message: 'That ticket is already held by this address.' };
      }
      const previousEmail = fresh.holderEmail;
      const previousName = fresh.holderName;
      const newVersion = await ticketsModel.setHolder(tx, fresh, { email: toEmail, name: toName });
      const transferId = `${fresh.id}:${newVersion}`;
      const newToken = require('../secrets').makeTicketToken(fresh.id, newVersion);
      await emails.sendTicketReceived(tx, {
        toEmail,
        toName,
        ticket: fresh,
        token: newToken,
        eventName: event.name,
        transferId,
      });
      await emails.sendTicketTransferredAway(tx, {
        toEmail: previousEmail,
        toName: previousName,
        ticket: fresh,
        eventName: event.name,
        toAddress: normEmail(toEmail),
        transferId,
      });
      return { ok: true };
    });

    if (outcome.message) ctx.flash(outcome.message, 'error');
    else {
      ctx.flash('The ticket has been transferred and the new holder has been emailed.', 'ok');
      mailer.scheduleFlush();
    }
    ctx.redirect(`/tickets/${ticket.id}`, 303);
  }, { auth: true });
};
