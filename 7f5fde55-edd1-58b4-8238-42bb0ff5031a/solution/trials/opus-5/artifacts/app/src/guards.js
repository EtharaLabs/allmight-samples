'use strict';
const { HttpError } = require('./web');
const views = require('./views');
const { html } = require('./util');

/** Not signed in -> /signin?next=<path>. Signed in but not allowed -> 403. */
function requireUser(ctx) {
  if (ctx.user) return ctx.user;
  const next = encodeURIComponent(ctx.path + (ctx.url.search || ''));
  ctx.redirect(303, `/signin?next=${next}`);
  return null;
}

function forbid(ctx, message) {
  throw new HttpError(403, message || 'You are not allowed to do that.');
}

function badRequest(message) { throw new HttpError(400, message || 'That request could not be understood.'); }
function conflict(message) { throw new HttpError(409, message || 'That conflicts with the current state.'); }
function notFound(message) { throw new HttpError(404, message || 'Page not found.'); }

/** Render an error-ish page with a message, at the given status. */
function problem(ctx, status, title, message, extra) {
  views.page(ctx, status, {
    title,
    body: html`${views.msg('err', message)}${extra || ''}
      <p><a href="/">Back to the home page</a></p>`,
  });
}

module.exports = { requireUser, forbid, badRequest, conflict, notFound, problem };
