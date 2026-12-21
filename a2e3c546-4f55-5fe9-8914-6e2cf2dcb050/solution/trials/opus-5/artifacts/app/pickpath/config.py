"""Runtime configuration, read from the process environment every time."""

from __future__ import annotations

import os


def _req(name):
    value = os.environ.get(name)
    if value is None or value == "":
        raise SystemExit("missing required environment variable %s" % name)
    return value


class Config:
    def __init__(self):
        self.database_url = _req("DATABASE_URL")
        self.port = int(_req("PORT"))
        self.public_base_url = _req("PUBLIC_BASE_URL").rstrip("/")
        self.smtp_host = _req("SMTP_HOST")
        self.smtp_port = int(_req("SMTP_PORT"))
        self.mail_from = _req("MAIL_FROM")
        self.payments_api_url = _req("PAYMENTS_API_URL").rstrip("/")
        self.webhook_signing_file = _req("PAYMENTS_WEBHOOK_SIGNING_FILE")
        self.reset_link_ttl_seconds = int(_req("RESET_LINK_TTL_SECONDS"))

    def webhook_secret(self):
        with open(self.webhook_signing_file, "r", encoding="utf-8") as fh:
            return fh.read().strip()

    def url(self, path):
        if not path.startswith("/"):
            path = "/" + path
        return self.public_base_url + path


CONFIG = None


def load():
    global CONFIG
    CONFIG = Config()
    return CONFIG


def get():
    if CONFIG is None:
        return load()
    return CONFIG
