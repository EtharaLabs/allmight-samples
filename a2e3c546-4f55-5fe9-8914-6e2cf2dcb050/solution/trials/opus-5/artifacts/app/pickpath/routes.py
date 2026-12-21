"""The shared router instance (kept apart to avoid import cycles)."""

from .web import Router

router = Router()
