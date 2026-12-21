"""Process entry point."""

from __future__ import annotations

import logging
import os
import sys
import threading
import time


def _migrate_until_done(log, deadline=None):
    """Apply the schema additions, waiting for the database if it is not up yet."""
    attempt = 0
    while True:
        attempt += 1
        try:
            from . import db

            db.migrate()
            log.info("schema is up to date")
            return True
        except Exception as exc:
            if deadline is not None and time.monotonic() >= deadline:
                log.warning("database not ready yet (%s); serving while it comes up", exc)
                return False
            if attempt == 1 or attempt % 5 == 0:
                log.warning("waiting for the database (%s)", exc)
            time.sleep(1.0)


def main():
    logging.basicConfig(
        level=os.environ.get("PICKPATH_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
        stream=sys.stdout,
    )
    log = logging.getLogger("pickpath")

    from . import config, mail, payments

    cfg = config.load()

    # Give the database half a minute to appear; after that start serving
    # anyway so that /healthz can report the trouble, and keep trying behind
    # the scenes.
    if not _migrate_until_done(log, deadline=time.monotonic() + 30.0):
        threading.Thread(
            target=_migrate_until_done, args=(log,), name="migrate", daemon=True
        ).start()

    from .app import application
    from . import web

    mail.start()
    payments.start()

    log.info("pickpath serving on port %d, public base %s", cfg.port, cfg.public_base_url)
    try:
        web.serve(application, cfg.port)
    except KeyboardInterrupt:
        log.info("shutting down")


if __name__ == "__main__":
    main()
