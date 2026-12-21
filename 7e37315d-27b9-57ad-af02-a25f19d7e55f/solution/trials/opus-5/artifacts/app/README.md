# Seatwise

Reserved-seat ticketing for small venues: promoters set up venues and seat maps,
put shows on sale and run the door; fans buy reserved seats, pass tickets on and
ask for refunds.

This is the new web application. It serves the three existing promoters'
venues, events, orders and tickets straight from the database the old platform
left behind, alongside everything sold here.

## Stack

* **Node.js** (tested on 22.x) and nothing else — **no third-party packages**.
  Everything the application needs is written against Node's standard library,
  so there is nothing to install and no `node_modules` to carry:
  * `src/pg.js` — a PostgreSQL client speaking the v3 wire protocol
    (SCRAM-SHA-256 authentication, extended query protocol, connection pool).
  * `src/smtp.js` — an SMTP client.
  * `src/payments.js` — an HTTP client for the Stripe-compatible card-payment
    provider, plus webhook signature verification.
  * `src/html.js` — HTML rendering that escapes every interpolated value.
* **PostgreSQL** for all state. The old platform's tables are read as they are
  and never rewritten; the application adds its own tables, columns, indexes
  and one view (`app_all_tickets`) on top, re-applying them idempotently at
  every start (`src/schema.js`).
* Server-rendered HTML with inline CSS. No client-side JavaScript at all, so
  every page works with scripting switched off.

## Running it

```sh
./start.sh
```

`start.sh` runs `node src/app.js` in the foreground, listening on `0.0.0.0` at
`PORT`, until it is stopped. It downloads, installs and builds nothing.

`GET /healthz` answers `200` while the database is reachable and a non-2xx
status otherwise, recovering on its own once the database returns.

## Configuration

Every setting is read **at run time** from `/etc/seatwise/services.env` (one
`NAME=value` per line). A matching environment variable, when set, wins over the
file; `SEATWISE_SERVICES_FILE` points the application at a different file.
Nothing below is baked into the code.

| Variable | Used for |
|---|---|
| `DATABASE_URL` | PostgreSQL connection (`postgresql://user:pass@host:port/db`) |
| `PORT` | TCP port to listen on |
| `PUBLIC_BASE_URL` | Prefix of every link the application emails, and of the webhook endpoint it registers |
| `SMTP_HOST`, `SMTP_PORT` | Outgoing mail |
| `MAIL_FROM` | `From:` address of every message |
| `PAYMENTS_API_URL` | Card-payment provider |
| `PAYMENTS_WEBHOOK_SIGNING_FILE` | File holding the webhook signing secret (re-read while running) |
| `HOLD_TTL_SECONDS` | How long a seat hold lasts |
| `WAITLIST_OFFER_TTL_SECONDS` | How long a waiting-list offer stays open |
| `ACCOUNT_LINK_TTL_SECONDS` | Lifetime of verification and password-reset links |
| `TICKET_SIGNING_KEY` | HMAC key for QR tokens and the CSRF token (never stored) |

The application talks to exactly three hosts: the database, the SMTP server and
the payment provider.

## Layout

```
start.sh              launches the application
src/app.js            HTTP server, routing, sessions, CSRF, security headers
src/config.js         run-time settings
src/pg.js  src/db.js  PostgreSQL client, pool, transactions, advisory locks
src/schema.js         idempotent schema additions
src/tz.js             wall-clock <-> instant conversion, DST folds and gaps
src/money.js          whole-cent pricing, largest-remainder allocation
src/html.js           escaping and page layout
src/secrets.js        password/key hashing, opaque tokens, signed QR tokens
src/smtp.js  src/mailer.js   outgoing mail, queued so each message is sent once
src/payments.js       card-payment provider and webhook signatures
src/worker.js         one-second ticker: hold expiry, waiting-list offers,
                      session expiry at the provider, refund retries, mail
src/model/            events, orders, tickets, refunds, waiting lists,
                      check-in, organizations, accounts, email templates
src/routes/           one module per area of the site
tests/                end-to-end scripts (see below)
```

## Tests

The scripts in `tests/` drive a running application over HTTP, pay with the
provider's test cards and read the database to check the results. Start the
application first, then:

```sh
node tests/smoke.js        # sign-up, event page, hold, pay, tickets
node tests/organizer.js    # roles, dashboard figures, CSV, scanner devices
node tests/flows.js        # venues, events, validation, promo codes, pricing
node tests/refunds.js      # refund tiers, transfers, reschedules
node tests/scanning.js     # check-in rules, offline batches, cancellation
node tests/misc.js         # invitations, permissions, reminders, tampering
node tests/legacy.js       # the old platform's tickets, buyers and barcodes
node tests/concurrency.js  # simultaneous holds, limits and redemptions
node tests/holds.js        # needs HOLD_TTL_SECONDS small, e.g. 6
node tests/waitlist.js     # needs HOLD_TTL_SECONDS=6 WAITLIST_OFFER_TTL_SECONDS=12
```
