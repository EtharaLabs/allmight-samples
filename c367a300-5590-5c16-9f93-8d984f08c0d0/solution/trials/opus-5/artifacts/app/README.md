# Lotbook

A self-hosted tax-lot tracker for a few households that invest through
Northwind Securities and Harbor Direct: accounts, securities, broker-statement
imports, hand-entered transactions, lots, wash sales, corporate actions,
tax-year locks and CSV exports.

## Stack

* **Node.js** (tested on v22), **no third-party packages at all** — there is no
  `node_modules` directory and nothing to install or build. Everything is
  written against the Node standard library:
  * `src/pg.js` is a PostgreSQL wire-protocol (v3) client with a small
    connection pool. It speaks trust, cleartext, MD5 and SCRAM-SHA-256
    authentication.
  * `src/mail.js` is an SMTP client.
  * `src/http.js` parses cookies, url-encoded bodies and `multipart/form-data`.
  * Pages are plain server-rendered HTML with inline CSS; there is no
    client-side JavaScript.
* **PostgreSQL** for storage, including the tables the deployment hands over.

## Running it

```sh
./start.sh
```

`start.sh` runs `node src/server.js` in the foreground, listening on `0.0.0.0`
at `$PORT`, until it is stopped. It downloads, installs and builds nothing.

Every setting is read from the environment **at run time**, so the same
workspace runs unchanged against any deployment:

| Variable | What it is used for |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (`postgresql://user:password@host:port/database`) |
| `PORT` | TCP port to listen on, bound on `0.0.0.0` |
| `PUBLIC_BASE_URL` | The prefix of password-reset links in email, whatever `Host` header a request carried |
| `SMTP_HOST`, `SMTP_PORT` | The SMTP server every email is handed to |
| `MAIL_FROM` | Envelope and `From:` address of every email sent |
| `RESET_LINK_TTL_SECONDS` | How long a password-reset link stays usable |
| `IMPORT_MAX_BYTES` | Largest statement file accepted, measured on the file's content |

On every start the application applies its own schema additions idempotently
(`src/schema.js`). It never drops, renames, empties or rewrites anything that
was already on file; it only adds `app_*` tables and sequences, and adds rows
to `accounts`, `securities`, `lot_method_changes` and `corporate_actions` the
way the specification describes. A user's `full_name` is the one existing
column it ever updates, through `/profile`.

`GET /healthz` answers 200 only while the database can be reached.

## Layout

```
start.sh              starts the application
src/server.js         configuration, HTTP server, outgoing-mail worker
src/app.js            routing, authorisation, every request handler
src/views.js          every page, with all typed text escaped
src/html.js           escaping, page shell, stylesheet
src/http.js           request parsing and response helpers
src/auth.js           passwords, sessions, reset links, CSRF tokens
src/pg.js             PostgreSQL client
src/mail.js           SMTP client
src/schema.js         the application's own tables, applied idempotently
src/data.js           loading a household's history, with a version-keyed cache
src/engine.js         lots, sales, wash sales, splits, transfers, corporate actions
src/num.js            exact decimal and rational arithmetic on BigInt
src/dates.js          date arithmetic with no timezone anywhere near it
src/reports.js        year figures and the CSV exports
src/locks.js          locked years, frozen reports, adjustments, the year-end email
src/importer.js       Northwind and Harbor Direct statement parsing
src/validate.js       validation of everything a person can type
src/csv.js            CSV writing, including spreadsheet-safety guarding
test/                 the test suite (see below)
```

### How a household is computed

`src/engine.js` replays a household's whole history — the legacy rows and
everything the application has recorded — in the order R6.1 lays down, and
produces its open lots, its realized rows and its dividends. Money is integer
cents in `BigInt`; quantities and per-share prices are exact decimals, and
every division goes through one rounding step, so no floating point is
involved anywhere in a figure. A run over the largest household (about 15,600
transactions) takes around 0.35 s; results are cached per household and
thrown away whenever that household changes.

## Tests

With the services running and the environment exported:

```sh
./test/run_all.sh
```

* `test/engine_examples.js` — every worked example in the specification, run
  against the engine directly.
* `test/e2e_auth.js` — sign-in, password reset, sessions, roles, CSRF, escaping.
* `test/e2e_data.js` — accounts, securities, hand-entered transactions,
  statement imports, corporate actions, transfers, exports.
* `test/e2e_extra.js` — splits, transfers, specific-lot sales, IRAs,
  simultaneous imports, and that no secret is ever written down.
* `test/e2e_locks.js` — locking a year, frozen reports, adjustments, the
  year-end email. **This one locks tax years, which cannot be undone**; run
  `node test/reset.js` to put a development database back.
* `test/e2e_deploy.js` — starts a second copy with completely different
  environment values behind a TCP proxy, and checks `/healthz` while the
  database is stopped and started again.

`test/reset.js` removes only what the application added, so the suite can be
run again. `test/restart.sh [reset]` restarts the server for development.
