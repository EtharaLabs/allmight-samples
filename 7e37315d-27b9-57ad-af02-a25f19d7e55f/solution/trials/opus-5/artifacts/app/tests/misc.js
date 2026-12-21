'use strict';
const { Client, csrfOf, attr, allAttr, check, summary } = require('./helpers');
const S = require('./setup');
const config = require('../src/config');
const { pool, HOUR, waitFor, post, makeAccount, makeOrgAndVenue, createEvent, buySeats } = S;
const uniq = 'mx' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

async function newBrowser() { return new Client(); }

(async () => {
  const org = await makeAccount('org', 'Olive Organizer', uniq);
  const buyer = await makeAccount('buy', 'Bruno Buyer', uniq);
  const boxo = await makeAccount('box', 'Bo Office', uniq);
  const scan = await makeAccount('scn', 'Sid Scanner', uniq);
  const { orgId, venueId, venuePath } = await makeOrgAndVenue(org, 'Misc Promoters ' + uniq);
  const eventId = await createEvent(org, orgId, venueId, 'Misc Show', 400 * HOUR);
  const membersPath = `/orgs/${orgId}/members`;

  // ------------------------------------------------------------- R3.2
  let r = await post(org.client, membersPath, { __get: membersPath, email: boxo.email, role: 'owner' });
  check('R3.2 an invitation can never make an owner', r.status === 400 && /manager, box office/i.test(r.text));
  r = await post(org.client, membersPath, { __get: membersPath, email: boxo.email, role: 'box_office' });
  check('R3.2 invitation sent', r.status === 303, String(r.status));

  const invite = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_emails where to_email = $1 and subject ilike '%invitation%'
       order by id desc limit 1`, [boxo.email])).rows[0];
    return row || null;
  }, 8000);
  check('R17.4 invitation email names the organization',
    !!invite && invite.body.includes('Misc Promoters ' + uniq) && invite.body.includes('/invites/'));
  const invitePath = /https?:\/\/\S+(\/invites\/\S+)/.exec(invite.body)[1];

  const stranger = await buyer.client.get(invitePath);
  check('R3.2 the wrong account gets 403 on an invitation', stranger.status === 403,
    String(stranger.status));
  const visitor = await (await newBrowser()).get(invitePath);
  check('R3.2 a visitor is sent to sign in and comes back',
    visitor.status === 303 && visitor.headers.location === `/signin?next=${encodeURIComponent(invitePath)}`,
    visitor.headers.location);

  r = await post(boxo.client, invitePath, { __get: invitePath });
  check('R3.2 invitation accepted', r.status === 303, String(r.status));
  r = await boxo.client.get(`/orgs/${orgId}`);
  check('R3.2 the role is box_office', attr(r.text, 'data-my-role') === 'box_office');
  r = await post(boxo.client, invitePath, { __get: invitePath });
  check('R3.2 an invitation link works once', r.status === 400 && /no longer valid/i.test(r.text));

  r = await post(org.client, membersPath, { __get: membersPath, email: boxo.email.toUpperCase(), role: 'scanner' });
  check('R3.2 inviting an existing member is refused', r.status === 400 && /already a member/i.test(r.text));

  // scanner member
  r = await post(org.client, membersPath, { __get: membersPath, email: scan.email, role: 'scanner' });
  const inviteS = await waitFor(async () => {
    const row = (await pool.query(
      `select * from app_emails where to_email = $1 and subject ilike '%invitation%'
       order by id desc limit 1`, [scan.email])).rows[0];
    return row || null;
  }, 8000);
  const invitePathS = /https?:\/\/\S+(\/invites\/\S+)/.exec(inviteS.body)[1];
  await post(scan.client, invitePathS, { __get: invitePathS });

  // ------------------------------------------------------------- R1.3
  const paths = {
    manage: `/orgs/${orgId}/events/${eventId}`,
    dashboard: `/orgs/${orgId}/events/${eventId}/dashboard`,
    orders: `/orgs/${orgId}/events/${eventId}/orders`,
    door: `/orgs/${orgId}/events/${eventId}/door`,
    csv: `/orgs/${orgId}/events/${eventId}/attendees.csv`,
    devices: `/orgs/${orgId}/events/${eventId}/devices`,
    reminders: `/orgs/${orgId}/events/${eventId}/reminders`,
    members: membersPath,
    venue: venuePath,
    codes: `/orgs/${orgId}/events/${eventId}/codes`,
  };
  const expectStatus = async (who, key, want, label) => {
    const res = await who.client.get(paths[key]);
    check(label, res.status === want, `${key}: got ${res.status}, wanted ${want}`);
  };
  await expectStatus(boxo, 'dashboard', 200, 'R1.3 box office may see the dashboard');
  await expectStatus(boxo, 'orders', 200, 'R1.3 box office may see the orders list');
  await expectStatus(boxo, 'door', 200, 'R1.3 box office may see the door list');
  await expectStatus(boxo, 'members', 403, 'R1.3 box office may not manage members');
  await expectStatus(boxo, 'venue', 403, 'R1.3 box office may not open venues');
  await expectStatus(boxo, 'devices', 403, 'R1.3 box office may not manage devices');
  await expectStatus(boxo, 'reminders', 403, 'R1.3 box office may not send reminders');
  await expectStatus(boxo, 'csv', 403, 'R1.3 box office may not export attendees');
  await expectStatus(boxo, 'codes', 403, 'R1.3 box office may not manage promo codes');
  await expectStatus(scan, 'door', 200, 'R1.3 a scanner may see the door list');
  await expectStatus(scan, 'dashboard', 403, 'R1.3 a scanner may not see the dashboard');
  await expectStatus(scan, 'orders', 403, 'R1.3 a scanner may not see the orders list');
  await expectStatus(scan, 'manage', 403, 'R1.3 a scanner may not manage the event');
  const outsider = await buyer.client.get(paths.door);
  check('R1.3 a non-member gets 403', outsider.status === 403, String(outsider.status));
  const anon = await (await newBrowser()).get(paths.dashboard);
  check('R1.3 a visitor is sent to sign in', anon.status === 303
    && String(anon.headers.location).startsWith('/signin?next='), anon.headers.location);

  // cancel is owner-only
  r = await post(boxo.client, `/orgs/${orgId}/events/${eventId}/cancel`, { __get: paths.door });
  check('R1.3 only the owner may cancel', r.status === 403, String(r.status));

  // ------------------------------------------------------------- R3.3
  const boxoId = (await pool.query(
    `select id from users where lower(btrim(email)) = $1`, [boxo.email])).rows[0].id;
  r = await post(org.client, `${membersPath}/${boxoId}/role`, { __get: membersPath, role: 'manager' });
  check('R3.3 role changed', r.status === 303);
  r = await org.client.get(membersPath);
  check('R3.3 the new role is shown',
    new RegExp(`data-member-user-id="${boxoId}"[^>]*data-role="manager"`).test(r.text));
  const ownerId = (await pool.query(
    `select id from users where lower(btrim(email)) = $1`, [org.email])).rows[0].id;
  r = await post(org.client, `${membersPath}/${ownerId}/role`, { __get: membersPath, role: 'manager' });
  check('R3.3 the owner’s role cannot be changed', r.status === 400 && /owner/i.test(r.text));
  r = await post(org.client, `${membersPath}/${ownerId}/remove`, { __get: membersPath });
  check('R3.3 the owner cannot be removed', r.status === 400 && /owner/i.test(r.text));

  // ------------------------------------------------------------- R7.3
  const codesPath = `/orgs/${orgId}/events/${eventId}/codes`;
  await post(org.client, codesPath, { __get: codesPath, code: 'ONEONLY', kind: 'fixed',
    value: '500', min_subtotal_cents: '0', max_redemptions: '1' });
  await post(org.client, codesPath, { __get: codesPath, code: 'BIGSPEND', kind: 'fixed',
    value: '500', min_subtotal_cents: '1000000', max_redemptions: '' });

  r = await post(buyer.client, `/events/${eventId}/hold`,
    { __get: `/events/${eventId}`, seats: ['ORCH-B-1'] });
  const o1 = r.headers.location;
  const o1id = Number(o1.split('/').pop());
  r = await post(buyer.client, `/orders/${o1id}/codes`, { __get: o1, code: 'BIGSPEND' });
  r = await buyer.client.follow(r);
  check('R7.2 a code below its minimum subtotal is refused', /face subtotal of at least/i.test(r.text));
  r = await post(buyer.client, `/orders/${o1id}/codes`, { __get: o1, code: 'ONEONLY' });
  r = await buyer.client.get(o1);
  check('R7.2 the limited code is applied', /data-applied-code="ONEONLY"/.test(r.text));

  const other = await makeAccount('oth', 'Otto Other', uniq);
  r = await post(other.client, `/events/${eventId}/hold`,
    { __get: `/events/${eventId}`, seats: ['ORCH-B-2'] });
  const o2 = r.headers.location;
  const o2id = Number(o2.split('/').pop());
  r = await post(other.client, `/orders/${o2id}/codes`, { __get: o2, code: 'ONEONLY' });
  r = await other.client.follow(r);
  check('R7.3 a code with no redemptions left is refused', /no redemptions left/i.test(r.text));

  // ------------------------------------------------------------- R21.3
  const page = await buyer.client.get(o1);
  const tamper = new URLSearchParams();
  tamper.append('csrf_token', csrfOf(page.text));
  tamper.append('seats', 'ORCH-C-1');
  tamper.append('face_cents', '1');
  tamper.append('total_cents', '1');
  tamper.append('price_cents', '1');
  await buyer.client.post(`/events/${eventId}/hold`, tamper.toString());
  const prices = (await pool.query(
    `select distinct face_cents from app_order_seats os join app_orders o on o.id = os.order_id
      where o.event_id = $1`, [eventId])).rows.map((x) => x.face_cents);
  check('R21.3 extra form fields cannot change prices',
    prices.every((p) => p === 4000 || p === 3000), JSON.stringify(prices));

  const roleTamper = new URLSearchParams();
  const mp = await org.client.get(membersPath);
  roleTamper.append('csrf_token', csrfOf(mp.text));
  roleTamper.append('role', 'owner');
  r = await org.client.post(`${membersPath}/${boxoId}/role`, roleTamper.toString());
  check('R21.3 a role of owner cannot be forced', r.status === 400,
    String(r.status));

  // ------------------------------------------------------------- R16.2
  const bought = await buySeats(buyer, eventId, ['ORCH-C-3']);
  r = await buyer.client.get(`/orders/${bought.orderId}`);
  const tid = allAttr(r.text, 'data-ticket-id')[0];
  r = await post(buyer.client, `/tickets/${tid}/transfer`, { __get: `/tickets/${tid}`,
    to_email: `danger.${uniq}@example.internal`, to_name: '=HYPERLINK("http://x")' });
  check('transfer to a risky name accepted', r.status === 303, String(r.status));
  r = await org.client.get(`/orgs/${orgId}/events/${eventId}/attendees.csv`);
  check('R16.2 a leading = is defused with a single quote',
    r.text.includes(`"'=HYPERLINK(""http://x"")"`), r.text.split('\r\n').slice(1, 4).join(' | '));

  // ------------------------------------------------------------- R17.3
  const remPath = `/orgs/${orgId}/events/${eventId}/reminders`;
  const before = (await pool.query(`select count(*)::int as n from app_emails`)).rows[0].n;
  const remPage = await org.client.get(remPath);
  const reminderKey = /data-reminder-key[^>]*value="([^"]+)"/.exec(remPage.text)[1];
  const remBody = new URLSearchParams();
  remBody.append('csrf_token', csrfOf(remPage.text));
  remBody.append('reminder_key', reminderKey);
  remBody.append('subject', 'Doors open at seven');
  remBody.append('body', 'Please bring your QR code.');
  r = await org.client.post(remPath, remBody.toString());
  check('R17.3 reminder sent', r.status === 200 && /Reminder sent/.test(r.text),
    String(r.status));
  const remMails = (await pool.query(
    `select to_email, subject, body from app_emails where subject = $1`,
    ['Doors open at seven'])).rows;
  check('R17.3 one email per distinct holder address', remMails.length >= 1
    && new Set(remMails.map((m) => m.to_email.toLowerCase())).size === remMails.length,
    String(remMails.length));
  check('R17.4 the reminder uses the typed subject and body exactly',
    remMails.every((m) => m.subject === 'Doors open at seven'
      && m.body === 'Please bring your QR code.'));
  r = await org.client.post(remPath, remBody.toString());
  const after = (await pool.query(
    `select count(*)::int as n from app_emails where subject = $1`,
    ['Doors open at seven'])).rows[0].n;
  check('R17.3 submitting the same form again sends nothing more',
    after === remMails.length && /already been used/.test(r.text), `${after} vs ${remMails.length}`);

  // ------------------------------------------------------------- R10.6
  const legacyEventOrg = 1;
  const legacyOwner = new Client();
  r = await legacyOwner.get('/signin');
  r = await legacyOwner.post('/signin', { csrf_token: csrfOf(r.text),
    email: 'nadia.brooks@lanternroom.internal', password: 'lantern room pass 1' });
  check('legacy owner signed in', r.status === 303, String(r.status));
  r = await legacyOwner.get(`/orgs/1/events/11`);
  check('R10.6 no cancel button for an event with old-platform tickets',
    !/data-action="cancel-event"/.test(r.text));
  r = await post(legacyOwner, `/orgs/1/events/11/cancel`, { __get: `/orgs/1/events/11` });
  r = await legacyOwner.follow(r);
  check('R10.6 cancelling such an event is refused',
    /tickets from the old platform/i.test(r.text));
  const stillPublished = (await pool.query('select status from events where id = 11')).rows[0].status;
  check('R10.6 the event is untouched', stillPublished === 'published', stillPublished);

  // ------------------------------------------------------------- R2.6
  const sess = new Client();
  r = await sess.get('/signin');
  r = await sess.post('/signin', { csrf_token: csrfOf(r.text), email: buyer.email,
    password: 'a password here' });
  const cookieCopy = sess.cookieHeader();
  r = await sess.get('/tickets');
  check('R2.6 the session works', r.status === 200);
  const page2 = await sess.get('/tickets');
  r = await sess.post('/signout', { csrf_token: csrfOf(page2.text) });
  check('R2.6 signed out', r.status === 303);
  const copied = await (await newBrowser()).request('GET', '/tickets', null, { Cookie: cookieCopy });
  check('R2.6 a copied cookie no longer signs anyone in',
    copied.status === 303 && String(copied.headers.location).startsWith('/signin'),
    `${copied.status} ${copied.headers.location}`);

  summary('misc');
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
