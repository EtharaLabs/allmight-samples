'use strict';
// Shared fixtures for the end-to-end test scripts.
const { Client, csrfOf } = require('./helpers');
const { Pool } = require('../src/pg');
const config = require('../src/config');
const tz = require('../src/tz');

const pool = new Pool(config.databaseUrl, 4);
const ZONE = 'America/Chicago';
const HOUR = 3600 * 1000;
const pad = (n, w = 2) => String(n).padStart(w, '0');

function wall(msFromNow, zone) {
  const p = tz.wallPartsOf(zone || ZONE, Date.now() + msFromNow);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

async function waitFor(fn, ms) {
  const deadline = Date.now() + (ms || 12000);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function mailRow(dedupeKey) {
  const r = await pool.query('select * from app_emails where dedupe_key = $1', [dedupeKey]);
  return r.rows[0] || null;
}

async function post(c, path, fields) {
  const page = await c.get(fields.__get || path);
  const body = new URLSearchParams();
  body.append('csrf_token', csrfOf(page.text) || '');
  for (const [k, v] of Object.entries(fields)) {
    if (k === '__get') continue;
    if (Array.isArray(v)) v.forEach((x) => body.append(k, x));
    else body.append(k, v);
  }
  return c.post(path, body.toString());
}

async function makeAccount(label, name, uniq) {
  const email = `${label}.${uniq}@example.internal`;
  const c = new Client();
  let r = await c.get('/signup');
  r = await c.post('/signup', {
    csrf_token: csrfOf(r.text), email, full_name: name, password: 'a password here',
  });
  if (r.status !== 200) throw new Error('signup ' + r.status + r.text.slice(0, 300));
  const m = await waitFor(async () => {
    const row = (await pool.query(
      `select body from app_emails where to_email = $1 and subject ilike '%verify%'
       order by id desc limit 1`, [email])).rows[0];
    return row || null;
  }, 8000);
  if (!m) throw new Error('no verification mail for ' + email);
  const link = /https?:\/\/\S+\/verify\/\S+/.exec(m.body)[0].replace(config.publicBaseUrl, '');
  await c.get(link);
  r = await c.get('/signin');
  r = await c.post('/signin', { csrf_token: csrfOf(r.text), email, password: 'a password here' });
  if (r.status !== 303) throw new Error('signin ' + r.status);
  return { client: c, email, name };
}

/** Organization + venue with ORCH (12 seats, A1/A2 accessible) and BALC (2 seats). */
async function makeOrgAndVenue(organizer, orgName) {
  let r = await post(organizer.client, '/orgs/new', { __get: '/orgs/new', name: orgName });
  const orgId = Number(r.headers.location.split('/').pop());
  r = await post(organizer.client, `/orgs/${orgId}/venues/new`, {
    __get: `/orgs/${orgId}/venues/new`, name: 'Test Hall', address: '1 Test St', timezone: ZONE,
  });
  const venueId = Number(r.headers.location.split('/').pop());
  const venuePath = `/orgs/${orgId}/venues/${venueId}`;
  await post(organizer.client, `${venuePath}/sections`, {
    __get: venuePath, code: 'ORCH', name: 'Orchestra', rows: 'A-C', seats_per_row: '4',
    accessible: 'A1 A2',
  });
  await post(organizer.client, `${venuePath}/sections`, {
    __get: venuePath, code: 'BALC', name: 'Balcony', rows: 'A-A', seats_per_row: '2', accessible: '',
  });
  return { orgId, venueId, venuePath };
}

async function createEvent(organizer, orgId, venueId, name, startMs, extra) {
  const fields = Object.assign({
    __get: `/orgs/${orgId}/events/new?venue_id=${venueId}`,
    venue_id: String(venueId), name, description: 'A show.',
    starts_at: wall(startMs), on_sale_at: wall(-24 * HOUR), off_sale_at: '',
    presale_at: '', presale_code: '', facility_fee_cents: '200',
    price_ORCH: '4000', price_BALC: '3000',
  }, extra || {});
  const res = await post(organizer.client, `/orgs/${orgId}/events/new`, fields);
  if (res.status !== 303) throw new Error('create event: ' + res.status + res.text.slice(0, 500));
  const id = Number(res.headers.location.split('/').pop());
  await post(organizer.client, `/orgs/${orgId}/events/${id}/publish`,
    { __get: `/orgs/${orgId}/events/${id}` });
  return id;
}

/** Hold seats, pay with the good test card and wait for the order to be paid. */
async function buySeats(buyer, eventId, seats, orderOpts) {
  let r = await post(buyer.client, `/events/${eventId}/hold`, {
    __get: `/events/${eventId}`, seats, accessible: (orderOpts && orderOpts.accessible) ? '1' : '',
    presale_code: (orderOpts && orderOpts.presaleCode) || '',
  });
  if (r.status !== 303 || !/^\/orders\//.test(r.headers.location || '')) {
    throw new Error('hold failed: ' + r.status + ' ' + (r.headers.location || '')
      + (await buyer.client.follow(r)).text.slice(0, 300));
  }
  const orderPath = r.headers.location;
  const orderId = Number(orderPath.split('/').pop());
  r = await post(buyer.client, `/orders/${orderId}/pay`, { __get: orderPath });
  if (r.status !== 303) throw new Error('pay failed ' + r.status);
  const pay = new Client();
  await pay.post(r.headers.location, { card_number: '4242424242424242', exp: '12/34', cvc: '123' });
  const paid = await waitFor(async () => {
    const row = (await pool.query('select status from app_orders where id = $1', [orderId])).rows[0];
    return row && row.status === 'paid';
  }, 15000);
  if (!paid) throw new Error('order ' + orderId + ' never became paid');
  return { orderId, orderPath };
}

module.exports = {
  pool, ZONE, HOUR, wall, waitFor, mailRow, post, makeAccount, makeOrgAndVenue,
  createEvent, buySeats,
};
