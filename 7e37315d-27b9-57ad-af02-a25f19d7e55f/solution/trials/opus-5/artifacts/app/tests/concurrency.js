'use strict';
const { Client, csrfOf, attr, check, summary } = require('./helpers');
const S = require('./setup');
const { pool, HOUR, post, makeAccount, makeOrgAndVenue, createEvent } = S;
const uniq = 'cc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

/** POST the same form body from several clients at the same moment. */
async function race(clients, path, fieldsFor) {
  const prepared = [];
  for (const c of clients) {
    const page = await c.get(`/events/${fieldsFor.eventId}`);
    const body = new URLSearchParams();
    body.append('csrf_token', csrfOf(page.text) || '');
    for (const s of fieldsFor.seats) body.append('seats', s);
    prepared.push({ c, body: body.toString() });
  }
  return Promise.all(prepared.map((p) => p.c.post(path, p.body)));
}

(async () => {
  const org = await makeAccount('org', 'Olive Organizer', uniq);
  const { orgId, venueId } = await makeOrgAndVenue(org, 'Race Promoters ' + uniq);
  const eventId = await createEvent(org, orgId, venueId, 'Race Show', 400 * HOUR);

  // ---------------------------------------------- R6.1 same seat, same moment
  const rivals = [];
  for (let i = 0; i < 6; i++) rivals.push(await makeAccount(`r${i}`, `Racer ${i}`, uniq));
  let results = await race(rivals.map((r) => r.client), `/events/${eventId}/hold`,
    { eventId, seats: ['ORCH-A-3'] });
  const wins = results.filter((r) => r.status === 303 && /^\/orders\//.test(r.headers.location || ''));
  check('R6.1 at most one of six simultaneous holds gets the seat', wins.length === 1,
    `${wins.length} winners`);
  const holders = (await pool.query(
    `select count(*)::int as n from app_order_seats os join app_orders o on o.id = os.order_id
       join seats s on s.id = os.seat_id join sections sec on sec.id = s.section_id
      where o.event_id = $1 and o.status = 'pending' and o.hold_expires_at > now()
        and sec.code = 'ORCH' and s.row_label = 'A' and s.seat_number = 3`, [eventId])).rows[0].n;
  check('R6.1 exactly one live hold exists for the seat', holders === 1, String(holders));

  // ------------------------------------------- R6.3 limit under concurrency
  const greedy = await makeAccount('greedy', 'Greta Greedy', uniq);
  const sets = [
    ['ORCH-B-1', 'ORCH-B-2', 'ORCH-B-3', 'ORCH-B-4'],
    ['ORCH-C-1', 'ORCH-C-2', 'ORCH-C-3', 'ORCH-C-4'],
  ];
  const pages = [];
  for (const seats of sets) {
    const page = await greedy.client.get(`/events/${eventId}`);
    const body = new URLSearchParams();
    body.append('csrf_token', csrfOf(page.text) || '');
    for (const s of seats) body.append('seats', s);
    pages.push(body.toString());
  }
  const both = await Promise.all(pages.map((b) => greedy.client.post(`/events/${eventId}/hold`, b)));
  const okCount = both.filter((r) => r.status === 303 && /^\/orders\//.test(r.headers.location || '')).length;
  const greedySeats = (await pool.query(
    `select count(*)::int as n from app_order_seats os join app_orders o on o.id = os.order_id
       join users u on u.id = o.buyer_user_id
      where o.event_id = $1 and o.status = 'pending' and o.hold_expires_at > now()
        and lower(btrim(u.email)) = $2`, [eventId, greedy.email])).rows[0].n;
  check('R6.3 two simultaneous holds cannot together exceed six', greedySeats <= 6,
    `${greedySeats} seats held, ${okCount} requests accepted`);

  // ---------------------------------------- R7.3 redemptions under concurrency
  const codesPath = `/orgs/${orgId}/events/${eventId}/codes`;
  await post(org.client, codesPath, { __get: codesPath, code: 'RACE1', kind: 'fixed',
    value: '100', min_subtotal_cents: '0', max_redemptions: '1' });
  const orderPaths = [];
  const codeRacers = [];
  for (let i = 0; i < 4; i++) {
    const a = await makeAccount(`cr${i}`, `Code Racer ${i}`, uniq);
    codeRacers.push(a);
    const seat = `ORCH-A-${(i % 2) + 1}`;
    const r = await post(a.client, `/events/${eventId}/hold`,
      { __get: `/events/${eventId}`, seats: [i < 2 ? `BALC-A-${i + 1}` : `ORCH-A-4`], accessible: '1' });
    if (r.status === 303) orderPaths.push({ a, path: r.headers.location });
  }
  const bodies = [];
  for (const o of orderPaths) {
    const page = await o.a.client.get(o.path);
    const body = new URLSearchParams();
    body.append('csrf_token', csrfOf(page.text) || '');
    body.append('code', 'RACE1');
    bodies.push({ a: o.a, url: `${o.path}/codes`, body: body.toString() });
  }
  await Promise.all(bodies.map((b) => b.a.client.post(b.url, b.body)));
  const carrying = (await pool.query(
    `select count(*)::int as n from app_order_codes oc
       join app_promo_codes pc on pc.id = oc.promo_code_id
       join app_orders o on o.id = oc.order_id
      where pc.event_id = $1 and pc.code = 'RACE1'
        and (o.status = 'paid' or (o.status = 'pending' and o.hold_expires_at > now()))`,
    [eventId])).rows[0].n;
  check('R7.3 a code with one redemption is carried by at most one order', carrying <= 1,
    String(carrying));

  summary('concurrency');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
