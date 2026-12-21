'use strict';
const db = require('../db');
const tz = require('../tz');
const { html, raw } = require('../html');
const eventsModel = require('../model/events');
const ordersModel = require('../model/orders');
const orgsModel = require('../model/orgs');
const waitlistModel = require('../model/waitlist');
const { csrf, fmtMoney, notFound, forbidden } = require('./helpers');
const { parseIntStrict, safeNextPath } = require('../util');

const SALE_WORDS = {
  not_on_sale: 'Not on sale yet',
  presale: 'Presale — a presale code is needed',
  on_sale: 'On sale',
  ended: 'Sales have ended',
  cancelled: 'Cancelled',
};

function eventCard(event) {
  const when = tz.formatLocal(event.venue.timezone, event.startsAt);
  return html`
    <li>
      <div class="spread">
        <div>
          <a href="/events/${event.id}"><strong>${event.name}</strong></a>
          <div class="small muted">${event.venue.name} · ${when}</div>
        </div>
        <div class="small muted">${event.organizationName}
          ${event.status === 'cancelled' ? html`<span class="tag cancelled">cancelled</span>` : ''}</div>
      </div>
    </li>`;
}

function seatElement(seat) {
  const classes = ['seat', seat.status];
  if (seat.accessible) classes.push('acc');
  const title = `${seat.label}${seat.accessible ? ' (accessible)' : ''} — ${seat.status}`;
  if (seat.status === 'available') {
    return html`<label class="${classes.join(' ')}" data-seat="${seat.label}"
      data-seat-status="${seat.status}" data-accessible="${seat.accessible ? 'true' : 'false'}"
      title="${title}"><input type="checkbox" name="seats" value="${seat.label}"
      aria-label="${title}"><span>${String(seat.seatNumber)}</span></label>`;
  }
  return html`<span class="${classes.join(' ')}" data-seat="${seat.label}"
    data-seat-status="${seat.status}" data-accessible="${seat.accessible ? 'true' : 'false'}"
    title="${title}"><span>${String(seat.seatNumber)}</span></span>`;
}

function sectionBlock(section, extra) {
  return html`
    <div class="panel" data-section="${section.code}"
         data-price-cents="${String(section.priceCents === null ? 0 : section.priceCents)}"
         data-available="${String(section.availableCount)}"
         ${raw(section.myWaitlist ? `data-my-waitlist="${section.myWaitlist.quantity}"` : '')}>
      <div class="spread">
        <h3>${section.name} <span class="muted small">(${section.code})</span></h3>
        <div class="small">
          ${section.priceCents === null ? 'no price' : fmtMoney(section.priceCents)} per seat ·
          <strong>${String(section.availableCount)}</strong> available ·
          ${String(section.soldCount)} sold · ${String(section.heldCount)} on hold
        </div>
      </div>
      <div class="seatmap">
        ${section.rows.map((row) => html`
          <div class="seatrow"><span class="rowlabel">${row.label}</span>
            ${row.seats.map(seatElement)}
          </div>`)}
      </div>
      ${extra || ''}
    </div>`;
}

module.exports = function register(router) {
  // ------------------------------------------------------------------ home
  router.get('/', async (ctx) => {
    const events = await eventsModel.listPublished();
    const now = Date.now();
    const upcoming = events.filter((e) => e.startsAt.getTime() >= now);
    const past = events.filter((e) => e.startsAt.getTime() < now).reverse();
    ctx.page(200, 'Events', html`
      <h1>Events on sale</h1>
      <div class="panel">
        ${upcoming.length
          ? html`<ul class="plain">${upcoming.map(eventCard)}</ul>`
          : html`<p class="muted">No upcoming events right now.</p>`}
      </div>
      <h2>Past events</h2>
      <div class="panel">
        ${past.length
          ? html`<ul class="plain">${past.slice(0, 60).map(eventCard)}</ul>`
          : html`<p class="muted">Nothing yet.</p>`}
      </div>`);
  });

  // ------------------------------------------------------------ event page
  router.get('/events/:event', async (ctx) => {
    const eventId = Number(ctx.params.event);
    const event = Number.isInteger(eventId) ? await eventsModel.load(eventId) : null;
    if (!event) {
      notFound(ctx, 'No such event.');
      return;
    }
    if (event.status === 'draft') {
      // R5.3: a draft is visible only to members of its organization.
      const role = ctx.user ? await orgsModel.roleOf(event.organizationId, ctx.user.id) : null;
      if (!role) {
        notFound(ctx, 'No such event.');
        return;
      }
    }
    const state = eventsModel.saleState(event, new Date());
    const sections = await eventsModel.seatMap(event, null, ctx.user ? ctx.user.id : null);
    const zone = event.venue.timezone;
    const open = sections.filter((s) => s.availableCount > 0);
    const closed = sections.filter((s) => s.availableCount === 0);
    const canHold = state === 'on_sale' || state === 'presale';

    const legend = html`
      <div class="legend">
        <span><i class="swatch" style="background:#eaf5ee;border-color:#8cc3a3"></i> available</span>
        <span><i class="swatch" style="background:#fdf5e3;border-color:#e0c783"></i> on hold</span>
        <span><i class="swatch" style="background:#eceae4;border-color:#cdc9bf"></i> sold</span>
        <span><i class="swatch" style="background:#eef2fb;border-color:#b9c6e4"></i> held for waiting list</span>
        <span><i class="swatch" style="box-shadow:inset 0 -3px 0 #2c5fa8"></i> accessible seat</span>
      </div>`;

    const waitlistForm = (section) => {
      if (state !== 'on_sale') return '';
      if (!ctx.user) {
        return html`<p class="small"><a href="/signin?next=${encodeURIComponent('/events/' + event.id)}">Sign in</a>
          to join the waiting list for this section.</p>`;
      }
      return html`
        <form method="post" action="/events/${event.id}/sections/${section.code}/waitlist" class="row">
          ${csrf(ctx)}
          <label for="qty-${section.code}" style="margin:0">Join the waiting list for</label>
          <input id="qty-${section.code}" name="quantity" type="number" min="1" max="4" value="1"
                 style="width:5rem" required>
          <button data-action="join-waitlist" type="submit" class="secondary">Join waiting list</button>
        </form>
        ${section.myWaitlist
          ? html`<p class="small muted">You are on this waiting list for
              ${String(section.myWaitlist.quantity)} seat(s) — ${section.myWaitlist.status}.</p>`
          : ''}`;
    };

    const holdForm = html`
      <form method="post" action="/events/${event.id}/hold">
        ${csrf(ctx)}
        <div class="panel">
          <div class="checkline">
            <input type="checkbox" id="accessible" name="accessible" value="1">
            <label for="accessible">I need accessible seating (required to choose an accessible seat)</label>
          </div>
          <label for="presale_code">Presale code${state === 'presale' ? '' : ' (if you have one)'}</label>
          <input id="presale_code" name="presale_code" type="text" value=""
                 style="max-width:18rem" autocomplete="off">
        </div>
        ${open.map((s) => sectionBlock(s))}
        <div class="panel">
          ${canHold
            ? html`<p class="small muted">Choose 1 to 6 seats, then hold them to start an order.</p>
                   <button data-action="hold-seats" type="submit">Hold selected seats</button>`
            : html`<p class="muted">${SALE_WORDS[state]}.</p>
                   <button data-action="hold-seats" type="submit" disabled>Hold selected seats</button>`}
        </div>
      </form>`;

    ctx.page(200, event.name, html`
      <div data-event-id="${String(event.id)}" data-starts-at="${tz.toRfc3339(event.startsAt)}"
           data-sale-state="${state}">
        <h1>${event.name}</h1>
        <div class="panel">
          <div class="grid two">
            <div>
              <p class="small muted" style="margin:0">Starts</p>
              <p style="margin:0"><strong>${tz.formatLocal(zone, event.startsAt)}</strong>
                 <span class="muted">(${zone})</span></p>
              <p class="small muted" style="margin:.4rem 0 0">${tz.toRfc3339(event.startsAt)}</p>
            </div>
            <div>
              <p class="small muted" style="margin:0">Venue</p>
              <p style="margin:0"><strong>${event.venue.name}</strong></p>
              <p class="small muted" style="margin:0">${event.venue.address}</p>
            </div>
          </div>
          <p>${event.description}</p>
          <p class="small">
            <span class="tag">${SALE_WORDS[state]}</span>
            ${event.onSaleAt ? html`<span class="muted">On sale from
              ${tz.formatLocal(zone, event.onSaleAt)}</span>` : ''}
            ${event.presaleAt ? html`<span class="muted">· Presale from
              ${tz.formatLocal(zone, event.presaleAt)}</span>` : ''}
            <span class="muted">· Sales end ${tz.formatLocal(zone, event.offSaleAt)}</span>
          </p>
          <p class="small muted">Facility fee ${fmtMoney(event.facilityFeeCents)} per ticket,
             plus a 7.5% service fee and 8.875% tax.</p>
          ${legend}
        </div>
        ${event.status === 'cancelled'
          ? html`<div class="flash error">This event has been cancelled. Every ticket has been refunded.</div>`
          : ''}
        ${ctx.user ? '' : html`<div class="flash info">
            <a href="/signin?next=${encodeURIComponent('/events/' + event.id)}">Sign in</a>
            to hold seats.</div>`}
        ${holdForm}
        ${closed.length ? html`<h2>Sections with no seats on sale</h2>` : ''}
        ${closed.map((s) => sectionBlock(s, waitlistForm(s)))}
      </div>`);
  });

  // ----------------------------------------------------------------- hold
  router.post('/events/:event/hold', async (ctx) => {
    const eventId = Number(ctx.params.event);
    const event = Number.isInteger(eventId) ? await eventsModel.load(eventId) : null;
    if (!event || event.status === 'draft') {
      notFound(ctx, 'No such event.');
      return;
    }
    const seatLabels = ctx.formMulti.seats || [];
    const result = await db.transaction((tx) => ordersModel.createHold(tx, {
      event,
      user: ctx.user,
      seatLabels,
      presaleCode: ctx.form.presale_code,
      accessibleTicked: ctx.form.accessible === '1',
    }));
    if (!result.ok) {
      ctx.flash(result.message, 'error');
      ctx.redirect(`/events/${event.id}`, 303);
      return;
    }
    ctx.redirect(`/orders/${result.orderId}`, 303);
  }, { auth: true });

  // ------------------------------------------------------- join waitlist
  router.post('/events/:event/sections/:code/waitlist', async (ctx) => {
    const eventId = Number(ctx.params.event);
    const event = Number.isInteger(eventId) ? await eventsModel.load(eventId) : null;
    if (!event || event.status === 'draft') {
      notFound(ctx, 'No such event.');
      return;
    }
    const section = await db.one(
      `select sec.id from sections sec where sec.venue_id = $1 and sec.code = $2`,
      [event.venueId, String(ctx.params.code).toUpperCase()],
    );
    if (!section) {
      notFound(ctx, 'No such section.');
      return;
    }
    const quantity = parseIntStrict(ctx.form.quantity, 1, 4);
    if (quantity === null) {
      ctx.flash('Ask for between 1 and 4 seats.', 'error');
      ctx.redirect(`/events/${event.id}`, 303);
      return;
    }
    const result = await db.transaction((tx) => waitlistModel.join(tx, {
      event, sectionId: section.id, user: ctx.user, quantity,
    }));
    ctx.flash(result.ok
      ? 'You are on the waiting list. We will email you if seats come free.'
      : result.message, result.ok ? 'ok' : 'error');
    ctx.redirect(`/events/${event.id}`, 303);
  }, { auth: true });
};
