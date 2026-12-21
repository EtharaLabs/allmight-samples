# Pickpath

Orders, warehouse and fulfilment for Larder & Line Provisions: a specialty-food
distributor shipping perishable and frozen stock from one warehouse.

Buyers and approvers place and pay for orders through a browser portal or a JSON
API; the warehouse allocates stock by expiry (FEFO), waves and picks it, ships it
and invoices it; finance manages customers, users and prices and pulls reports.
Shortages become backorders or cancellations, cancellations are refunded through
the card-payment provider, and returns are quarantined, credited and either
restocked or written off.

## Stack

* **Python 3.12, standard library only.** The machine the application is deployed
  to has no network access, so there is nothing to install and nothing is
  vendored: no third-party packages are used at all.
* **HTTP** – a threaded `http.server` with a small router, hand-written HTML and
  CSS (no JavaScript is required for any action).
* **PostgreSQL** – `pickpath/pg.py` is a self-contained client for the
  PostgreSQL v3 wire protocol (SCRAM-SHA-256, md5 and cleartext authentication,
  the simple and extended query protocols, and `COPY ... FROM STDIN`).
* **Email** – `smtplib` with a database-backed outbox drained by a worker thread.
* **Payments** – `urllib.request` against the Stripe-compatible provider, with
  HMAC-SHA256 webhook verification and a database-backed refund dispatcher.

## Running it

```sh
./start.sh
```

`start.sh` runs `python3 -m pickpath.main` in the foreground from the workspace
root. The application listens on `0.0.0.0` at `$PORT`, applies its own schema
additions idempotently on every start, registers its webhook endpoint with the
payment provider, and starts the mail and refund workers. Stop it with
`SIGINT`/`SIGTERM`.

There is nothing to build or install first, and nothing is downloaded at start-up.

## Environment

Every setting is read from the process environment at run time; no host, port,
address, key or duration is hard-coded.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | PostgreSQL connection URL |
| `PORT` | the TCP port to listen on |
| `PUBLIC_BASE_URL` | the base URL people and the payment provider use to reach the application |
| `SMTP_HOST`, `SMTP_PORT` | the SMTP server (no authentication, no TLS) |
| `MAIL_FROM` | the `From` address of every email |
| `PAYMENTS_API_URL` | the payment provider's base URL |
| `PAYMENTS_WEBHOOK_SIGNING_FILE` | path to a file holding the webhook signing key (`whsec_...`) |
| `RESET_LINK_TTL_SECONDS` | how long a password-reset link stays valid |

`PICKPATH_LOG_LEVEL` (optional, default `INFO`) sets the logging level.

The warehouse time zone is read from `sites.timezone` in the database, not from
the environment; every calendar date in the application is a date in that zone.

`GET /healthz` answers 200 only while the database is reachable, and 503
otherwise, within a few seconds either way.

## Layout

| Path | What is in it |
|---|---|
| `start.sh` | entry point |
| `pickpath/pg.py` | PostgreSQL wire-protocol client |
| `pickpath/db.py` | connection pool, schema additions, transactions, time zone |
| `pickpath/config.py` | environment configuration |
| `pickpath/auth.py` | passwords, sessions, reset links, API keys, CSRF tokens |
| `pickpath/domain.py` | pricing, tax, freight, FEFO allocation, picking, shipping, returns |
| `pickpath/mail.py` | the outbox and its worker |
| `pickpath/payments.py` | provider client, webhook signatures, refund dispatcher |
| `pickpath/web.py` | request/response plumbing, routing, the threaded server |
| `pickpath/guards.py` | who may see and do what |
| `pickpath/ui.py` | layout, CSS and HTML helpers |
| `pickpath/views_*.py` | the pages, the order API, the reports and the webhook |
| `pickpath/app.py` | authentication, dispatch and error pages |

### Data

The tables the old system left behind (`sites`, `bins`, `skus`, `tax_rates`,
`price_list`, `customers`, `users`, `lots`, `legacy_movements`, `legacy_orders`,
`legacy_order_lines`) are served as they are and are never dropped, emptied or
rewritten; the application only adds rows where the specification says it should.
Everything new lives in tables the application creates for itself, including
`legacy_movement_times` and `legacy_order_times`, which hold the old system's
wall-clock times resolved to instants (honouring `fold` across the daylight-saving
changes) so that the ledger, the valuation report and the order export can be
ordered and filtered by instant.

### Notes on concurrency and durability

A single PostgreSQL advisory lock serialises every operation that touches stock,
allocations, orders or refunds, so competing payments, duplicate cancellations,
simultaneous ship requests and stale cycle counts all resolve to exactly one
winner. Nothing that talks to the outside world happens inside those
transactions: emails are queued in `mail_outbox` and refunds in `refunds`, each
with the state needed to be sent exactly once, and worker threads deliver them.
A restart therefore never re-sends an email or re-issues a refund, and a refund
that the provider has not answered is retried under its original
`Idempotency-Key` until it is.
