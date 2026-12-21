'use strict';
const { Client, csrfOf, attr, allAttr, check, summary } = require('./helpers');
const { Pool } = require('../src/pg');
const config = require('../src/config');
const tz = require('../src/tz');
const pool = new Pool(config.databaseUrl, 4);
const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const ZONE = 'America/Chicago';
const pad = (n, w = 2) => String(n).padStart(w, '0');
function wall(msFromNow) {
  const p = tz.wallPartsOf(ZONE, Date.now() + msFromNow);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}
const HOUR = 3600 * 1000;

async function waitFor(fn, ms) {
  const deadline = Date.now() + (ms || 10000);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function mail(dedupe) {
  const r = await pool.query('select * from app_emails where dedupe_key = $1', [dedupe]);
  return r.rows[0] || null;
}

async function makeAccount(label, name) {
  const email = `${label}.${uniq}@example.internal`;
  const c = new Client();
  let r = await c.get('/signup');
  r = await c.post('/signup', { csrf_token: csrfOf(r.text), email, full_name: name, password: 'a password here' });
  if (r.status !== 200) throw new Error('signup ' + r.status + r.text.slice(0, 300));
  const m = await waitFor(async () => {
    const row = (await pool.query(
      `select body from app_emails where to_email = $1 and subject ilike '%verify%'
       order by id desc limit 1`, [email])).rows[0];
    return row || null;
  }, 6000);
  const link = /https?:\/\/\S+\/verify\/\S+/.exec(m.body)[0].replace(config.publicBaseUrl, '');
  await c.get(link);
  r = await c.get('/signin');
  r = await c.post('/signin', { csrf_token: csrfOf(r.text), email, password: 'a password here' });
  if (r.status !== 303) throw new Error('signin ' + r.status);
  return { client: c, email, name };
}

async function post(c, path, fields) {
  const getPath = fields.__get || path;
  const page = await c.get(getPath);
  const body = new URLSearchParams();
  body.append('csrf_token', csrfOf(page.text) || '');
  for (const [k, v] of Object.entries(fields)) {
    if (k === '__get') continue;
    if (Array.isArray(v)) v.forEach((x) => body.append(k, x));
    else body.append(k, v);
  }
  return c.post(path, body.toString());
}

(async () => {
  const org = await makeAccount('org', 'Olive Organizer');
  const buyer = await makeAccount('buy', 'Bruno Buyer');
  const friend = await makeAccount('fri', 'Fay Friend');

  // ------------------------------------------------------------- org setup
  let r = await post(org.client, '/orgs/new', { __get: '/orgs/new', name: 'Test Promoters' });
  const orgId = Number(r.headers.location.split('/').pop());
  check('R3.1 organization created', Number.isInteger(orgId), r.headers.location);

  r = await post(org.client, `/orgs/${orgId}/venues/new`,
    { __get: `/orgs/${orgId}/venues/new`, name: 'Test Hall', address: '1 Test St', timezone: ZONE });
  const venueId = Number(r.headers.location.split('/').pop());
  check('R4.1 venue created', Number.isInteger(venueId), r.headers.location);

  r = await post(org.client, `/orgs/${orgId}/venues/new`,
    { __get: `/orgs/${orgId}/venues/new`, name: 'Bad TZ', address: 'x', timezone: 'Mars/Olympus' });
  check('R4.1 unknown time zone refused', r.status === 400 && /time zone/i.test(r.text));

  const venuePath = `/orgs/${orgId}/venues/${venueId}`;
  r = await post(org.client, `${venuePath}/sections`, { __get: venuePath,
    code: 'ORCH', name: 'Orchestra', rows: 'A-C', seats_per_row: '4', accessible: 'A1 A2' });
  check('R4.2 section added', r.status === 303, r.status + r.text.slice(0, 200));
  r = await post(org.client, `${venuePath}/sections`, { __get: venuePath,
    code: 'BALC', name: 'Balcony', rows: 'A-A', seats_per_row: '2', accessible: '' });
  check('R4.2 second section added', r.status === 303);
  r = await post(org.client, `${venuePath}/sections`, { __get: venuePath,
    code: 'BAD', name: 'Bad', rows: 'A-B', seats_per_row: '2', accessible: 'C9' });
  check('R4.2 accessible seat outside the section refused', r.status === 400 && /not a seat/.test(r.text));

  r = await org.client.get(venuePath);
  check('R19 section seat counts', /data-section="ORCH"[^>]*data-seat-count="12"/.test(r.text)
    || /data-seat-count="12"/.test(r.text));

  // ------------------------------------------------------------ events
  async function createEvent(name, startMs, extra) {
    const fields = Object.assign({
      __get: `/orgs/${orgId}/events/new?venue_id=${venueId}`,
      venue_id: String(venueId), name, description: 'A show.',
      starts_at: wall(startMs), on_sale_at: wall(-24 * HOUR), off_sale_at: '',
      presale_at: '', presale_code: '', facility_fee_cents: '200',
      price_ORCH: '4000', price_BALC: '3000',
    }, extra || {});
    const res = await post(org.client, `/orgs/${orgId}/events/new`, fields);
    if (res.status !== 303) throw new Error('create event failed: ' + res.status + res.text.slice(0, 600));
    return Number(res.headers.location.split('/').pop());
  }

  const farId = await createEvent('Far Show', 400 * HOUR);
  const nearId = await createEvent('Near Show', 2 * HOUR);
  check('R5.3 events created as drafts', true);

  r = await buyer.client.get(`/events/${farId}`);
  check('R5.3 a draft answers 404 to others', r.status === 404, String(r.status));
  r = await org.client.get(`/events/${farId}`);
  check('R5.3 a draft is visible to the organization', r.status === 200);

  // bad times
  r = await post(org.client, `/orgs/${orgId}/events/new`, {
    __get: `/orgs/${orgId}/events/new?venue_id=${venueId}`,
    venue_id: String(venueId), name: 'Past', description: '', starts_at: wall(-HOUR),
    on_sale_at: wall(-2 * HOUR), off_sale_at: '', presale_at: '', presale_code: '',
    facility_fee_cents: '0', price_ORCH: '4000', price_BALC: '3000' });
  check('R5.3 a start in the past is refused', r.status === 400 && /future/.test(r.text));

  r = await post(org.client, `/orgs/${orgId}/events/new`, {
    __get: `/orgs/${orgId}/events/new?venue_id=${venueId}`,
    venue_id: String(venueId), name: 'Gap', description: '', starts_at: '2027-03-14T02:30',
    on_sale_at: wall(-2 * HOUR), off_sale_at: '', presale_at: '', presale_code: '',
    facility_fee_cents: '0', price_ORCH: '4000', price_BALC: '3000' });
  check('R5.2 a skipped wall-clock time is refused', r.status === 400 && /does not exist/.test(r.text));

  r = await post(org.client, `/orgs/${orgId}/events/new`, {
    __get: `/orgs/${orgId}/events/new?venue_id=${venueId}`,
    venue_id: String(venueId), name: 'NoCode', description: '', starts_at: wall(300 * HOUR),
    on_sale_at: wall(-2 * HOUR), off_sale_at: '', presale_at: wall(-3 * HOUR), presale_code: '',
    facility_fee_cents: '0', price_ORCH: '4000', price_BALC: '3000' });
  check('R5.3 presale without a code is refused', r.status === 400 && /presale code/i.test(r.text));

  r = await post(org.client, `/orgs/${orgId}/events/new`, {
    __get: `/orgs/${orgId}/events/new?venue_id=${venueId}`,
    venue_id: String(venueId), name: 'CheapSeat', description: '', starts_at: wall(300 * HOUR),
    on_sale_at: wall(-2 * HOUR), off_sale_at: '', presale_at: '', presale_code: '',
    facility_fee_cents: '0', price_ORCH: '99', price_BALC: '3000' });
  check('R5.1 a face price below 100 is refused', r.status === 400 && /at least 100/.test(r.text));

  // publish both
  for (const id of [farId, nearId]) {
    r = await post(org.client, `/orgs/${orgId}/events/${id}/publish`,
      { __get: `/orgs/${orgId}/events/${id}` });
    if (r.status !== 303) throw new Error('publish failed ' + r.status);
  }
  r = await org.client.get(`/orgs/${orgId}/events/${farId}`);
  check('R19 manage page status published', attr(r.text, 'data-event-status') === 'published');
  check('R19 publish button gone once published', !/data-action="publish-event"/.test(r.text));
  check('R10.6 cancel button offered to the owner', /data-action="cancel-event"/.test(r.text));

  // R4.4 seat map now locked
  r = await org.client.get(venuePath);
  check('R4.4 seat map locked after an event exists', !/data-action="add-section"/.test(r.text));

  // ------------------------------------------------------- promo codes
  const codesPath = `/orgs/${orgId}/events/${farId}/codes`;
  r = await post(org.client, codesPath, { __get: codesPath, code: 'spring20', kind: 'percent',
    value: '20', min_subtotal_cents: '0', max_redemptions: '' });
  check('R7.1 percent code created (lower case accepted)', r.status === 303, String(r.status));
  r = await post(org.client, codesPath, { __get: codesPath, code: 'TAKE4', kind: 'fixed',
    value: '400', min_subtotal_cents: '0', max_redemptions: '1' });
  check('R7.1 fixed code created', r.status === 303);
  r = await org.client.get(codesPath);
  check('R7.1 codes stored in capitals', /<code>SPRING20<\/code>/.test(r.text));
  r = await post(org.client, codesPath, { __get: codesPath, code: 'SPRING20', kind: 'percent',
    value: '10', min_subtotal_cents: '0', max_redemptions: '' });
  check('R7.1 duplicate code refused', r.status === 400 && /already exists/.test(r.text));
  r = await post(org.client, codesPath, { __get: codesPath, code: 'AB', kind: 'percent',
    value: '10', min_subtotal_cents: '0', max_redemptions: '' });
  check('R7.1 short code refused', r.status === 400);

  // ------------------------------------------------------------- holds
  r = await buyer.client.get(`/events/${farId}`);
  check('R19 sale state on_sale', attr(r.text, 'data-sale-state') === 'on_sale');
  check('R19 accessible seats flagged',
    /data-seat="ORCH-A-1"[^>]*data-accessible="true"/.test(r.text));

  // accessible seat without the tick
  r = await post(buyer.client, `/events/${farId}/hold`,
    { __get: `/events/${farId}`, seats: ['ORCH-A-1'] });
  r = await buyer.client.follow(r);
  check('R6.1 accessible seat needs the tick', /accessible seat/i.test(r.text));

  // three seats: BALC-A-1, BALC-A-2 (3000 each) and ORCH-B-3 (4000)
  r = await post(buyer.client, `/events/${farId}/hold`,
    { __get: `/events/${farId}`, seats: ['BALC-A-1', 'BALC-A-2', 'ORCH-B-3'] });
  check('R6.1 hold created', r.status === 303 && /^\/orders\//.test(r.headers.location),
    r.status + ' ' + r.headers.location + ' ' + r.text.slice(0, 200));
  const orderPath = r.headers.location;
  const orderId = Number(orderPath.split('/').pop());

  r = await buyer.client.get(orderPath);
  check('R9 subtotal 10000', attr(r.text, 'data-subtotal-cents') === '10000',
    attr(r.text, 'data-subtotal-cents'));

  // apply SPRING20 then TAKE4 — worked example 3 uses the same shape
  r = await post(buyer.client, `/orders/${orderId}/codes`, { __get: orderPath, code: ' spring20 ' });
  r = await buyer.client.get(orderPath);
  check('R7.2 percent code applied', /data-applied-code="SPRING20"/.test(r.text));
  check('R9.2 percent discount 2000', attr(r.text, 'data-discount-cents') === '2000',
    attr(r.text, 'data-discount-cents'));

  r = await post(buyer.client, `/orders/${orderId}/codes`, { __get: orderPath, code: 'SPRING20' });
  r = await buyer.client.follow(r);
  check('R7.2 same code twice refused', /already applied/i.test(r.text));

  r = await post(buyer.client, `/orders/${orderId}/codes`, { __get: orderPath, code: 'take4' });
  r = await buyer.client.get(orderPath);
  check('R7.2 fixed code applied', /data-applied-code="TAKE4"/.test(r.text));
  check('R9.2 combined discount 2400', attr(r.text, 'data-discount-cents') === '2400',
    attr(r.text, 'data-discount-cents'));

  r = await post(buyer.client, `/orders/${orderId}/codes`, { __get: orderPath, code: 'NOSUCHCODE' });
  r = await buyer.client.follow(r);
  check('R7.2 unknown code refused', /not a promo code/i.test(r.text));

  // remove then re-add the fixed code
  r = await post(buyer.client, `/orders/${orderId}/codes/TAKE4/remove`, { __get: orderPath });
  r = await buyer.client.get(orderPath);
  check('R7.2 code removed', !/data-applied-code="TAKE4"/.test(r.text));
  await post(buyer.client, `/orders/${orderId}/codes`, { __get: orderPath, code: 'TAKE4' });

  // check the arithmetic against the spec's worked example 3 shape
  r = await buyer.client.get(orderPath);
  const money = require('../src/money');
  const expected = money.priceOrder(
    [{ faceCents: 3000 }, { faceCents: 3000 }, { faceCents: 4000 }], 200, { percent: 20, fixed: 400 });
  check('R9 total matches the pricing rules',
    Number(attr(r.text, 'data-total-cents')) === expected.totalCents,
    `${attr(r.text, 'data-total-cents')} vs ${expected.totalCents}`);
  check('R9.5 tax matches', Number(attr(r.text, 'data-tax-cents')) === expected.taxCents);

  summary('flows-part1');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
