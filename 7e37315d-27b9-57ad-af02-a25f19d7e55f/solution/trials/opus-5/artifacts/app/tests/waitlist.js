'use strict';
const { Client, csrfOf, attr, allAttr, check, summary } = require('./helpers');
const S = require('./setup');
const config = require('../src/config');
const { pool, HOUR, waitFor, post, makeAccount, makeOrgAndVenue, createEvent, buySeats } = S;
const uniq = 'wl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

function sectionBlock(html, code) {
  const i = html.indexOf(`data-section="${code}"`);
  if (i < 0) return '';
  return html.slice(Math.max(0, i - 200), i + 4000);
}

(async () => {
  check('short offer TTL in use', config.waitlistOfferTtlSeconds <= 30,
    String(config.waitlistOfferTtlSeconds));
  const org = await makeAccount('org', 'Olive Organizer', uniq);
  const a = await makeAccount('aaa', 'Ann Ask', uniq);
  const b = await makeAccount('bbb', 'Ben Bide', uniq);
  const c = await makeAccount('ccc', 'Cal Cue', uniq);
  const { orgId, venueId } = await makeOrgAndVenue(org, 'Waitlist Promoters ' + uniq);
  const eventId = await createEvent(org, orgId, venueId, 'Waitlist Show', 400 * HOUR);

  // A holds both balcony seats.
  let r = await post(a.client, `/events/${eventId}/hold`,
    { __get: `/events/${eventId}`, seats: ['BALC-A-1', 'BALC-A-2'] });
  check('hold of the whole balcony', r.status === 303, String(r.status));
  const aOrderPath = r.headers.location;
  const aOrderId = Number(aOrderPath.split('/').pop());

  r = await b.client.get(`/events/${eventId}`);
  const balc = sectionBlock(r.text, 'BALC');
  check('R19 a full section reports data-available="0"', /data-available="0"/.test(balc));
  check('R14.1 the join form is offered for a full section',
    /data-action="join-waitlist"/.test(balc));
  const orch = sectionBlock(r.text, 'ORCH');
  check('R14.1 no join form where seats remain', !/data-action="join-waitlist"/.test(orch));

  // Joining a section that still has seats is refused.
  r = await post(b.client, `/events/${eventId}/sections/ORCH/waitlist`,
    { __get: `/events/${eventId}`, quantity: '2' });
  r = await b.client.follow(r);
  check('R14.1 joining a section with seats is refused', /still has seats/i.test(r.text));

  // B joins for 2, C joins for 1.
  r = await post(b.client, `/events/${eventId}/sections/BALC/waitlist`,
    { __get: `/events/${eventId}`, quantity: '2' });
  check('R14.1 B joined', r.status === 303);
  r = await post(b.client, `/events/${eventId}/sections/BALC/waitlist`,
    { __get: `/events/${eventId}`, quantity: '1' });
  r = await b.client.follow(r);
  check('R14.1 joining twice is refused', /already on the waiting list/i.test(r.text));
  r = await post(c.client, `/events/${eventId}/sections/BALC/waitlist`,
    { __get: `/events/${eventId}`, quantity: '1' });
  check('R14.1 C joined', r.status === 303);

  r = await b.client.get(`/events/${eventId}`);
  check('R19 data-my-waitlist shows the quantity',
    /data-my-waitlist="2"/.test(sectionBlock(r.text, 'BALC')), sectionBlock(r.text, 'BALC').slice(0, 300));

  r = await post(a.client, `/events/${eventId}/sections/BALC/waitlist`,
    { __get: `/events/${eventId}`, quantity: '9' });
  r = await a.client.follow(r);
  check('R14.1 quantities above 4 are refused', /between 1 and 4/i.test(r.text));

  // A releases: B is first in line and fits.
  r = await post(a.client, `/orders/${aOrderId}/release`, { __get: aOrderPath });
  check('release accepted', r.status === 303);

  const offerMail = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_emails where to_email = $1 and subject ilike '%seats available%'
       order by id desc limit 1`, [b.email])).rows[0];
    return row || null;
  }, 15000);
  check('R14.3 the first entry is offered the seats by email', !!offerMail);
  check('R17.4 the offer email carries the link',
    !!offerMail && offerMail.body.includes('/waitlist/offers/'));
  const offerPath = /https?:\/\/\S+(\/waitlist\/offers\/\S+)/.exec(offerMail.body)[1];

  r = await b.client.get(offerPath);
  check('R19 offer page markers', attr(r.text, 'data-offer-status') === 'open'
    && attr(r.text, 'data-offer-seats') === 'BALC-A-1 BALC-A-2',
    attr(r.text, 'data-offer-seats'));
  const outsider = await c.client.get(offerPath);
  check('R14.3 another account gets 403 on the offer', outsider.status === 403,
    String(outsider.status));

  r = await a.client.get(`/events/${eventId}`);
  check('R14.2 seats under an offer are not available',
    /data-seat="BALC-A-1"\s+data-seat-status="held"/.test(r.text));
  r = await post(a.client, `/events/${eventId}/hold`,
    { __get: `/events/${eventId}`, seats: ['BALC-A-1'] });
  r = await a.client.follow(r);
  check('R14.2 holding a seat under an offer is refused', /on hold for someone else/i.test(r.text));

  // Let the offer run out: B leaves the list and C (asking for 1) is served.
  await new Promise((res) => setTimeout(res, (config.waitlistOfferTtlSeconds + 3) * 1000));
  const cMail = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_emails where to_email = $1 and subject ilike '%seats available%'
       order by id desc limit 1`, [c.email])).rows[0];
    return row || null;
  }, 15000);
  check('R14.3 an expired offer passes the seats to the next entry', !!cMail);
  const cOfferPath = /https?:\/\/\S+(\/waitlist\/offers\/\S+)/.exec(cMail.body)[1];
  r = await c.client.get(cOfferPath);
  check('R14.2 the next entry is offered the first seat in seat order',
    attr(r.text, 'data-offer-seats') === 'BALC-A-1', attr(r.text, 'data-offer-seats'));

  r = await b.client.get(offerPath);
  check('R19 an expired offer says so', attr(r.text, 'data-offer-status') === 'expired',
    attr(r.text, 'data-offer-status'));
  check('R19 no accept button on a closed offer', !/data-action="accept-offer"/.test(r.text));

  r = await a.client.get(`/events/${eventId}`);
  check('R14.2 a seat nobody is waiting for returns to public sale',
    /data-seat="BALC-A-2"\s+data-seat-status="available"/.test(r.text));

  // C accepts.
  r = await post(c.client, `${cOfferPath}/accept`, { __get: cOfferPath });
  check('R14.3 accepting creates an order', r.status === 303
    && /^\/orders\/\d+$/.test(r.headers.location || ''), r.status + ' ' + r.headers.location);
  const cOrderPath = r.headers.location;
  r = await c.client.get(cOrderPath);
  check('R14.3 the order holds exactly the offered seats',
    /data-seat="BALC-A-1"/.test(r.text) && !/data-seat="BALC-A-2"/.test(r.text));
  check('R14.3 the new hold is pending', attr(r.text, 'data-order-status') === 'pending');
  r = await c.client.get(cOfferPath);
  check('R19 an accepted offer says so', attr(r.text, 'data-offer-status') === 'accepted');

  // ---------------------------------------------------- reserved seats
  // A fresh event: one balcony seat sold, the other held, and an entry that
  // asks for more seats than will come free.
  const event2 = await createEvent(org, orgId, venueId, 'Reserve Show', 420 * HOUR);
  await buySeats(a, event2, ['BALC-A-2']);
  r = await a.client.get(`/events/${event2}`);
  check('one balcony seat left', /data-available="1"/.test(sectionBlock(r.text, 'BALC')));
  r = await post(c.client, `/events/${event2}/hold`,
    { __get: `/events/${event2}`, seats: ['BALC-A-1'] });
  check('the last balcony seat is held', r.status === 303, String(r.status));
  const cHoldPath = r.headers.location;
  const cHoldId = Number(cHoldPath.split('/').pop());
  r = await post(b.client, `/events/${event2}/sections/BALC/waitlist`,
    { __get: `/events/${event2}`, quantity: '2' });
  check('an entry asking for two seats joined', r.status === 303, String(r.status));
  r = await post(c.client, `/orders/${cHoldId}/release`, { __get: cHoldPath });
  await new Promise((res) => setTimeout(res, 2500));
  r = await a.client.get(`/events/${event2}`);
  check('R14.2 a seat nobody fits for is reserved for the waiting list',
    /data-seat="BALC-A-1"\s+data-seat-status="waitlist"/.test(r.text),
    sectionBlock(r.text, 'BALC').slice(0, 700));
  check('R19 a reserved seat does not count as available',
    /data-available="0"/.test(sectionBlock(r.text, 'BALC')));
  r = await post(c.client, `/events/${event2}/hold`,
    { __get: `/events/${event2}`, seats: ['BALC-A-1'] });
  r = await c.client.follow(r);
  check('R14.2 reserved seats cannot be held', /reserved for the waiting list/i.test(r.text));

  summary('waitlist');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
