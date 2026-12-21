'use strict';
const config = require('../config');
const money = require('../money');
const mailer = require('../mailer');

const base = () => config.publicBaseUrl;

const SIGNOFF = '\n\n— Seatwise\n';

async function sendVerification(conn, { toEmail, toName, token, linkId }) {
  const link = `${base()}/verify/${token}`;
  await mailer.queue(conn, {
    dedupeKey: `verify:${linkId}`,
    toEmail,
    toName,
    subject: 'Verify your Seatwise email address',
    body: `Hello ${toName},\n\n`
      + 'Please confirm this address so you can sign in to Seatwise:\n\n'
      + `${link}\n\n`
      + `The link can be used once and expires in ${Math.round(config.accountLinkTtlSeconds / 60)} minutes.`
      + SIGNOFF,
  });
}

async function sendPasswordReset(conn, { toEmail, toName, token, linkId }) {
  const link = `${base()}/password-reset/${token}`;
  await mailer.queue(conn, {
    dedupeKey: `reset:${linkId}`,
    toEmail,
    toName,
    subject: 'Reset your Seatwise password',
    body: `Hello ${toName},\n\n`
      + 'Use this link to choose a new Seatwise password:\n\n'
      + `${link}\n\n`
      + `The link can be used once and expires in ${Math.round(config.accountLinkTtlSeconds / 60)} minutes. `
      + 'If you did not ask for it, you can ignore this message.'
      + SIGNOFF,
  });
}

async function sendInvitation(conn, { toEmail, toName, token, linkId, orgName, role }) {
  const link = `${base()}/invites/${token}`;
  await mailer.queue(conn, {
    dedupeKey: `invite:${linkId}`,
    toEmail,
    toName,
    subject: `Invitation to join ${orgName} on Seatwise`,
    body: `Hello,\n\n`
      + `You have been invited to join ${orgName} on Seatwise as ${role}.\n\n`
      + `Accept the invitation here:\n\n${link}\n\n`
      + 'Sign in with this email address first; the link works only for you.'
      + SIGNOFF,
  });
}

/** R8.5 — one confirmation listing every ticket. */
async function sendOrderConfirmation(conn, { toEmail, toName, order, event, tickets }) {
  const lines = tickets.map((t) => (
    `  Seat ${t.label}\n`
    + `    Ticket id: ${t.id}\n`
    + `    QR token:  ${t.token}\n`
    + `    Ticket page: ${base()}/tickets/${t.id}\n`
  )).join('\n');
  await mailer.queue(conn, {
    dedupeKey: `order-confirmation:${order.id}`,
    toEmail,
    toName,
    subject: `Your tickets for ${event.name}`,
    body: `Hello ${toName},\n\n`
      + `Your payment for ${event.name} is confirmed. Order ${order.id}.\n\n`
      + `Total paid: ${money.formatDollars(order.totalCents)}\n\n`
      + `Tickets:\n\n${lines}\n`
      + 'Show the QR token at the door.'
      + SIGNOFF,
  });
}

/** R8.4 — the seats were gone by the time the payment arrived. */
async function sendLatePaymentRefunded(conn, { toEmail, toName, order, event, amountCents }) {
  await mailer.queue(conn, {
    dedupeKey: `late-payment:${order.id}`,
    toEmail,
    toName,
    subject: 'Seats no longer available — your payment was refunded',
    body: `Hello ${toName},\n\n`
      + `Your payment for ${event.name} arrived after the hold on your seats had ended, `
      + 'and the seats were no longer available.\n\n'
      + `The full amount of ${money.formatDollars(amountCents)} has been refunded to your card.\n\n`
      + 'Nothing was charged for this order and no tickets were issued.'
      + SIGNOFF,
  });
}

/** R10.4 / R10.5 — a refund has completed at the provider. */
async function sendRefundCompleted(conn, { toEmail, toName, refundId, amountCents, seatLabel, eventName }) {
  await mailer.queue(conn, {
    dedupeKey: `refund:${refundId}`,
    toEmail,
    toName,
    subject: 'Refund completed for your Seatwise ticket',
    body: `Hello ${toName},\n\n`
      + `We have refunded ${money.formatDollars(amountCents)} for seat ${seatLabel} `
      + `at ${eventName}.\n\n`
      + 'The money goes back to the card used for the original payment.'
      + SIGNOFF,
  });
}

/** R10.6 — one message per distinct address that bought or holds a ticket. */
async function sendEventCancelled(conn, { toEmail, toName, event, eventId }) {
  await mailer.queue(conn, {
    dedupeKey: `event-cancelled:${eventId}:${toEmail.toLowerCase()}`,
    toEmail,
    toName,
    subject: `Cancelled: ${event.name}`,
    body: `Hello ${toName},\n\n`
      + `${event.name} has been cancelled.\n\n`
      + 'Every ticket for this event has been refunded in full to the card that paid for it. '
      + 'You do not need to do anything.'
      + SIGNOFF,
  });
}

/** R11.1 — the new holder. */
async function sendTicketReceived(conn, { toEmail, toName, ticket, token, eventName, transferId }) {
  const link = `${base()}/tickets/${ticket.id}`;
  await mailer.queue(conn, {
    dedupeKey: `ticket-received:${transferId}`,
    toEmail,
    toName,
    subject: 'You have a ticket on Seatwise',
    body: `Hello ${toName},\n\n`
      + `A ticket for ${eventName} has been passed to you.\n\n`
      + `  Seat ${ticket.label}\n`
      + `  Ticket id: ${ticket.id}\n`
      + `  QR token:  ${token}\n`
      + `  Ticket page: ${link}\n\n`
      + 'Any earlier QR code for this ticket no longer works.'
      + SIGNOFF,
  });
}

/** R11.1 — the previous holder. */
async function sendTicketTransferredAway(conn, { toEmail, toName, ticket, eventName, toAddress, transferId }) {
  await mailer.queue(conn, {
    dedupeKey: `ticket-transferred:${transferId}`,
    toEmail,
    toName,
    subject: 'Ticket transferred',
    body: `Hello ${toName},\n\n`
      + `Your ticket for seat ${ticket.label} at ${eventName} has been transferred to ${toAddress}.\n\n`
      + 'Your old QR code no longer admits anyone.'
      + SIGNOFF,
  });
}

/** R14.3 — a waiting list offer. */
async function sendWaitlistOffer(conn, { toEmail, toName, token, offerId, eventName, seatLabels, expiresText }) {
  const link = `${base()}/waitlist/offers/${token}`;
  await mailer.queue(conn, {
    dedupeKey: `waitlist-offer:${offerId}`,
    toEmail,
    toName,
    subject: `Seats available for ${eventName}`,
    body: `Hello ${toName},\n\n`
      + `Seats have come free for ${eventName} and are being held for you:\n\n`
      + `  ${seatLabels.join(', ')}\n\n`
      + `Accept or decline here:\n\n${link}\n\n`
      + `The offer stays open until ${expiresText}.`
      + SIGNOFF,
  });
}

/** R17.3 — the organizer's own words, used exactly. */
async function sendReminder(conn, { toEmail, toName, subject, body, reminderKeyHash }) {
  await mailer.queue(conn, {
    dedupeKey: `reminder:${reminderKeyHash}:${toEmail.toLowerCase()}`,
    toEmail,
    toName,
    subject,
    body,
  });
}

module.exports = {
  sendVerification,
  sendPasswordReset,
  sendInvitation,
  sendOrderConfirmation,
  sendLatePaymentRefunded,
  sendRefundCompleted,
  sendEventCancelled,
  sendTicketReceived,
  sendTicketTransferredAway,
  sendWaitlistOffer,
  sendReminder,
};
