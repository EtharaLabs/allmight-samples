# Lotbook

A self-hosted household tax-lot tracker built with Python 3.12, the standard-library threaded HTTP server, and PostgreSQL through a bundled libpq client. Exact rational arithmetic is used for shares, exchange rates, basis allocations and wash-sale calculations.

Run `./start.sh` with the deployment environment exported. The script starts the application in the foreground on `0.0.0.0:$PORT`; it does not download, install or build anything. A copied virtual environment and PostgreSQL client libraries are included. The target machine must provide a compatible Python 3.12 and Linux architecture.

Runtime variables: `DATABASE_URL`, `PORT`, `PUBLIC_BASE_URL`, `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM`, `RESET_LINK_TTL_SECONDS`, `IMPORT_MAX_BYTES`. The application reads these from its environment, never from the services file. `PUBLIC_BASE_URL` provides the origin for password links. `IMPORT_MAX_BYTES` limits file content; `RESET_LINK_TTL_SECONDS` controls reset expiration.

At startup the application adds its `lb_*` tables idempotently. Original records are preserved. New transactions, hashed authentication credentials, report snapshots and the year-end email outbox live in PostgreSQL. All mutations are serialized in database transactions. Passwords use salted PBKDF2 hashes; session and reset identifiers are stored only as SHA-256 hashes. Start by visiting `/password-reset` and entering an existing active user’s email.

`/healthz` opens a fresh database connection with a two-second connection timeout. The mail outbox worker retries pending year-end messages every two seconds. CSV exports use CRLF, exact quantities, integer cents and spreadsheet-safe text.

Verification: `.venv/bin/python -m unittest test_engine test_imports` checks the worked calculation and statement examples. With the application running and its environment exported, `.venv/bin/python -m unittest test_http test_workflow` exercises HTTP authentication and access, report equality, and a complete entries/locks/adjustments workflow. The workflow runs in a transaction and rolls back its test data.
