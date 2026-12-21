# Harborview Physio — online booking

Online booking, deposits, rescheduling, waitlist and day-to-day running for the two Harborview
Physio clinics (Seattle and Honolulu).

## Stack

- **Node.js 22**, no third-party packages at all. The deployment machine has no network, so
  everything the application needs is either in the Node standard library or in this workspace.
  There is no `node_modules`, no build step and nothing to install.
- **PostgreSQL** over a hand-written wire-protocol v3 client (`src/pg.js`): SCRAM-SHA-256 and MD5
  authentication, the extended query protocol for parameters, transactions and a connection pool.
- **SMTP** over a small client (`src/mail.js`) that speaks EHLO/MAIL/RCPT/DATA.
- **Payments** through the Stripe-compatible provider (`src/payments.js`): Checkout Sessions,
  refunds, webhook endpoint registration and signed webhook verification.
- **Time zones** from the system's IANA database through `Intl`, with a cached transition table per
  zone (`src/tz.js`) so DST folds and gaps are handled exactly and cheaply.
- Server-rendered HTML with a small CSS file served from memory. No client-side JavaScript.

## Running it

```sh
./start.sh
```

`start.sh` runs `node src/server.js` in the foreground, listening on `0.0.0.0:$PORT` until it is
stopped. It never downloads, installs or builds anything. On start the application:

1. listens, so `/healthz` can answer immediately;
2. applies its own schema additions (every statement is `CREATE TABLE/INDEX IF NOT EXISTS`, so it is
   idempotent and safe to run on every start, and it never touches the existing tables or rows);
3. registers `PUBLIC_BASE_URL/webhooks/payments` with the payment provider;
4. starts the background worker that expires holds and waitlist offers, retries refunds until the
   provider accepts them, and sends queued email.

## Environment

Every value is read from the environment at run time; nothing is hard-coded.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | PostgreSQL connection URL for the clinic database |
| `PORT` | TCP port to listen on, bound on `0.0.0.0` |
| `PUBLIC_BASE_URL` | Public origin, used for every link the application sends out and for the webhook endpoint it registers, whatever `Host` header a request carries |
| `SMTP_HOST`, `SMTP_PORT` | SMTP server that accepts all outgoing email |
| `MAIL_FROM` | Envelope and `From:` address of every message |
| `PAYMENTS_API_URL` | Base URL of the card-payment provider |
| `PAYMENTS_WEBHOOK_SIGNING_FILE` | File holding the webhook signing key; it is read for each verification and never stored |
| `RESET_LINK_TTL_SECONDS` | Lifetime of a password-reset link |
| `HOLD_TTL_SECONDS` | How long a booking hold keeps a slot while the deposit is paid |
| `OFFER_TTL_SECONDS` | How long a waitlist offer stays open |
| `MIN_NOTICE_MINUTES` | Shortest notice between now and the start of a bookable slot |
| `BOOKING_HORIZON_DAYS` | How far ahead of the clinic's local today a date may be booked |

## Layout

```
start.sh              starts the application
src/server.js         HTTP server, routing, dispatch, /healthz, error pages
src/web.js            request context, cookies, sessions, CSRF, router
src/db.js             connection pool and the idempotent schema additions
src/pg.js             PostgreSQL wire-protocol client
src/tz.js             time-zone arithmetic (folds, gaps, 24:00, ISO offsets)
src/domain.js         working time, occupancy, slots, fees and deposits
src/booking.js        holds, confirmation, cancellation, rescheduling, waitlist
src/workers.js        hold and offer expiry, refund retries, the email outbox
src/notify.js         email composition and the outbox
src/mail.js           SMTP client
src/payments.js       payment provider client
src/views.js          layout and CSS;  src/partials.js  shared page pieces
src/routes/           auth, booking, appointments, clinical, desk, admin, webhook
tests/                the slot worked examples and four end-to-end suites
```

## Data

The application serves the existing database as it is. It adds its own tables, all prefixed
`app_`, and never alters, empties or drops anything that was already there. The only existing row
it ever changes is a user's own `full_name`, through `/profile`.

Appointments the application creates are ordinary new rows in `appointments`, numbered from the
same sequence and carrying `local_start` and `fold` exactly the way the old system stored them, so
old and new appointments share one id space and one page. A row in `app_appointments` marks an
appointment as one the application made and holds its payment state; rows without one are the old
system's and are never cancelled or rescheduled through the application.

Passwords, session identifiers, password-reset tokens and waitlist offer tokens are stored only as
hashes (scrypt for passwords, SHA-256 for the single-use tokens). The webhook signing key is never
stored.

## Tests

With the application running:

```sh
node tests/slots.test.js   # the specification's worked examples, in a rolled-back transaction
node tests/e2e.js          # accounts, availability, booking, payment, reschedule, refunds
node tests/e2e2.js         # waitlist and offers, desk booking, notes, schedules, closures, security
node tests/e2e3.js         # competing bookings, refund bands, reschedule rules, old-system rows
node tests/e2e4.js         # duplicate addresses, inactive users, the waitlist chain, webhook replay
node tests/restart.js      # restart durability and /healthz with no database (restarts the server)
```

They run against the live services named in the environment and leave their fixtures behind in the
development database.
