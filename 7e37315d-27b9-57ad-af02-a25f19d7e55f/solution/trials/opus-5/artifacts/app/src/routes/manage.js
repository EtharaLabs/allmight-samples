'use strict';
const db = require('../db');
const tz = require('../tz');
const money = require('../money');
const config = require('../config');
const secrets = require('../secrets');
const { html, raw, esc } = require('../html');
const orgsModel = require('../model/orgs');
const eventsModel = require('../model/events');
const ordersModel = require('../model/orders');
const ticketsModel = require('../model/tickets');
const refundsModel = require('../model/refunds');
const waitlistModel = require('../model/waitlist');
const scanModel = require('../model/scan');
const emails = require('../model/emails');
const mailer = require('../mailer');
const {
  csrf, fmtMoney, notFound, forbidden, requireOrg, requireOrgEvent, requireOrgTicket, orgNav,
} = require('./helpers');
const {
  isValidName, isValidFreeText, parseIntStrict, normPromoCode, isValidPromoCode, normEmail,
} = require('../util');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function manageLinks(org, event, role) {
  const items = [
    [`/orgs/${org.id}/events/${event.id}`, 'Manage', orgsModel.can(role, 'manage')],
    [`/orgs/${org.id}/events/${event.id}/dashboard`, 'Dashboard', orgsModel.can(role, 'dashboard')],
    [`/orgs/${org.id}/events/${event.id}/orders`, 'Orders', orgsModel.can(role, 'orders')],
    [`/orgs/${org.id}/events/${event.id}/door`, 'Door list', orgsModel.can(role, 'door')],
    [`/orgs/${org.id}/events/${event.id}/codes`, 'Promo codes', orgsModel.can(role, 'manage')],
    [`/orgs/${org.id}/events/${event.id}/devices`, 'Scanners', orgsModel.can(role, 'devices')],
    [`/orgs/${org.id}/events/${event.id}/reminders`, 'Reminders', orgsModel.can(role, 'reminders')],
    [`/orgs/${org.id}/events/${event.id}/attendees.csv`, 'Attendees CSV', orgsModel.can(role, 'export')],
  ].filter((i) => i[2]);
  return html`<nav class="row small" style="margin:.5rem 0 1rem">
    ${items.map(([href, label]) => html`<a href="${href}">${label}</a>`)}</nav>`;
}

function eventHeader(org, event, role) {
  return html`
    <h1>${event.name}</h1>
    <p class="small muted">${org.name} · ${event.venue.name} ·
       ${tz.formatLocal(event.venue.timezone, event.startsAt)}
       (${tz.toRfc3339(event.startsAt)}) · <span class="tag ${event.status}">${event.status}</span></p>
    ${manageLinks(org, event, role)}`;
}

/** Turn an organizer-typed wall-clock field into an instant. */
function readWall(zone, value, label) {
  const raw0 = typeof value === 'string' ? value.trim() : '';
  if (!raw0) return { empty: true, instant: null };
  const fields = tz.parseWallString(raw0);
  if (!fields) return { error: `${label} must look like 2027-06-12T20:00.` };
  const r = tz.wallToInstant(zone, fields, false);
  if (!r.ok) {
    return { error: `${label} does not exist in ${zone}: the clocks move forward over that time.` };
  }
  return { empty: false, instant: r.instant, fields, text: raw0 };
}

function wallColumns(zone, instant) {
  if (!instant) return { local: null, fold: 0 };
  const p = tz.wallPartsOf(zone, instant.getTime());
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const local = `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
  const candidates = tz.candidateInstants(zone, p);
  const fold = candidates.length === 2 && candidates[1] === instant.getTime() ? 1 : 0;
  return { local, fold };
}

// ---------------------------------------------------------------------------

module.exports = function register(router) {
  // ------------------------------------------------------------ new event
  async function newEventPage(ctx, org, values, error, status) {
    const venues = await orgsModel.venues(org.id);
    const venueId = values && values.venue_id ? Number(values.venue_id) : (venues[0] ? venues[0].id : null);
    const sections = venueId ? await orgsModel.venueSections(venueId) : [];
    ctx.page(status || 200, 'Create an event', html`
      <h1>Create an event</h1>
      ${orgNav(org, 'owner')}
      ${error ? html`<div class="flash error">${error}</div>` : ''}
      ${venues.length === 0
        ? html`<div class="panel"><p>Add a venue first.</p>
            <p><a class="btn" href="/orgs/${org.id}/venues/new">Add a venue</a></p></div>`
        : html`
        <form method="post" action="/orgs/${org.id}/events/new">
          ${csrf(ctx)}
          <div class="panel">
            <label for="venue_id">Venue</label>
            <select id="venue_id" name="venue_id">
              ${venues.map((v) => html`<option value="${String(v.id)}"
                ${raw(Number(v.id) === Number(venueId) ? 'selected' : '')}>${v.name} (${v.timezone})</option>`)}
            </select>
            <p class="small muted">Save the form once to load the chosen venue's sections for pricing.</p>
            <label for="name">Event name</label>
            <input id="name" name="name" type="text" value="${(values && values.name) || ''}" required>
            <label for="description">Description</label>
            <textarea id="description" name="description">${(values && values.description) || ''}</textarea>
            <label for="facility_fee_cents">Facility fee per ticket, in cents</label>
            <input id="facility_fee_cents" name="facility_fee_cents" type="number" min="0"
                   value="${(values && values.facility_fee_cents) || '0'}" required>
          </div>
          <div class="panel">
            <h2 style="margin-top:0">Times (local to the venue)</h2>
            <div class="grid two">
              <div>
                <label for="starts_at">Start</label>
                <input id="starts_at" name="starts_at" type="datetime-local"
                       value="${(values && values.starts_at) || ''}" required>
                <label for="on_sale_at">On sale</label>
                <input id="on_sale_at" name="on_sale_at" type="datetime-local"
                       value="${(values && values.on_sale_at) || ''}" required>
              </div>
              <div>
                <label for="off_sale_at">Off sale (optional — defaults to the start)</label>
                <input id="off_sale_at" name="off_sale_at" type="datetime-local"
                       value="${(values && values.off_sale_at) || ''}">
                <label for="presale_at">Presale start (optional)</label>
                <input id="presale_at" name="presale_at" type="datetime-local"
                       value="${(values && values.presale_at) || ''}">
                <label for="presale_code">Presale code (needed exactly when there is a presale)</label>
                <input id="presale_code" name="presale_code" type="text" maxlength="20"
                       value="${(values && values.presale_code) || ''}">
              </div>
            </div>
          </div>
          <div class="panel">
            <h2 style="margin-top:0">Face prices, in cents (at least 100 each)</h2>
            ${sections.length
              ? sections.map((s) => html`
                  <label for="price_${s.code}">${s.name} (${s.code}) — ${String(s.seat_count)} seats</label>
                  <input id="price_${s.code}" name="price_${s.code}" type="number" min="100"
                         value="${(values && values['price_' + s.code]) || ''}" required>`)
              : html`<p class="muted">This venue has no sections yet.</p>`}
          </div>
          <p><button data-action="create-event" type="submit">Create event</button></p>
        </form>`}`);
  }

  router.get('/orgs/:org/events/new', async (ctx) => {
    const found = await requireOrg(ctx, 'manage');
    if (!found) return;
    const venueId = ctx.query.get('venue_id');
    await newEventPage(ctx, found.org, venueId ? { venue_id: venueId } : null);
  }, { auth: true });

  router.post('/orgs/:org/events/new', async (ctx) => {
    const found = await requireOrg(ctx, 'manage');
    if (!found) return;
    const { org } = found;
    const values = Object.assign({}, ctx.form);
    const fail = (msg) => newEventPage(ctx, org, values, msg, 400);

    const venue = await orgsModel.getVenue(org.id, Number(ctx.form.venue_id));
    if (!venue) return fail('Choose one of this organization’s venues.');
    const zone = venue.timezone;
    const name = typeof ctx.form.name === 'string' ? ctx.form.name : '';
    if (!isValidName(name)) return fail('Enter an event name of 1 to 100 characters.');
    const description = typeof ctx.form.description === 'string'
      ? ctx.form.description.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      : '';
    if (description.length > 5000) return fail('The description is too long.');
    const facilityFee = parseIntStrict(ctx.form.facility_fee_cents, 0, 10000000);
    if (facilityFee === null) return fail('The facility fee must be a whole number of cents, 0 or more.');

    const starts = readWall(zone, ctx.form.starts_at, 'The start');
    if (starts.error) return fail(starts.error);
    if (starts.empty) return fail('Enter the start time.');
    if (starts.instant.getTime() <= Date.now()) return fail('The start must be in the future.');

    const onSale = readWall(zone, ctx.form.on_sale_at, 'The on-sale time');
    if (onSale.error) return fail(onSale.error);
    if (onSale.empty) return fail('Enter the on-sale time.');

    const offSale = readWall(zone, ctx.form.off_sale_at, 'The off-sale time');
    if (offSale.error) return fail(offSale.error);

    const presale = readWall(zone, ctx.form.presale_at, 'The presale time');
    if (presale.error) return fail(presale.error);

    const presaleCodeRaw = typeof ctx.form.presale_code === 'string' ? ctx.form.presale_code.trim() : '';
    const presaleCode = normPromoCode(presaleCodeRaw);
    if (!presale.empty && !presaleCodeRaw) {
      return fail('A presale needs a presale code.');
    }
    if (presale.empty && presaleCodeRaw) {
      return fail('A presale code needs a presale time.');
    }
    if (!presale.empty && !isValidPromoCode(presaleCode)) {
      return fail('A presale code is 4 to 20 letters A–Z and digits.');
    }
    if (!presale.empty && presale.instant.getTime() >= onSale.instant.getTime()) {
      return fail('The presale must start before the on-sale time.');
    }
    const salesEnd = offSale.empty ? starts.instant : offSale.instant;
    if (onSale.instant.getTime() >= salesEnd.getTime()) {
      return fail(offSale.empty
        ? 'Sales must open before the event starts.'
        : 'The on-sale time must come before the off-sale time.');
    }
    if (!offSale.empty && offSale.instant.getTime() > starts.instant.getTime()) {
      return fail('The off-sale time cannot be after the start.');
    }

    const sections = await orgsModel.venueSections(venue.id);
    if (!sections.length) return fail('This venue has no sections yet.');
    const prices = [];
    for (const s of sections) {
      const cents = parseIntStrict(ctx.form[`price_${s.code}`], 100, 100000000);
      if (cents === null) {
        return fail(`Give section ${s.code} a face price of at least 100 cents.`);
      }
      prices.push({ sectionId: s.id, cents });
    }

    const startsCols = wallColumns(zone, starts.instant);
    const onSaleCols = wallColumns(zone, onSale.instant);
    const offSaleCols = offSale.empty ? { local: null, fold: 0 } : wallColumns(zone, offSale.instant);
    const presaleCols = presale.empty ? { local: null, fold: 0 } : wallColumns(zone, presale.instant);

    const eventId = await db.transaction(async (tx) => {
      const row = await tx.one(
        `insert into events (organization_id, venue_id, name, description, starts_local, starts_fold,
                             on_sale_local, on_sale_fold, off_sale_local, off_sale_fold,
                             presale_local, presale_fold, presale_code, status, facility_fee_cents)
         values ($1,$2,$3,$4,$5::timestamp,$6,$7::timestamp,$8,$9::timestamp,$10,$11::timestamp,$12,$13,'draft',$14)
         returning id`,
        [org.id, venue.id, name, description, startsCols.local, startsCols.fold,
          onSaleCols.local, onSaleCols.fold, offSaleCols.local, offSaleCols.fold,
          presaleCols.local, presaleCols.fold, presale.empty ? null : presaleCode, facilityFee],
      );
      for (const p of prices) {
        await tx.query(
          'insert into event_prices (event_id, section_id, price_cents) values ($1, $2, $3)',
          [row.id, p.sectionId, p.cents],
        );
      }
      return row.id;
    });
    ctx.flash('Event created as a draft. Publish it when you are ready.', 'ok');
    ctx.redirect(`/orgs/${org.id}/events/${eventId}`, 303);
  }, { auth: true });

  // --------------------------------------------------------- manage page
  router.get('/orgs/:org/events/:event', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'manage');
    if (!found) return;
    const { org, role, event } = found;
    const zone = event.venue.timezone;
    const canManage = orgsModel.can(role, 'manage');
    const isOwner = role === 'owner';
    const started = event.startsAt.getTime() <= Date.now();
    const hasLegacy = await eventsModel.hasLegacyTickets(event.id);
    const canCancel = isOwner && event.status === 'published' && !hasLegacy;
    const prices = await db.rows(
      `select sec.code, sec.name, ep.price_cents from event_prices ep
         join sections sec on sec.id = ep.section_id
        where ep.event_id = $1 order by sec.code`,
      [event.id],
    );

    ctx.page(200, event.name, html`
      <div data-event-id="${String(event.id)}" data-event-status="${event.status}"
           data-starts-at="${tz.toRfc3339(event.startsAt)}">
        ${eventHeader(org, event, role)}
        <div class="grid two">
          <div class="panel">
            <h2 style="margin-top:0">When</h2>
            <dl class="breakdown">
              <dt>Start</dt><dd>${tz.formatLocal(zone, event.startsAt)}</dd>
              <dt>On sale</dt><dd>${event.onSaleAt ? tz.formatLocal(zone, event.onSaleAt) : '—'}</dd>
              <dt>Off sale</dt><dd>${tz.formatLocal(zone, event.offSaleAt)}</dd>
              <dt>Presale</dt><dd>${event.presaleAt
                ? html`${tz.formatLocal(zone, event.presaleAt)} · code <code>${event.presaleCode}</code>`
                : '—'}</dd>
              <dt>Sale state now</dt><dd>${eventsModel.saleState(event, new Date())}</dd>
            </dl>
            <p class="small muted">Times are local to ${zone}. Start in UTC:
               ${tz.toRfc3339(event.startsAt)}.</p>
          </div>
          <div class="panel">
            <h2 style="margin-top:0">Prices</h2>
            <dl class="breakdown">
              ${prices.map((p) => html`<dt>${p.name} (${p.code})</dt>
                <dd>${fmtMoney(p.price_cents)}</dd>`)}
              <dt>Facility fee per ticket</dt><dd>${fmtMoney(event.facilityFeeCents)}</dd>
            </dl>
            <p class="small"><a href="/events/${event.id}">Open the public event page</a></p>
          </div>
        </div>

        ${canManage && event.status === 'draft' ? html`
          <div class="panel">
            <h2 style="margin-top:0">Publish</h2>
            <p class="small">A draft is visible only to members of ${org.name}.</p>
            <form method="post" action="/orgs/${org.id}/events/${event.id}/publish">
              ${csrf(ctx)}
              <button data-action="publish-event" type="submit">Publish this event</button>
            </form>
          </div>` : ''}

        ${canManage && event.status === 'published' && !started ? html`
          <div class="panel">
            <h2 style="margin-top:0">Reschedule</h2>
            <p class="small">Everyone who has already paid gets a full refund right until the new start.</p>
            <form method="post" action="/orgs/${org.id}/events/${event.id}/reschedule" class="row">
              ${csrf(ctx)}
              <input name="starts_at" type="datetime-local"
                     value="${tz.toWallInputValue(zone, event.startsAt)}" required>
              <button data-action="reschedule-event" type="submit">Reschedule</button>
            </form>
          </div>` : ''}

        ${isOwner && event.status === 'published' ? html`
          <div class="panel">
            <h2 style="margin-top:0">Cancel this event</h2>
            ${canCancel ? html`
              <p>Cancelling will:</p>
              <ul>
                <li>end every hold at once and stop all sales;</li>
                <li><strong>refund every ticket</strong> of this event to the card that paid;</li>
                <li>email every buyer and every current holder;</li>
                <li>close the waiting lists.</li>
              </ul>
              <p><strong>This cannot be undone.</strong></p>
              <form method="post" action="/orgs/${org.id}/events/${event.id}/cancel">
                ${csrf(ctx)}
                <button data-action="cancel-event" class="danger" type="submit">Cancel this event</button>
              </form>`
              : html`<p class="muted">This event has tickets sold by the old platform, so it cannot be
                  cancelled here. Refund those tickets on the old platform first, then contact support.</p>`}
          </div>` : ''}
      </div>`);
  }, { auth: true });

  // ------------------------------------------------------------- publish
  router.post('/orgs/:org/events/:event/publish', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'manage');
    if (!found) return;
    const { org, event } = found;
    if (event.status !== 'draft') {
      ctx.flash('Only a draft can be published.', 'error');
    } else {
      await db.query(`update events set status = 'published' where id = $1 and status = 'draft'`,
        [event.id]);
      ctx.flash('The event is published and visible to everyone.', 'ok');
    }
    ctx.redirect(`/orgs/${org.id}/events/${event.id}`, 303);
  }, { auth: true });

  // ---------------------------------------------------------- reschedule
  router.post('/orgs/:org/events/:event/reschedule', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'manage');
    if (!found) return;
    const { org, event } = found;
    const zone = event.venue.timezone;
    const redirect = () => ctx.redirect(`/orgs/${org.id}/events/${event.id}`, 303);

    if (event.status !== 'published') {
      ctx.flash('Only a published event can be rescheduled.', 'error');
      return redirect();
    }
    if (event.startsAt.getTime() <= Date.now()) {
      ctx.flash('This event has already started.', 'error');
      return redirect();
    }
    const starts = readWall(zone, ctx.form.starts_at, 'The new start');
    if (starts.error) {
      ctx.flash(starts.error, 'error');
      return redirect();
    }
    if (starts.empty) {
      ctx.flash('Enter the new start time.', 'error');
      return redirect();
    }
    if (starts.instant.getTime() <= Date.now()) {
      ctx.flash('The new start must be in the future.', 'error');
      return redirect();
    }
    const cols = wallColumns(zone, starts.instant);
    await db.query(
      `update events set starts_local = $2::timestamp, starts_fold = $3, last_rescheduled_at = now()
        where id = $1`,
      [event.id, cols.local, cols.fold],
    );
    ctx.flash('The event has been rescheduled.', 'ok');
    return redirect();
  }, { auth: true });

  // -------------------------------------------------------------- cancel
  router.post('/orgs/:org/events/:event/cancel', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'cancel');
    if (!found) return;
    const { org, event } = found;
    const redirect = () => ctx.redirect(`/orgs/${org.id}/events/${event.id}`, 303);

    if (event.status !== 'published') {
      ctx.flash('Only a published event can be cancelled.', 'error');
      return redirect();
    }
    if (await eventsModel.hasLegacyTickets(event.id)) {
      ctx.flash('This event has tickets from the old platform, so it cannot be cancelled here.', 'error');
      return redirect();
    }

    await db.transaction(async (tx) => {
      await tx.lock(db.LOCK.EVENT, event.id);
      const fresh = await tx.one('select status from events where id = $1 for update', [event.id]);
      if (!fresh || fresh.status !== 'published') return;
      await tx.query(`update events set status = 'cancelled' where id = $1`, [event.id]);

      // Holds end at once.
      await tx.query(
        `update app_orders set status = 'expired', ended_at = now(), session_expire_pending = true
          where event_id = $1 and status = 'pending'`,
        [event.id],
      );
      await waitlistModel.closeForEvent(tx, event.id);

      // Refund whatever is still owed on every ticket.
      const tickets = await tx.rows(
        `select t.id, t.order_id, t.total_cents, t.status,
                coalesce((select sum(r.amount_cents) from app_refunds r
                           where r.ticket_id = t.id and r.status in ('completed','pending','sent')), 0)::int
                  as already,
                o.payment_intent_id
           from app_tickets t join app_orders o on o.id = t.order_id
          where t.event_id = $1`,
        [event.id],
      );
      for (const t of tickets) {
        const remaining = t.total_cents - t.already;
        if (remaining > 0) {
          await refundsModel.createTicketRefund(tx, {
            ticket: { id: Number(t.id) },
            orderId: Number(t.order_id),
            eventId: event.id,
            amountCents: remaining,
            kind: 'cancellation',
            notify: 'none',
            paymentIntentId: t.payment_intent_id,
          });
        }
      }

      // One cancellation email per distinct address that bought or holds a ticket.
      const people = await tx.rows(
        `select ${require('../util').emailNormSql('addr')} as norm,
                min(addr) as addr, min(nm) as nm
           from (
             select t.holder_email as addr, t.holder_name as nm,
                    sec.code, s.row_label, s.seat_number
               from app_tickets t join seats s on s.id = t.seat_id
               join sections sec on sec.id = s.section_id
              where t.event_id = $1
             union all
             select u.email, u.full_name, sec.code, s.row_label, s.seat_number
               from app_tickets t join app_orders o on o.id = t.order_id
               join users u on u.id = o.buyer_user_id
               join seats s on s.id = t.seat_id
               join sections sec on sec.id = s.section_id
              where t.event_id = $1
           ) x
          group by 1`,
        [event.id],
      );
      for (const p of people) {
        await emails.sendEventCancelled(tx, {
          toEmail: String(p.addr).trim(),
          toName: p.nm,
          event,
          eventId: event.id,
        });
      }
    });

    mailer.scheduleFlush();
    refundsModel.processPending().catch(() => {});
    ctx.flash('The event is cancelled, every ticket is being refunded and everyone has been emailed.', 'ok');
    return redirect();
  }, { auth: true });

  // ---------------------------------------------------------- promo codes
  async function codesPage(ctx, org, role, event, error) {
    const codes = await db.rows(
      `select pc.*,
              (select count(*) from app_order_codes oc join app_orders o on o.id = oc.order_id
                where oc.promo_code_id = pc.id
                  and (o.status = 'paid' or (o.status = 'pending' and o.hold_expires_at > now())))::int
                as in_use
         from app_promo_codes pc where pc.event_id = $1 order by pc.code`,
      [event.id],
    );
    ctx.page(error ? 400 : 200, 'Promo codes', html`
      <div data-event-id="${String(event.id)}">
        ${eventHeader(org, event, role)}
        ${error ? html`<div class="flash error">${error}</div>` : ''}
        <div class="panel">
          <h2 style="margin-top:0">Codes for this event</h2>
          ${codes.length ? html`
            <div class="tablewrap"><table>
              <thead><tr><th>Code</th><th>Kind</th><th>Value</th><th>Minimum subtotal</th>
                <th>Max redemptions</th><th>In use</th></tr></thead>
              <tbody>${codes.map((c) => html`
                <tr data-promo-code="${c.code}">
                  <td><code>${c.code}</code></td>
                  <td>${c.kind}</td>
                  <td>${c.kind === 'percent' ? `${c.value}%` : fmtMoney(c.value)}</td>
                  <td>${fmtMoney(c.min_subtotal_cents)}</td>
                  <td>${c.max_redemptions === null ? 'unlimited' : String(c.max_redemptions)}</td>
                  <td>${String(c.in_use)}</td>
                </tr>`)}</tbody>
            </table></div>` : html`<p class="muted">No promo codes yet.</p>`}
        </div>
        <div class="panel" style="max-width:36rem">
          <h2 style="margin-top:0">Create a code</h2>
          <form method="post" action="/orgs/${org.id}/events/${event.id}/codes">
            ${csrf(ctx)}
            <label for="code">Code (4–20 of A–Z and 0–9)</label>
            <input id="code" name="code" type="text" maxlength="20" required>
            <label for="kind">Kind</label>
            <select id="kind" name="kind">
              <option value="percent">percent</option>
              <option value="fixed">fixed</option>
            </select>
            <label for="value">Value (1–100 for percent, cents for fixed)</label>
            <input id="value" name="value" type="number" min="1" required>
            <label for="min_subtotal_cents">Minimum face subtotal, in cents</label>
            <input id="min_subtotal_cents" name="min_subtotal_cents" type="number" min="0" value="0" required>
            <label for="max_redemptions">Maximum redemptions (leave empty for unlimited)</label>
            <input id="max_redemptions" name="max_redemptions" type="number" min="1">
            <p><button data-action="create-code" type="submit">Create code</button></p>
          </form>
        </div>
      </div>`);
  }

  router.get('/orgs/:org/events/:event/codes', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'manage');
    if (!found) return;
    await codesPage(ctx, found.org, found.role, found.event);
  }, { auth: true });

  router.post('/orgs/:org/events/:event/codes', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'manage');
    if (!found) return;
    const { org, role, event } = found;
    const code = normPromoCode(ctx.form.code);
    const kind = String(ctx.form.kind || '');
    if (!isValidPromoCode(code)) {
      return codesPage(ctx, org, role, event, 'A code is 4 to 20 characters of A–Z and 0–9.');
    }
    if (kind !== 'percent' && kind !== 'fixed') {
      return codesPage(ctx, org, role, event, 'Choose the kind percent or fixed.');
    }
    const value = kind === 'percent'
      ? parseIntStrict(ctx.form.value, 1, 100)
      : parseIntStrict(ctx.form.value, 1, 100000000);
    if (value === null) {
      return codesPage(ctx, org, role, event, kind === 'percent'
        ? 'A percentage value is a whole number from 1 to 100.'
        : 'A fixed value is a whole number of cents, 1 or more.');
    }
    const minSubtotal = parseIntStrict(ctx.form.min_subtotal_cents, 0, 100000000);
    if (minSubtotal === null) {
      return codesPage(ctx, org, role, event, 'The minimum subtotal is a whole number of cents, 0 or more.');
    }
    const maxRaw = String(ctx.form.max_redemptions === undefined ? '' : ctx.form.max_redemptions).trim();
    let maxRedemptions = null;
    if (maxRaw !== '') {
      maxRedemptions = parseIntStrict(maxRaw, 1, 1000000000);
      if (maxRedemptions === null) {
        return codesPage(ctx, org, role, event, 'Maximum redemptions must be 1 or more, or left empty.');
      }
    }
    try {
      await db.query(
        `insert into app_promo_codes (event_id, code, kind, value, min_subtotal_cents, max_redemptions)
         values ($1, $2, $3, $4, $5, $6)`,
        [event.id, code, kind, value, minSubtotal, maxRedemptions],
      );
    } catch (err) {
      if (err && err.code === '23505') {
        return codesPage(ctx, org, role, event, 'That code already exists for this event.');
      }
      throw err;
    }
    ctx.flash(`Code ${code} created.`, 'ok');
    ctx.redirect(`/orgs/${org.id}/events/${event.id}/codes`, 303);
    return undefined;
  }, { auth: true });

  // -------------------------------------------------------------- orders
  router.get('/orgs/:org/events/:event/orders', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'orders');
    if (!found) return;
    const { org, role, event } = found;
    const zone = event.venue.timezone;
    const tickets = await ticketsModel.listForEvent(event.id, zone);
    const orders = await db.rows(
      `select o.id, o.status, o.created_at, o.paid_at, o.hold_expires_at, o.amount_paid_cents,
              u.full_name as buyer_name, u.email as buyer_email
         from app_orders o join users u on u.id = o.buyer_user_id
        where o.event_id = $1 order by o.id desc limit 500`,
      [event.id],
    );
    const byOrder = new Map();
    for (const t of tickets) {
      if (!byOrder.has(t.orderId)) byOrder.set(t.orderId, []);
      byOrder.get(t.orderId).push(t);
    }
    const legacyOrders = await db.rows(
      `select id, buyer_name, buyer_email, placed_local, placed_fold, total_cents
         from legacy_orders where event_id = $1 order by id desc limit 500`,
      [event.id],
    );

    const ticketRow = (t) => html`
      <tr data-ticket-id="${String(t.id)}" data-ticket-status="${t.status}">
        <td>${t.label}</td>
        <td>${t.holderName}<div class="small muted">${t.holderEmailNorm}</div></td>
        <td><span class="tag ${t.status}">${t.status}</span>
          ${t.legacy ? html`<span class="tag">old platform</span>` : ''}</td>
        <td>${fmtMoney(t.totalCents)}${t.refundedCents
          ? html`<div class="small muted">refunded ${fmtMoney(t.refundedCents)}</div>` : ''}</td>
        <td>${t.admission ? tz.toRfc3339(t.admission.at) : html`<span class="muted">—</span>`}</td>
        <td>${!t.legacy && t.status === 'valid'
          ? html`<form method="post" action="/orgs/${org.id}/tickets/${t.id}/refund">
              ${csrf(ctx)}
              <button data-action="organizer-refund" class="secondary" type="submit">
                Refund ${fmtMoney(t.totalCents)}</button></form>`
          : html`<span class="small muted">—</span>`}</td>
      </tr>`;

    ctx.page(200, 'Orders', html`
      <div data-event-id="${String(event.id)}">
        ${eventHeader(org, event, role)}
        <div class="panel">
          <h2 style="margin-top:0">Orders placed here</h2>
          ${orders.length ? orders.map((o) => html`
            <div class="panel" data-order-id="${String(o.id)}" data-order-status="${
              ordersModel.effectiveStatus(o)}">
              <div class="spread">
                <div><strong>Order ${String(o.id)}</strong> ·
                  ${o.buyer_name} <span class="muted">${normEmail(o.buyer_email)}</span></div>
                <div><span class="tag ${ordersModel.effectiveStatus(o)}">${
                  ordersModel.effectiveStatus(o)}</span>
                  ${o.paid_at ? html`<span class="small muted">paid ${tz.toRfc3339(o.paid_at)}</span>` : ''}</div>
              </div>
              ${(byOrder.get(o.id) || []).length ? html`
                <div class="tablewrap"><table>
                  <thead><tr><th>Seat</th><th>Holder</th><th>Status</th><th>Total</th>
                    <th>Admitted</th><th>Refund</th></tr></thead>
                  <tbody>${(byOrder.get(o.id) || []).map(ticketRow)}</tbody>
                </table></div>` : html`<p class="small muted">No tickets issued for this order.</p>`}
            </div>`) : html`<p class="muted">No orders placed through this application yet.</p>`}
        </div>
        ${legacyOrders.length ? html`
          <div class="panel">
            <h2 style="margin-top:0">Orders from the old platform</h2>
            ${legacyOrders.map((o) => html`
              <div class="panel" data-order-id="${String(o.id)}" data-order-status="paid">
                <div class="spread">
                  <div><strong>Order ${String(o.id)}</strong> ·
                    ${o.buyer_name} <span class="muted">${normEmail(o.buyer_email)}</span></div>
                  <div class="small muted">placed
                    ${tz.toRfc3339(tz.legacyToInstant(zone, o.placed_local, o.placed_fold))}</div>
                </div>
                <div class="tablewrap"><table>
                  <thead><tr><th>Seat</th><th>Holder</th><th>Status</th><th>Total</th>
                    <th>Admitted</th><th>Refund</th></tr></thead>
                  <tbody>${(byOrder.get(o.id) || []).map(ticketRow)}</tbody>
                </table></div>
              </div>`)}
          </div>` : ''}
      </div>`);
  }, { auth: true });

  // --------------------------------------------------- organizer refund
  router.post('/orgs/:org/tickets/:ticket/refund', async (ctx) => {
    const found = await requireOrgTicket(ctx, 'orders');
    if (!found) return;
    const { org, ticket, event } = found;
    let message = null;
    if (ticket.legacy) {
      message = 'Tickets sold by the old platform cannot be refunded here.';
    } else {
      message = await db.transaction(async (tx) => {
        await tx.lock(db.LOCK.TICKET, Number(ticket.id) % 2147483647);
        const fresh = await ticketsModel.load(ticket.id, tx);
        if (!fresh || fresh.status !== 'valid') return 'Only a valid ticket can be refunded.';
        const order = await tx.one(
          'select payment_intent_id from app_orders where id = $1', [fresh.orderId]);
        await refundsModel.createTicketRefund(tx, {
          ticket: fresh,
          orderId: fresh.orderId,
          eventId: fresh.eventId,
          amountCents: fresh.totalCents,
          kind: 'organizer',
          notify: 'refund',
          paymentIntentId: order ? order.payment_intent_id : null,
        });
        return null;
      });
    }
    if (message) ctx.flash(message, 'error');
    else {
      ctx.flash('Refund started; the buyer will be emailed when it completes.', 'ok');
      refundsModel.processPending().catch(() => {});
    }
    ctx.redirect(`/orgs/${org.id}/events/${event.id}/orders`, 303);
  }, { auth: true });

  // ----------------------------------------------------------- dashboard
  router.get('/orgs/:org/events/:event/dashboard', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'dashboard');
    if (!found) return;
    const { org, role, event } = found;
    const figures = await computeDashboard(event);
    const statBlock = (f) => html`
      <div class="stats">
        <div class="stat"><div class="k">Capacity</div><div class="v">${String(f.capacity)}</div></div>
        <div class="stat"><div class="k">Sold</div><div class="v">${String(f.sold)}</div></div>
        <div class="stat"><div class="k">Held</div><div class="v">${String(f.held)}</div></div>
        <div class="stat"><div class="k">Available</div><div class="v">${String(f.available)}</div></div>
        <div class="stat"><div class="k">Admitted</div><div class="v">${String(f.admitted)}</div></div>
        <div class="stat"><div class="k">Gross</div><div class="v">${fmtMoney(f.gross)}</div></div>
        <div class="stat"><div class="k">Refunded</div><div class="v">${fmtMoney(f.refunded)}</div></div>
        <div class="stat"><div class="k">Net</div><div class="v">${fmtMoney(f.net)}</div></div>
      </div>`;
    const figureAttrs = (f) => raw(
      `data-capacity="${f.capacity}" data-sold="${f.sold}" data-held="${f.held}" `
      + `data-available="${f.available}" data-admitted="${f.admitted}" `
      + `data-gross-cents="${f.gross}" data-refunded-cents="${f.refunded}" data-net-cents="${f.net}"`);

    ctx.page(200, 'Dashboard', html`
      <div data-event-id="${String(event.id)}">
        ${eventHeader(org, event, role)}
        <div class="panel" data-dashboard-event-id="${String(event.id)}" ${figureAttrs(figures.total)}>
          <h2 style="margin-top:0">Whole event</h2>
          ${statBlock(figures.total)}
        </div>
        <h2>By section</h2>
        ${figures.sections.map((s) => html`
          <div class="panel" data-section="${s.code}" ${figureAttrs(s)}>
            <div class="spread"><h3 style="margin:0">${s.name}
              <span class="muted small">(${s.code})</span></h3></div>
            ${statBlock(s)}
          </div>`)}
      </div>`);
  }, { auth: true });

  // -------------------------------------------------------- attendee CSV
  router.get('/orgs/:org/events/:event/attendees.csv', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'export');
    if (!found) return;
    const { event } = found;
    const zone = event.venue.timezone;
    const tickets = await ticketsModel.listForEvent(event.id, zone);
    const header = 'ticket_id,order_id,section,row,seat,holder_name,holder_email,buyer_name,'
      + 'buyer_email,status,total_cents,refunded_cents,purchased_at,checked_in_at,gate';
    const lines = [header];
    for (const t of tickets) {
      lines.push([
        csvField(t.id),
        csvField(t.orderId),
        csvField(t.sectionCode),
        csvField(t.rowLabel),
        csvField(t.seatNumber),
        csvField(t.holderName, true),
        csvField(t.holderEmailNorm, true),
        csvField(t.buyerName, true),
        csvField(t.buyerEmailNorm, true),
        csvField(t.status),
        csvField(t.totalCents),
        csvField(t.refundedCents),
        csvField(t.purchasedAt ? tz.toRfc3339(t.purchasedAt) : ''),
        csvField(t.admission ? tz.toRfc3339(t.admission.at) : ''),
        csvField(t.admission ? (t.admission.gate || '') : '', true),
      ].join(','));
    }
    ctx.setHeader('Content-Disposition', `attachment; filename="attendees-${event.id}.csv"`);
    ctx.send(200, 'text/csv; charset=utf-8', lines.join('\r\n') + '\r\n');
  }, { auth: true });

  // ------------------------------------------------------------ door list
  router.get('/orgs/:org/events/:event/door', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'door');
    if (!found) return;
    const { org, role, event } = found;
    const zone = event.venue.timezone;
    const tickets = await ticketsModel.listForEvent(event.id, zone);
    const admittedCount = tickets.filter((t) => t.admission).length;
    ctx.page(200, 'Door list', html`
      <div data-event-id="${String(event.id)}">
        ${eventHeader(org, event, role)}
        <div class="panel">
          <p class="small muted">${String(admittedCount)} of ${String(tickets.length)} tickets admitted.
            Scans are accepted from three hours before the start until six hours after it.</p>
          <div class="tablewrap"><table>
            <thead><tr><th>Seat</th><th>Holder</th><th>Status</th><th>Admitted</th><th></th></tr></thead>
            <tbody>
            ${tickets.map((t) => html`
              <tr data-ticket-id="${String(t.id)}" data-ticket-status="${t.status}"
                  data-admitted-at="${t.admission ? tz.toRfc3339(t.admission.at) : ''}">
                <td>${t.label}</td>
                <td>${t.holderName}<div class="small muted">${t.holderEmailNorm}</div></td>
                <td><span class="tag ${t.status}">${t.status}</span></td>
                <td>${t.admission
                  ? html`${tz.formatLocal(zone, t.admission.at)}
                      <div class="small muted">gate ${t.admission.gate}</div>`
                  : html`<span class="muted">—</span>`}</td>
                <td>${t.status === 'valid' && !t.admission
                  ? html`<form method="post" action="/orgs/${org.id}/tickets/${t.id}/checkin">
                      ${csrf(ctx)}
                      <button data-action="door-checkin" type="submit">Check in</button></form>`
                  : ''}</td>
              </tr>`)}
            </tbody>
          </table></div>
        </div>
      </div>`);
  }, { auth: true });

  router.post('/orgs/:org/tickets/:ticket/checkin', async (ctx) => {
    const found = await requireOrgTicket(ctx, 'door');
    if (!found) return;
    const { org, ticket, event } = found;
    const result = await scanModel.doorCheckIn(event.id, ticket.id, new Date());
    if (result.result === 'admitted') ctx.flash(`Seat ${ticket.label} admitted.`, 'ok');
    else if (result.result === 'already_admitted') {
      ctx.flash(`Seat ${ticket.label} was already admitted at ${result.admitted_at} (${result.gate}).`, 'info');
    } else {
      ctx.flash(`Seat ${ticket.label} refused: ${result.reason}.`, 'error');
    }
    ctx.redirect(`/orgs/${org.id}/events/${event.id}/door`, 303);
  }, { auth: true });

  // -------------------------------------------------------------- devices
  async function devicesPage(ctx, org, role, event, created, error) {
    const devices = await db.rows(
      'select id, label, revoked, created_at from app_devices where event_id = $1 order by id',
      [event.id]);
    ctx.page(error ? 400 : 200, 'Scanner devices', html`
      <div data-event-id="${String(event.id)}">
        ${eventHeader(org, event, role)}
        ${error ? html`<div class="flash error">${error}</div>` : ''}
        ${created ? html`
          <div class="panel" data-device-id="${String(created.id)}">
            <h2 style="margin-top:0">New device key</h2>
            <p>This is the only time the key for <strong>${created.label}</strong> is shown.
               Copy it into the scanner now.</p>
            <p class="qr" data-device-key="${created.key}">${created.key}</p>
            <p class="small muted">Scanners send it as
               <code>Authorization: Bearer &lt;key&gt;</code> to
               <code>/api/scan</code> and <code>/api/scan/batch</code>.</p>
          </div>` : ''}
        <div class="panel">
          <h2 style="margin-top:0">Devices</h2>
          ${devices.length ? html`
            <div class="tablewrap"><table>
              <thead><tr><th>Label</th><th>Created</th><th>Status</th><th></th></tr></thead>
              <tbody>${devices.map((d) => html`
                <tr data-device-id="${String(d.id)}" ${raw(d.revoked ? 'data-revoked="true"' : '')}>
                  <td>${d.label}</td>
                  <td class="small muted">${tz.toRfc3339(d.created_at)}</td>
                  <td>${d.revoked ? html`<span class="tag refunded">revoked</span>`
                    : html`<span class="tag valid">active</span>`}</td>
                  <td>${d.revoked ? '' : html`
                    <form method="post"
                          action="/orgs/${org.id}/events/${event.id}/devices/${d.id}/revoke">
                      ${csrf(ctx)}
                      <button data-action="revoke-device" class="danger" type="submit">Revoke</button>
                    </form>`}</td>
                </tr>`)}</tbody>
            </table></div>` : html`<p class="muted">No scanner devices yet.</p>`}
        </div>
        <div class="panel" style="max-width:34rem">
          <h2 style="margin-top:0">Create a device</h2>
          <form method="post" action="/orgs/${org.id}/events/${event.id}/devices">
            ${csrf(ctx)}
            <label for="label">Label</label>
            <input id="label" name="label" type="text" required>
            <p><button data-action="create-device" type="submit">Create device</button></p>
          </form>
        </div>
      </div>`);
  }

  router.get('/orgs/:org/events/:event/devices', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'devices');
    if (!found) return;
    await devicesPage(ctx, found.org, found.role, found.event, null);
  }, { auth: true });

  router.post('/orgs/:org/events/:event/devices', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'devices');
    if (!found) return;
    const { org, role, event } = found;
    const label = typeof ctx.form.label === 'string' ? ctx.form.label : '';
    if (!isValidName(label)) {
      return devicesPage(ctx, org, role, event, null,
        'Enter a label of 1 to 100 characters without control characters.');
    }
    const row = await db.one(
      `insert into app_devices (event_id, label, key_hash) values ($1, $2, 'pending') returning id`,
      [event.id, label]);
    const secret = secrets.randomToken(24);
    const key = scanModel.makeDeviceKey(row.id, secret);
    await db.query('update app_devices set key_hash = $2 where id = $1',
      [row.id, secrets.hashDeviceKey(key)]);
    return devicesPage(ctx, org, role, event, { id: row.id, label, key });
  }, { auth: true });

  router.post('/orgs/:org/events/:event/devices/:device/revoke', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'devices');
    if (!found) return;
    const { org, event } = found;
    const deviceId = Number(ctx.params.device);
    if (!Number.isSafeInteger(deviceId)) {
      notFound(ctx, 'No such device.');
      return;
    }
    const updated = await db.one(
      'update app_devices set revoked = true where id = $1 and event_id = $2 returning id',
      [deviceId, event.id]);
    if (!updated) {
      notFound(ctx, 'No such device for this event.');
      return;
    }
    ctx.flash('The device key no longer works.', 'ok');
    ctx.redirect(`/orgs/${org.id}/events/${event.id}/devices`, 303);
  }, { auth: true });

  // ------------------------------------------------------------ reminders
  async function remindersPage(ctx, org, role, event, values, message, kind) {
    const token = secrets.randomToken(18);
    await db.query(
      'insert into app_reminder_keys (key_hash, event_id, user_id) values ($1, $2, $3)',
      [secrets.hashToken(token), event.id, ctx.user.id]);
    const recipients = await db.value(
      `select count(distinct ${require('../util').emailNormSql('holder_email')})::int
         from app_all_tickets where event_id = $1 and status = 'valid'`,
      [event.id]);
    ctx.page(message && kind === 'error' ? 400 : 200, 'Send a reminder', html`
      <div data-event-id="${String(event.id)}">
        ${eventHeader(org, event, role)}
        ${message ? html`<div class="flash ${kind || 'info'}">${message}</div>` : ''}
        <div class="panel" style="max-width:42rem">
          <h2 style="margin-top:0">Send a reminder</h2>
          <p class="small muted">It goes to each of the ${String(recipients || 0)} distinct addresses
             that currently hold a valid ticket for this event, once.</p>
          <form method="post" action="/orgs/${org.id}/events/${event.id}/reminders">
            ${csrf(ctx)}
            <input type="hidden" data-reminder-key name="reminder_key" value="${token}">
            <label for="subject">Subject (1–150 characters)</label>
            <input id="subject" name="subject" type="text" maxlength="150"
                   value="${(values && values.subject) || ''}" required>
            <label for="body">Message</label>
            <textarea id="body" name="body" required>${(values && values.body) || ''}</textarea>
            <p><button data-action="send-reminder" type="submit">Send reminder</button></p>
          </form>
        </div>
      </div>`);
  }

  router.get('/orgs/:org/events/:event/reminders', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'reminders');
    if (!found) return;
    await remindersPage(ctx, found.org, found.role, found.event, null);
  }, { auth: true });

  router.post('/orgs/:org/events/:event/reminders', async (ctx) => {
    const found = await requireOrgEvent(ctx, 'reminders');
    if (!found) return;
    const { org, role, event } = found;
    const subject = typeof ctx.form.subject === 'string' ? ctx.form.subject : '';
    const body = typeof ctx.form.body === 'string'
      ? ctx.form.body.replace(/\r\n/g, '\n') : '';
    const values = { subject, body };
    if (!isValidFreeText(subject, 1, 150)) {
      return remindersPage(ctx, org, role, event, values,
        'The subject must be 1 to 150 characters with no control characters.', 'error');
    }
    if (!body.trim()) {
      return remindersPage(ctx, org, role, event, values, 'Write a message to send.', 'error');
    }
    if (body.length > 20000) {
      return remindersPage(ctx, org, role, event, values, 'That message is too long.', 'error');
    }
    const keyHash = secrets.hashToken(String(ctx.form.reminder_key || ''));
    const claimed = await db.one(
      `update app_reminder_keys set used_at = now()
        where key_hash = $1 and event_id = $2 and used_at is null returning key_hash`,
      [keyHash, event.id]);
    if (!claimed) {
      return remindersPage(ctx, org, role, event, values,
        'That reminder form had already been used. Nothing was sent again.', 'info');
    }

    const holders = await db.rows(
      `select distinct on (${require('../util').emailNormSql('tk.holder_email')})
              tk.holder_email, tk.holder_name
         from app_all_tickets tk
         join seats s on s.id = tk.seat_id
         join sections sec on sec.id = s.section_id
        where tk.event_id = $1 and tk.status = 'valid'
        order by ${require('../util').emailNormSql('tk.holder_email')},
                 sec.code, s.row_label, s.seat_number, tk.ticket_id`,
      [event.id]);
    await db.transaction(async (tx) => {
      for (const h of holders) {
        await emails.sendReminder(tx, {
          toEmail: String(h.holder_email).trim(),
          toName: h.holder_name,
          subject,
          body,
          reminderKeyHash: keyHash,
        });
      }
    });
    mailer.scheduleFlush();
    return remindersPage(ctx, org, role, event, null,
      `Reminder sent to ${holders.length} address(es).`, 'ok');
  }, { auth: true });
};

// ---------------------------------------------------------------------------
// CSV helpers (R16)
// ---------------------------------------------------------------------------

function csvField(value, guard) {
  let s = value === null || value === undefined ? '' : String(value);
  if (guard && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

// ---------------------------------------------------------------------------
// Dashboard figures (R15)
// ---------------------------------------------------------------------------

async function computeDashboard(event) {
  const sections = await eventsModel.seatMap(event);
  const zone = event.venue.timezone;
  const tickets = await ticketsModel.listForEvent(event.id, zone);

  const bySection = new Map();
  for (const s of sections) {
    bySection.set(s.id, {
      code: s.code,
      name: s.name,
      capacity: s.capacity,
      sold: s.soldCount,
      held: s.heldCount,
      available: s.capacity - s.soldCount - s.heldCount,
      admitted: 0,
      gross: 0,
      refunded: 0,
      net: 0,
    });
  }
  const ensure = (id) => {
    if (!bySection.has(id)) {
      bySection.set(id, {
        code: '?', name: '?', capacity: 0, sold: 0, held: 0, available: 0,
        admitted: 0, gross: 0, refunded: 0, net: 0,
      });
    }
    return bySection.get(id);
  };

  const paidOrders = new Set(
    (await db.rows(`select id from app_orders where event_id = $1 and status = 'paid'`, [event.id]))
      .map((r) => Number(r.id)),
  );

  for (const t of tickets) {
    const s = ensure(t.sectionId);
    if (t.admission) s.admitted++;
    if (t.legacy) {
      // R15.2: the old platform's own amounts.
      s.gross += t.totalCents;
      s.refunded += t.refundedCents;
    } else if (paidOrders.has(t.orderId)) {
      s.gross += t.totalCents;
      s.refunded += t.refundedCents;
    }
  }

  // Orders whose payment arrived too late: the money was taken and sent back.
  // R15.1 counts both against the sections the order's seats belong to.
  const unavailable = await db.rows(
    `select id from app_orders where event_id = $1 and status = 'unavailable'`, [event.id]);
  for (const row of unavailable) {
    const order = await ordersModel.load(Number(row.id));
    if (!order || !order.lines.length) continue;
    const completedLate = await db.value(
      `select coalesce(sum(amount_cents), 0)::int from app_refunds
        where order_id = $1 and ticket_id is null and status = 'completed'`,
      [order.id]);
    const shares = money.allocate(completedLate || 0, order.lines.map((l) => l.totalCents));
    order.lines.forEach((line, i) => {
      const s = ensure(line.sectionId);
      s.gross += line.totalCents;
      s.refunded += shares[i];
    });
  }

  const sectionList = [];
  const total = {
    capacity: 0, sold: 0, held: 0, available: 0, admitted: 0, gross: 0, refunded: 0, net: 0,
  };
  for (const s of sections) {
    const f = bySection.get(s.id);
    f.net = f.gross - f.refunded;
    sectionList.push(f);
    total.capacity += f.capacity;
    total.sold += f.sold;
    total.held += f.held;
    total.available += f.available;
    total.admitted += f.admitted;
    total.gross += f.gross;
    total.refunded += f.refunded;
  }
  total.net = total.gross - total.refunded;
  return { total, sections: sectionList };
}

module.exports.computeDashboard = computeDashboard;
module.exports.csvField = csvField;
