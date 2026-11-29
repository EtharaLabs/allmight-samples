# Validation

The local integration run exercised signup and verification, sign-in, organization and venue creation, sections and accessible seats, event creation and publication, holds, both promo kinds, and the provider's hosted checkout with its successful test card.

The provider's signed completion webhook created exactly three tickets for a 10,494-cent order. Subsequent checks covered a recipient transfer and buyer QR privacy, offline batch admission with an earlier row replacing a later one, duplicate scan handling, a buyer refund completed by the provider's signed refund event, dashboard gross/refunded totals, and the attendee CSV header.

`test_core.py` checks all four specified pricing examples, DST gaps and folds, the Chicago UTC conversion, salted password checking, encrypted outbox content, and name validation. Run with the deployment environment exported: `.venv/bin/python -m unittest -v test_core`.

These are focused checks, not an exhaustive certification of every requirement or restart/failure timing scenario.
