'use strict';
const db = require('./db');
const mailer = require('./mailer');
const ordersModel = require('./model/orders');
const checkout = require('./model/checkout');
const waitlist = require('./model/waitlist');
const refunds = require('./model/refunds');

let timer = null;
let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    // 1. Holds that ran out: the order expires and its seats come free.
    let expired = [];
    try {
      expired = await ordersModel.expireOverdueHolds(200);
    } catch (err) { /* retried next tick */ }

    // 2. Offers that ran out leave their entry off the list.
    let offerEvents = [];
    try {
      offerEvents = await waitlist.expireOffers();
    } catch (err) { /* retried next tick */ }

    // 3. Offer any seats reserved for a waiting list.
    try {
      const rows = await db.rows(
        `select distinct event_id from app_waitlist_entries where status = 'waiting' limit 200`,
      );
      const eventIds = new Set(rows.map((r) => r.event_id));
      for (const id of expired.map((o) => o.event_id)) eventIds.add(id);
      for (const id of offerEvents) eventIds.add(id);
      for (const id of eventIds) {
        try {
          await waitlist.makeOffers(id);
        } catch (err) { /* retried next tick */ }
      }
    } catch (err) { /* retried next tick */ }

    // 4. Tell the provider to stop accepting payment for dead holds.
    try {
      await checkout.expireAbandonedSessions();
    } catch (err) { /* retried next tick */ }

    // 5. Refunds owed to the provider, with retries.
    try {
      await refunds.processPending();
    } catch (err) { /* retried next tick */ }

    // 6. Refunds the provider has taken but never told us about.
    try {
      await refunds.reconcileSent();
    } catch (err) { /* retried next tick */ }

    // 7. Outgoing mail.
    try {
      await mailer.flush();
    } catch (err) { /* retried next tick */ }
  } finally {
    running = false;
  }
}

function start() {
  if (timer) return;
  timer = setInterval(() => {
    tick().catch(() => {});
  }, 1000);
  if (timer.unref) timer.unref();
  tick().catch(() => {});
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, tick };
