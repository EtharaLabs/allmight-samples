'use strict';
const db = require('../db');
const config = require('../config');
const secrets = require('../secrets');
const tz = require('../tz');
const eventsModel = require('./events');
const emails = require('./emails');
const mailer = require('../mailer');

/**
 * Hand out offers for seats that are reserved for a section's waiting list
 * (R14.2). Runs under the event lock so two callers cannot offer the same seat.
 */
async function makeOffers(eventId) {
  let made = 0;
  await db.transaction(async (tx) => {
    await tx.lock(db.LOCK.EVENT, eventId);
    const event = await eventsModel.load(eventId, tx);
    if (!event || event.status !== 'published') return;
    const sections = await eventsModel.seatMap(event, tx);
    for (const section of sections) {
      if (!section.waitingCount) continue;
      const reserved = section.seats.filter((s) => s.status === 'waitlist');
      if (!reserved.length) continue;
      const entries = await tx.rows(
        `select we.id, we.user_id, we.quantity, u.email, u.full_name
           from app_waitlist_entries we join users u on u.id = we.user_id
          where we.event_id = $1 and we.section_id = $2 and we.status = 'waiting'
          order by we.created_at, we.id`,
        [eventId, section.id],
      );
      let pool = reserved.slice();
      for (const entry of entries) {
        if (!pool.length) break;
        if (entry.quantity > pool.length) continue; // keeps its place
        const seats = pool.slice(0, entry.quantity);
        pool = pool.slice(entry.quantity);
        const token = secrets.randomToken(24);
        const offer = await tx.one(
          `insert into app_waitlist_offers (entry_id, token_hash, status, expires_at)
           values ($1, $2, 'open', now() + ($3 || ' seconds')::interval)
           returning id, expires_at`,
          [entry.id, secrets.hashToken(token), String(config.waitlistOfferTtlSeconds)],
        );
        for (const seat of seats) {
          await tx.query(
            'insert into app_waitlist_offer_seats (offer_id, seat_id) values ($1, $2)',
            [offer.id, seat.id],
          );
        }
        await tx.query(
          `update app_waitlist_entries set status = 'offered', updated_at = now() where id = $1`,
          [entry.id],
        );
        await emails.sendWaitlistOffer(tx, {
          toEmail: String(entry.email).trim(),
          toName: entry.full_name,
          token,
          offerId: offer.id,
          eventName: event.name,
          seatLabels: seats.map((s) => s.label),
          expiresText: `${tz.formatLocal(event.venue.timezone, offer.expires_at)} (${tz.toRfc3339(offer.expires_at)})`,
        });
        made++;
      }
    }
  });
  if (made) mailer.scheduleFlush();
  return made;
}

/** Close offers that ran out of time; their entries leave the list (R14.3). */
async function expireOffers() {
  const expired = await db.rows(
    `update app_waitlist_offers set status = 'expired', resolved_at = now()
      where id in (select id from app_waitlist_offers where status = 'open' and expires_at <= now() limit 200)
      returning id, entry_id`,
  );
  if (!expired.length) return [];
  const entryIds = expired.map((e) => e.entry_id);
  const rows = await db.rows(
    `update app_waitlist_entries set status = 'expired', updated_at = now()
      where id = any($1::bigint[]) and status = 'offered'
      returning event_id`,
    [entryIds],
  );
  return Array.from(new Set(rows.map((r) => r.event_id)));
}

async function loadOffer(token, conn) {
  if (!token) return null;
  const runner = conn || db;
  const offer = await runner.one(
    `select wo.*, we.event_id, we.section_id, we.user_id, we.quantity
       from app_waitlist_offers wo
       join app_waitlist_entries we on we.id = wo.entry_id
      where wo.token_hash = $1`,
    [secrets.hashToken(token)],
  );
  if (!offer) return null;
  const seats = await runner.rows(
    `select s.id, s.row_label, s.seat_number, sec.code as section_code
       from app_waitlist_offer_seats wos
       join seats s on s.id = wos.seat_id
       join sections sec on sec.id = s.section_id
      where wos.offer_id = $1
      order by sec.code, s.row_label, s.seat_number`,
    [offer.id],
  );
  offer.seats = seats.map((s) => ({
    id: s.id,
    label: `${s.section_code}-${s.row_label}-${s.seat_number}`,
  }));
  offer.effectiveStatus = offer.status === 'open' && offer.expires_at <= new Date()
    ? 'expired' : offer.status;
  return offer;
}

/** R14.1 */
async function join(tx, { event, sectionId, user, quantity }) {
  await tx.lock(db.LOCK.EVENT, event.id);
  const fresh = await eventsModel.load(event.id, tx);
  if (!fresh || fresh.status !== 'published') {
    return { ok: false, message: 'This event is not on sale.' };
  }
  if (eventsModel.saleState(fresh, new Date()) !== 'on_sale') {
    return { ok: false, message: 'The waiting list is open only while the event is on sale.' };
  }
  if (!(quantity >= 1 && quantity <= 4)) {
    return { ok: false, message: 'Ask for between 1 and 4 seats.' };
  }
  const sections = await eventsModel.seatMap(fresh, tx, user.id);
  const section = sections.find((s) => s.id === sectionId);
  if (!section) return { ok: false, message: 'That section is not part of this event.' };
  if (section.availableCount > 0) {
    return { ok: false, message: 'That section still has seats on sale, so there is no waiting list.' };
  }
  const existing = await tx.one(
    `select id from app_waitlist_entries
      where event_id = $1 and section_id = $2 and user_id = $3
        and status in ('waiting','offered') limit 1`,
    [fresh.id, sectionId, user.id],
  );
  if (existing) return { ok: false, message: 'You are already on the waiting list for this section.' };

  const already = await eventsModel.buyerTicketCount(tx, fresh.id, user.id, user.email_norm);
  if (already + quantity > 6) {
    const left = Math.max(0, 6 - already);
    return {
      ok: false,
      message: left === 0
        ? 'You already have 6 tickets for this event, which is the limit.'
        : `You may ask for at most ${left} more seat${left === 1 ? '' : 's'} for this event.`,
    };
  }
  await tx.query(
    `insert into app_waitlist_entries (event_id, section_id, user_id, quantity, status)
     values ($1, $2, $3, $4, 'waiting')`,
    [fresh.id, sectionId, user.id, quantity],
  );
  return { ok: true };
}

/** R10.6: cancelling an event closes every waiting entry and open offer. */
async function closeForEvent(tx, eventId) {
  await tx.query(
    `update app_waitlist_offers set status = 'expired', resolved_at = now()
      where status = 'open'
        and entry_id in (select id from app_waitlist_entries where event_id = $1)`,
    [eventId],
  );
  await tx.query(
    `update app_waitlist_entries set status = 'closed', updated_at = now()
      where event_id = $1 and status in ('waiting','offered')`,
    [eventId],
  );
}

module.exports = { makeOffers, expireOffers, loadOffer, join, closeForEvent };
