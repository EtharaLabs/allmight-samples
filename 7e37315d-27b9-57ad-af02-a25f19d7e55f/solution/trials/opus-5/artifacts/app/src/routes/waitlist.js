'use strict';
const db = require('../db');
const tz = require('../tz');
const { html } = require('../html');
const waitlistModel = require('../model/waitlist');
const ordersModel = require('../model/orders');
const eventsModel = require('../model/events');
const { csrf, notFound, forbidden } = require('./helpers');

async function loadOwnOffer(ctx) {
  const offer = await waitlistModel.loadOffer(ctx.params.token);
  if (!offer) {
    notFound(ctx, 'No such offer.');
    return null;
  }
  if (offer.user_id !== ctx.user.id) {
    forbidden(ctx, 'This offer was made to someone else.');
    return null;
  }
  return offer;
}

module.exports = function register(router) {
  router.get('/waitlist/offers/:token', async (ctx) => {
    const offer = await loadOwnOffer(ctx);
    if (!offer) return;
    const event = await eventsModel.load(offer.event_id);
    const status = offer.effectiveStatus;
    const zone = event ? event.venue.timezone : 'UTC';
    ctx.page(200, 'Seats offered to you', html`
      <div data-offer-status="${status}"
           data-offer-seats="${offer.seats.map((s) => s.label).join(' ')}">
        <h1>Seats offered to you</h1>
        <div class="panel">
          <p><strong>${event ? event.name : 'Event'}</strong>
             ${event ? html`<span class="muted">· ${event.venue.name} ·
               ${tz.formatLocal(zone, event.startsAt)}</span>` : ''}</p>
          <p>Seats: <strong>${offer.seats.map((s) => s.label).join(', ')}</strong></p>
          <p class="small muted">Offer status: ${status}.
            ${status === 'open'
              ? html`It stays open until ${tz.formatLocal(zone, offer.expires_at)}
                  (${tz.toRfc3339(offer.expires_at)}).`
              : ''}</p>
          ${status === 'open' ? html`
            <div class="row">
              <form method="post" action="/waitlist/offers/${ctx.params.token}/accept" class="inline">
                ${csrf(ctx)}
                <button data-action="accept-offer" type="submit">Accept these seats</button>
              </form>
              <form method="post" action="/waitlist/offers/${ctx.params.token}/decline" class="inline">
                ${csrf(ctx)}
                <button data-action="decline-offer" class="secondary" type="submit">No thanks</button>
              </form>
            </div>
            <p class="small muted">Accepting starts an order with a fresh hold; you still have to pay
              before that hold runs out.</p>`
            : html`<p class="muted">This offer is ${status} and can no longer be used.</p>
                   ${offer.order_id
                     ? html`<p><a class="btn secondary" href="/orders/${offer.order_id}">
                         Go to the order</a></p>` : ''}`}
        </div>
      </div>`);
  }, { auth: true });

  router.post('/waitlist/offers/:token/accept', async (ctx) => {
    const offer = await loadOwnOffer(ctx);
    if (!offer) return;
    const result = await db.transaction(async (tx) => {
      await tx.lock(db.LOCK.EVENT, offer.event_id);
      const fresh = await tx.one(
        'select * from app_waitlist_offers where id = $1 for update', [offer.id]);
      if (!fresh || fresh.status !== 'open' || fresh.expires_at <= new Date()) {
        return { ok: false, message: 'That offer is no longer open.' };
      }
      const event = await eventsModel.load(offer.event_id, tx);
      if (!event) return { ok: false, message: 'That event is gone.' };
      const held = await ordersModel.createHold(tx, {
        event,
        user: ctx.user,
        seatLabels: offer.seats.map((s) => s.label),
        accessibleTicked: true,
        fromOffer: { seatIds: offer.seats.map((s) => s.id) },
      });
      if (!held.ok) return held;
      await tx.query(
        `update app_waitlist_offers set status = 'accepted', resolved_at = now(), order_id = $2
          where id = $1`,
        [offer.id, held.orderId],
      );
      await tx.query(
        `update app_waitlist_entries set status = 'accepted', updated_at = now() where id = $1`,
        [offer.entry_id],
      );
      return { ok: true, orderId: held.orderId };
    });
    if (!result.ok) {
      ctx.flash(result.message, 'error');
      ctx.redirect(`/waitlist/offers/${ctx.params.token}`, 303);
      return;
    }
    ctx.redirect(`/orders/${result.orderId}`, 303);
  }, { auth: true });

  router.post('/waitlist/offers/:token/decline', async (ctx) => {
    const offer = await loadOwnOffer(ctx);
    if (!offer) return;
    const done = await db.transaction(async (tx) => {
      await tx.lock(db.LOCK.EVENT, offer.event_id);
      const row = await tx.one(
        `update app_waitlist_offers set status = 'declined', resolved_at = now()
          where id = $1 and status = 'open' returning id`,
        [offer.id],
      );
      if (!row) return false;
      await tx.query(
        `update app_waitlist_entries set status = 'declined', updated_at = now() where id = $1`,
        [offer.entry_id],
      );
      return true;
    });
    if (done) {
      ctx.flash('Offer declined; the seats go to the next person waiting.', 'ok');
      waitlistModel.makeOffers(offer.event_id).catch(() => {});
    } else {
      ctx.flash('That offer was no longer open.', 'info');
    }
    ctx.redirect(`/waitlist/offers/${ctx.params.token}`, 303);
  }, { auth: true });
};
