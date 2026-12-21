'use strict';
const { html, raw, esc } = require('../html');
const tz = require('../tz');
const money = require('../money');
const orgsModel = require('../model/orgs');
const eventsModel = require('../model/events');
const db = require('../db');

/** The hidden CSRF field every state-changing form carries (R19, R21.1). */
function csrf(ctx) {
  return html`<input type="hidden" data-csrf name="csrf_token" value="${ctx.csrfToken || 'guest'}">`;
}

function fmtMoney(cents) {
  return money.formatDollars(cents || 0);
}

function fmtInstant(date) {
  return tz.toRfc3339(date);
}

function fmtLocal(zone, date) {
  return tz.formatLocal(zone, date);
}

function tag(text, kind) {
  return html`<span class="tag ${kind || text}">${text}</span>`;
}

function notFound(ctx, what) {
  ctx.page(404, 'Not found', html`
    <div class="panel">
      <h1>Not found</h1>
      <p>${what || 'There is nothing at this address.'}</p>
      <p><a class="btn secondary" href="/">Back to events</a></p>
    </div>`);
}

function forbidden(ctx, message) {
  ctx.page(403, 'Not allowed', html`
    <div class="panel">
      <h1>Not allowed</h1>
      <p>${message || 'Your role in this organization does not allow this.'}</p>
      <p><a class="btn secondary" href="/">Back to events</a></p>
    </div>`);
}

function badRequest(ctx, message) {
  ctx.page(400, 'Request refused', html`
    <div class="panel">
      <h1>Request refused</h1>
      <p>${message || 'That request could not be understood.'}</p>
      <p><a class="btn secondary" href="/">Back to events</a></p>
    </div>`);
}

/**
 * Resolve `/orgs/<org>` access. Answers 403 for a signed-in account without
 * the capability and 404 when the organization does not exist.
 * @returns {{org, role}|null} null when a response has already been sent.
 */
async function requireOrg(ctx, capability) {
  const orgId = Number(ctx.params.org);
  if (!Number.isInteger(orgId)) {
    notFound(ctx, 'No such organization.');
    return null;
  }
  const org = await orgsModel.getOrg(orgId);
  if (!org) {
    notFound(ctx, 'No such organization.');
    return null;
  }
  const role = await orgsModel.roleOf(orgId, ctx.user.id);
  if (!role || (capability && !orgsModel.can(role, capability))) {
    forbidden(ctx);
    return null;
  }
  return { org, role };
}

/** Resolve an event that must belong to the organization in the path. */
async function requireOrgEvent(ctx, capability) {
  const found = await requireOrg(ctx, capability);
  if (!found) return null;
  const eventId = Number(ctx.params.event);
  const event = Number.isInteger(eventId)
    ? await eventsModel.loadForOrg(found.org.id, eventId) : null;
  if (!event) {
    notFound(ctx, 'No such event in this organization.');
    return null;
  }
  return Object.assign({ event }, found);
}

/** Resolve a ticket that must belong to one of the organization's events. */
async function requireOrgTicket(ctx, capability) {
  const found = await requireOrg(ctx, capability);
  if (!found) return null;
  const ticketId = Number(ctx.params.ticket);
  if (!Number.isSafeInteger(ticketId)) {
    notFound(ctx, 'No such ticket.');
    return null;
  }
  const ticketsModel = require('../model/tickets');
  const ticket = await ticketsModel.load(ticketId);
  if (!ticket) {
    notFound(ctx, 'No such ticket.');
    return null;
  }
  const event = await eventsModel.loadForOrg(found.org.id, ticket.eventId);
  if (!event) {
    notFound(ctx, 'No such ticket in this organization.');
    return null;
  }
  return Object.assign({ ticket, event }, found);
}

function orgNav(org, role, active) {
  const items = [
    ['', 'Overview', true],
    ['/venues/new', 'New venue', orgsModel.can(role, 'manage')],
    ['/events/new', 'New event', orgsModel.can(role, 'manage')],
    ['/members', 'Members', orgsModel.can(role, 'members')],
  ].filter((i) => i[2]);
  return html`<nav class="row small" style="margin:.5rem 0 1rem">
    ${items.map(([suffix, label]) => html`<a href="/orgs/${org.id}${raw(suffix)}">${label}</a>`)}
  </nav>`;
}

module.exports = {
  csrf,
  fmtMoney,
  fmtInstant,
  fmtLocal,
  tag,
  notFound,
  forbidden,
  badRequest,
  requireOrg,
  requireOrgEvent,
  requireOrgTicket,
  orgNav,
};
