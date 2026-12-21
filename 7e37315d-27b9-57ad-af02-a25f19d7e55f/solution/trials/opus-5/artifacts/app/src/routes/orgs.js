'use strict';
const db = require('../db');
const tz = require('../tz');
const secrets = require('../secrets');
const { html, raw } = require('../html');
const orgsModel = require('../model/orgs');
const eventsModel = require('../model/events');
const accounts = require('../model/accounts');
const emails = require('../model/emails');
const mailer = require('../mailer');
const { csrf, notFound, forbidden, requireOrg, orgNav } = require('./helpers');
const {
  normEmail, trimEmail, isValidEmail, isValidName, isValidSectionCode,
  parseIntStrict, parseRowRange, parseAccessibleSeats, safeNextPath,
} = require('../util');

const ROLE_WORDS = {
  owner: 'Owner', manager: 'Manager', box_office: 'Box office', scanner: 'Scanner',
};

module.exports = function register(router) {
  // ------------------------------------------------------- new organization
  router.get('/orgs/new', async (ctx) => {
    const mine = await orgsModel.membershipsOf(ctx.user.id);
    ctx.page(200, 'Organizations', html`
      <h1>Organizations</h1>
      <div class="panel">
        <h2 style="margin-top:0">Yours</h2>
        ${mine.length
          ? html`<ul class="plain">${mine.map((m) => html`
              <li><a href="/orgs/${m.organization_id}">${m.name}</a>
                <span class="tag">${ROLE_WORDS[m.role] || m.role}</span></li>`)}</ul>`
          : html`<p class="muted">You are not a member of any organization yet.</p>`}
      </div>
      <div class="panel" style="max-width:34rem">
        <h2 style="margin-top:0">Create an organization</h2>
        <form method="post" action="/orgs/new">
          ${csrf(ctx)}
          <label for="name">Name</label>
          <input id="name" name="name" type="text" maxlength="100" required>
          <p><button data-action="create-org" type="submit">Create organization</button></p>
        </form>
      </div>`);
  }, { auth: true });

  router.post('/orgs/new', async (ctx) => {
    const name = typeof ctx.form.name === 'string' ? ctx.form.name : '';
    if (!isValidName(name)) {
      ctx.flash('Enter a name of 1 to 100 characters without control characters.', 'error');
      ctx.redirect('/orgs/new', 303);
      return;
    }
    const orgId = await db.transaction((tx) => orgsModel.createOrg(tx, name, ctx.user.id));
    ctx.redirect(`/orgs/${orgId}`, 303);
  }, { auth: true });

  // ------------------------------------------------------------- org home
  router.get('/orgs/:org', async (ctx) => {
    const found = await requireOrg(ctx, null);
    if (!found) return;
    const { org, role } = found;
    const [venues, events] = await Promise.all([
      orgsModel.venues(org.id),
      eventsModel.listForOrg(org.id),
    ]);
    const canManage = orgsModel.can(role, 'manage');
    // Send each role straight to the page it is allowed to open.
    const eventSuffix = canManage ? ''
      : orgsModel.can(role, 'dashboard') ? '/dashboard' : '/door';
    ctx.page(200, org.name, html`
      <div data-org-id="${String(org.id)}" data-my-role="${role}">
        <h1>${org.name}</h1>
        <p class="small muted">Your role: <span class="tag">${ROLE_WORDS[role] || role}</span></p>
        ${orgNav(org, role)}
        <div class="grid two">
          ${canManage ? html`
            <div class="panel">
              <h2 style="margin-top:0">Venues</h2>
              ${venues.length
                ? html`<ul class="plain">${venues.map((v) => html`
                    <li><a href="/orgs/${org.id}/venues/${v.id}">${v.name}</a>
                      <div class="small muted">${v.address} · ${v.timezone}</div></li>`)}</ul>`
                : html`<p class="muted">No venues yet.</p>`}
              <p><a class="btn secondary" href="/orgs/${org.id}/venues/new">Add a venue</a></p>
            </div>` : ''}
          <div class="panel">
            <h2 style="margin-top:0">Events</h2>
            ${events.length
              ? html`<ul class="plain">${events.slice(0, 50).map((e) => html`
                  <li><a href="/orgs/${org.id}/events/${e.id}${raw(eventSuffix)}">${e.name}</a>
                    <span class="tag ${e.status}">${e.status}</span>
                    <div class="small muted">${e.venue.name} ·
                      ${tz.formatLocal(e.venue.timezone, e.startsAt)}</div></li>`)}</ul>`
              : html`<p class="muted">No events yet.</p>`}
            ${canManage
              ? html`<p><a class="btn secondary" href="/orgs/${org.id}/events/new">Create an event</a></p>`
              : ''}
          </div>
        </div>
      </div>`);
  }, { auth: true });

  // -------------------------------------------------------------- members
  async function membersPage(ctx, org, role, error) {
    const list = await orgsModel.members(org.id);
    const isOwner = role === 'owner';
    ctx.page(error ? 400 : 200, 'Members', html`
      <div data-org-id="${String(org.id)}" data-my-role="${role}">
        <h1>Members of ${org.name}</h1>
        ${orgNav(org, role)}
        ${error ? html`<div class="flash error">${error}</div>` : ''}
        <div class="panel">
          <div class="tablewrap"><table>
            <thead><tr><th>Name</th><th>Email</th><th>Role</th>${isOwner ? html`<th>Change</th>` : ''}</tr></thead>
            <tbody>
            ${list.map((m) => html`
              <tr data-member-user-id="${String(m.user_id)}" data-member-email="${m.email_norm}"
                  data-role="${m.role}">
                <td>${m.full_name}</td>
                <td>${m.email_norm}</td>
                <td><span class="tag">${ROLE_WORDS[m.role] || m.role}</span></td>
                ${isOwner ? html`<td>${m.role === 'owner' ? html`<span class="small muted">—</span>` : html`
                  <form method="post" action="/orgs/${org.id}/members/${m.user_id}/role" class="row">
                    ${csrf(ctx)}
                    <select name="role" aria-label="Role for ${m.full_name}">
                      ${orgsModel.INVITABLE_ROLES.map((r) => html`
                        <option value="${r}" ${raw(r === m.role ? 'selected' : '')}>${ROLE_WORDS[r]}</option>`)}
                    </select>
                    <button data-action="change-role" class="secondary" type="submit">Change role</button>
                  </form>
                  <form method="post" action="/orgs/${org.id}/members/${m.user_id}/remove">
                    ${csrf(ctx)}
                    <button data-action="remove-member" class="danger" type="submit">Remove</button>
                  </form>`}</td>` : ''}
              </tr>`)}
            </tbody>
          </table></div>
        </div>
        ${isOwner ? html`
          <div class="panel" style="max-width:34rem">
            <h2 style="margin-top:0">Invite someone</h2>
            <form method="post" action="/orgs/${org.id}/members">
              ${csrf(ctx)}
              <label for="email">Email address</label>
              <input id="email" name="email" type="email" required>
              <label for="role">Role</label>
              <select id="role" name="role">
                ${orgsModel.INVITABLE_ROLES.map((r) => html`<option value="${r}">${ROLE_WORDS[r]}</option>`)}
              </select>
              <p><button data-action="invite-member" type="submit">Send invitation</button></p>
            </form>
          </div>` : ''}
      </div>`);
  }

  router.get('/orgs/:org/members', async (ctx) => {
    const found = await requireOrg(ctx, 'members');
    if (!found) return;
    await membersPage(ctx, found.org, found.role);
  }, { auth: true });

  router.post('/orgs/:org/members', async (ctx) => {
    const found = await requireOrg(ctx, 'members');
    if (!found) return;
    const { org, role } = found;
    const email = trimEmail(ctx.form.email);
    const invitedRole = String(ctx.form.role || '');
    if (!isValidEmail(email)) {
      await membersPage(ctx, org, role, 'Enter a valid email address.');
      return;
    }
    if (!orgsModel.INVITABLE_ROLES.includes(invitedRole)) {
      await membersPage(ctx, org, role, 'Choose the role manager, box office or scanner.');
      return;
    }
    const norm = normEmail(email);
    const existing = await db.one(
      `select m.user_id from memberships m join users u on u.id = m.user_id
        where m.organization_id = $1 and ${require('../util').emailNormSql('u.email')} = $2`,
      [org.id, norm],
    );
    if (existing) {
      await membersPage(ctx, org, role, 'That address is already a member of this organization.');
      return;
    }
    await db.transaction(async (tx) => {
      const token = await accounts.issueLink(tx, {
        kind: 'invite',
        emailNorm: norm,
        organizationId: org.id,
        role: invitedRole,
        ttlSeconds: null,
      });
      const link = await tx.one('select id from app_links where token_hash = $1',
        [secrets.hashToken(token)]);
      await emails.sendInvitation(tx, {
        toEmail: email,
        toName: email,
        token,
        linkId: link.id,
        orgName: org.name,
        role: ROLE_WORDS[invitedRole] || invitedRole,
      });
    });
    mailer.scheduleFlush();
    ctx.flash(`Invitation sent to ${norm}.`, 'ok');
    ctx.redirect(`/orgs/${org.id}/members`, 303);
  }, { auth: true });

  router.post('/orgs/:org/members/:user/role', async (ctx) => {
    const found = await requireOrg(ctx, 'members');
    if (!found) return;
    const { org, role } = found;
    const userId = Number(ctx.params.user);
    const newRole = String(ctx.form.role || '');
    if (!Number.isInteger(userId)) {
      notFound(ctx, 'No such member.');
      return;
    }
    if (!orgsModel.INVITABLE_ROLES.includes(newRole)) {
      await membersPage(ctx, org, role, 'Choose the role manager, box office or scanner.');
      return;
    }
    const target = await db.one(
      'select role from memberships where organization_id = $1 and user_id = $2', [org.id, userId]);
    if (!target) {
      notFound(ctx, 'No such member.');
      return;
    }
    if (target.role === 'owner') {
      await membersPage(ctx, org, role, 'The owner’s role cannot be changed.');
      return;
    }
    await db.query(
      'update memberships set role = $3 where organization_id = $1 and user_id = $2',
      [org.id, userId, newRole],
    );
    ctx.flash('Role changed.', 'ok');
    ctx.redirect(`/orgs/${org.id}/members`, 303);
  }, { auth: true });

  router.post('/orgs/:org/members/:user/remove', async (ctx) => {
    const found = await requireOrg(ctx, 'members');
    if (!found) return;
    const { org, role } = found;
    const userId = Number(ctx.params.user);
    if (!Number.isInteger(userId)) {
      notFound(ctx, 'No such member.');
      return;
    }
    const target = await db.one(
      'select role from memberships where organization_id = $1 and user_id = $2', [org.id, userId]);
    if (!target) {
      notFound(ctx, 'No such member.');
      return;
    }
    if (target.role === 'owner') {
      await membersPage(ctx, org, role, 'The owner cannot be removed from their organization.');
      return;
    }
    await db.query('delete from memberships where organization_id = $1 and user_id = $2',
      [org.id, userId]);
    ctx.flash('Member removed.', 'ok');
    ctx.redirect(`/orgs/${org.id}/members`, 303);
  }, { auth: true });

  // ---------------------------------------------------------- invitations
  router.get('/invites/:token', async (ctx) => {
    const link = await accounts.findLink(ctx.params.token);
    if (!link || link.kind !== 'invite') {
      notFound(ctx, 'That invitation link is not one of ours.');
      return;
    }
    if (normEmail(ctx.user.email) !== link.email_norm) {
      forbidden(ctx, 'This invitation was sent to a different email address.');
      return;
    }
    const org = await orgsModel.getOrg(link.organization_id);
    if (!org) {
      notFound(ctx, 'That organization is gone.');
      return;
    }
    if (link.used_at || link.invalidated_at || link.expired) {
      ctx.page(400, 'Invitation', html`
        <div class="panel" style="max-width:34rem">
          <h1>That invitation is no longer valid</h1>
          <p>Invitation links work once. Ask the owner of ${org.name} to send a new one.</p>
        </div>`);
      return;
    }
    ctx.page(200, 'Invitation', html`
      <div class="panel" style="max-width:34rem">
        <h1>Join ${org.name}</h1>
        <p>You have been invited to join <strong>${org.name}</strong> as
           <strong>${ROLE_WORDS[link.role] || link.role}</strong>.</p>
        <form method="post" action="/invites/${ctx.params.token}">
          ${csrf(ctx)}
          <button data-action="accept-invite" type="submit">Accept invitation</button>
        </form>
      </div>`);
  }, { auth: true });

  router.post('/invites/:token', async (ctx) => {
    const link = await accounts.findLink(ctx.params.token);
    if (!link || link.kind !== 'invite') {
      notFound(ctx, 'That invitation link is not one of ours.');
      return;
    }
    if (normEmail(ctx.user.email) !== link.email_norm) {
      forbidden(ctx, 'This invitation was sent to a different email address.');
      return;
    }
    const ok = await db.transaction(async (tx) => {
      const used = await accounts.consumeLink(tx, link.id);
      if (!used) return false;
      await tx.query(
        `insert into memberships (organization_id, user_id, role) values ($1, $2, $3)
         on conflict (organization_id, user_id) do nothing`,
        [link.organization_id, ctx.user.id, link.role],
      );
      return true;
    });
    if (!ok) {
      ctx.page(400, 'Invitation', html`
        <div class="panel" style="max-width:34rem">
          <h1>That invitation is no longer valid</h1>
          <p>Invitation links work once.</p>
        </div>`);
      return;
    }
    ctx.flash('You have joined the organization.', 'ok');
    ctx.redirect(`/orgs/${link.organization_id}`, 303);
  }, { auth: true });

  // ------------------------------------------------------------- venues
  function venueForm(ctx, org, values, error) {
    const v = values || {};
    return html`
      <div class="panel" style="max-width:36rem">
        <h1>Add a venue</h1>
        ${error ? html`<div class="flash error">${error}</div>` : ''}
        <form method="post" action="/orgs/${org.id}/venues/new">
          ${csrf(ctx)}
          <label for="name">Name</label>
          <input id="name" name="name" type="text" value="${v.name || ''}" required>
          <label for="address">Address</label>
          <input id="address" name="address" type="text" value="${v.address || ''}" required>
          <label for="timezone">Time zone (IANA, e.g. America/Chicago)</label>
          <input id="timezone" name="timezone" type="text" value="${v.timezone || ''}" required>
          <p><button data-action="create-venue" type="submit">Create venue</button></p>
        </form>
      </div>`;
  }

  router.get('/orgs/:org/venues/new', async (ctx) => {
    const found = await requireOrg(ctx, 'manage');
    if (!found) return;
    ctx.page(200, 'Add a venue', venueForm(ctx, found.org, {}));
  }, { auth: true });

  router.post('/orgs/:org/venues/new', async (ctx) => {
    const found = await requireOrg(ctx, 'manage');
    if (!found) return;
    const { org } = found;
    const name = typeof ctx.form.name === 'string' ? ctx.form.name : '';
    const address = typeof ctx.form.address === 'string' ? ctx.form.address : '';
    const timezone = String(ctx.form.timezone || '').trim();
    const values = { name, address, timezone };
    if (!isValidName(name)) {
      ctx.page(400, 'Add a venue',
        venueForm(ctx, org, values, 'Enter a name of 1 to 100 characters without control characters.'));
      return;
    }
    if (!require('../util').isValidFreeText(address, 1, 200)) {
      ctx.page(400, 'Add a venue',
        venueForm(ctx, org, values, 'Enter an address of 1 to 200 characters without control characters.'));
      return;
    }
    if (!tz.isValidTimeZone(timezone)) {
      ctx.page(400, 'Add a venue',
        venueForm(ctx, org, values, 'That is not a time zone name this system knows.'));
      return;
    }
    const venue = await db.one(
      'insert into venues (organization_id, name, address, timezone) values ($1, $2, $3, $4) returning id',
      [org.id, name, address, timezone],
    );
    ctx.redirect(`/orgs/${org.id}/venues/${venue.id}`, 303);
  }, { auth: true });

  async function venuePage(ctx, org, role, venue, error) {
    const [sections, locked] = await Promise.all([
      orgsModel.venueSections(venue.id),
      orgsModel.venueSeatMapLocked(venue.id),
    ]);
    const canManage = orgsModel.can(role, 'manage');
    ctx.page(error ? 400 : 200, venue.name, html`
      <div data-venue-id="${String(venue.id)}">
        <h1>${venue.name}</h1>
        <p class="small muted">${venue.address} · ${venue.timezone}</p>
        ${orgNav(org, role)}
        ${error ? html`<div class="flash error">${error}</div>` : ''}
        <div class="panel">
          <h2 style="margin-top:0">Seat map</h2>
          ${sections.length ? html`
            <div class="tablewrap"><table>
              <thead><tr><th>Code</th><th>Name</th><th>Rows</th><th>Seats per row</th>
                <th>Seats</th><th>Accessible</th></tr></thead>
              <tbody>
              ${sections.map((s) => html`
                <tr data-section="${s.code}" data-seat-count="${String(s.seat_count)}">
                  <td><code>${s.code}</code></td><td>${s.name}</td>
                  <td>${s.first_row}–${s.last_row}</td>
                  <td>${String(s.seats_per_row)}</td>
                  <td>${String(s.seat_count)}</td>
                  <td>${String(s.accessible_count)}</td>
                </tr>`)}
              </tbody>
            </table></div>`
            : html`<p class="muted">No sections yet.</p>`}
          ${locked
            ? html`<p class="small muted">This seat map is fixed: an event has already been
                created at this venue.</p>`
            : ''}
        </div>
        ${canManage && !locked ? html`
          <div class="panel" style="max-width:36rem">
            <h2 style="margin-top:0">Add a section</h2>
            <form method="post" action="/orgs/${org.id}/venues/${venue.id}/sections">
              ${csrf(ctx)}
              <label for="code">Code (1–8 of A–Z and 0–9)</label>
              <input id="code" name="code" type="text" maxlength="8" required>
              <label for="name">Name</label>
              <input id="sname" name="name" type="text" required>
              <label for="rows">Rows (for example A-F)</label>
              <input id="rows" name="rows" type="text" required>
              <label for="seats_per_row">Seats per row (1–60)</label>
              <input id="seats_per_row" name="seats_per_row" type="number" min="1" max="60" required>
              <label for="accessible">Accessible seats (for example <code>A1 A2 F14</code>)</label>
              <input id="accessible" name="accessible" type="text">
              <p><button data-action="add-section" type="submit">Add section</button></p>
            </form>
          </div>` : ''}
      </div>`);
  }

  router.get('/orgs/:org/venues/:venue', async (ctx) => {
    const found = await requireOrg(ctx, 'manage');
    if (!found) return;
    const venue = await orgsModel.getVenue(found.org.id, Number(ctx.params.venue));
    if (!venue) {
      notFound(ctx, 'No such venue in this organization.');
      return;
    }
    await venuePage(ctx, found.org, found.role, venue);
  }, { auth: true });

  router.post('/orgs/:org/venues/:venue/sections', async (ctx) => {
    const found = await requireOrg(ctx, 'manage');
    if (!found) return;
    const { org, role } = found;
    const venue = await orgsModel.getVenue(org.id, Number(ctx.params.venue));
    if (!venue) {
      notFound(ctx, 'No such venue in this organization.');
      return;
    }
    if (await orgsModel.venueSeatMapLocked(venue.id)) {
      await venuePage(ctx, org, role, venue,
        'This seat map is fixed: an event has already been created at this venue.');
      return;
    }
    const code = String(ctx.form.code || '').trim().toUpperCase();
    const name = typeof ctx.form.name === 'string' ? ctx.form.name : '';
    const rows = parseRowRange(ctx.form.rows);
    const seatsPerRow = parseIntStrict(ctx.form.seats_per_row, 1, 60);
    const accessible = parseAccessibleSeats(ctx.form.accessible);

    if (!isValidSectionCode(code)) {
      await venuePage(ctx, org, role, venue, 'A section code is 1 to 8 characters of A–Z and 0–9.');
      return;
    }
    if (!isValidName(name)) {
      await venuePage(ctx, org, role, venue, 'Enter a section name of 1 to 100 characters.');
      return;
    }
    if (!rows) {
      await venuePage(ctx, org, role, venue, 'Write the rows as a range of single letters, like A-F.');
      return;
    }
    if (seatsPerRow === null) {
      await venuePage(ctx, org, role, venue, 'Seats per row must be a whole number from 1 to 60.');
      return;
    }
    if (accessible === null) {
      await venuePage(ctx, org, role, venue,
        'Write accessible seats like A1 A2 F14, separated by spaces.');
      return;
    }
    const rowSet = new Set(rows);
    for (const a of accessible) {
      if (!rowSet.has(a.row) || a.num < 1 || a.num > seatsPerRow) {
        await venuePage(ctx, org, role, venue,
          `${a.row}${a.num} is not a seat of this section.`);
        return;
      }
    }
    const clash = await db.one('select 1 as x from sections where venue_id = $1 and code = $2',
      [venue.id, code]);
    if (clash) {
      await venuePage(ctx, org, role, venue, 'That section code is already used at this venue.');
      return;
    }
    const accessibleSet = new Set(accessible.map((a) => `${a.row}:${a.num}`));
    try {
      await db.transaction(async (tx) => {
        if (await orgsModel.venueSeatMapLocked(venue.id, tx)) {
          throw Object.assign(new Error('locked'), { seatMapLocked: true });
        }
        const section = await tx.one(
          'insert into sections (venue_id, code, name) values ($1, $2, $3) returning id',
          [venue.id, code, name],
        );
        for (const rowLabel of rows) {
          for (let n = 1; n <= seatsPerRow; n++) {
            await tx.query(
              'insert into seats (section_id, row_label, seat_number, accessible) values ($1, $2, $3, $4)',
              [section.id, rowLabel, n, accessibleSet.has(`${rowLabel}:${n}`)],
            );
          }
        }
      });
    } catch (err) {
      if (err && err.seatMapLocked) {
        await venuePage(ctx, org, role, venue,
          'This seat map is fixed: an event has already been created at this venue.');
        return;
      }
      if (err && err.code === '23505') {
        await venuePage(ctx, org, role, venue, 'That section code is already used at this venue.');
        return;
      }
      throw err;
    }
    ctx.flash(`Section ${code} added.`, 'ok');
    ctx.redirect(`/orgs/${org.id}/venues/${venue.id}`, 303);
  }, { auth: true });
};
