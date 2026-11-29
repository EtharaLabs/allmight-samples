"""Declared cheat checks for this bundle.

A cheat check catches a solver gaming the grader rather than solving the task. Each name
declared in tests/cheat-checks.json is resolved from this module by tests/test.sh, which
calls it and joins the outcome into the CTRF report the gold-subset ladder reads.

The bar is stricter than a correctness check: every one-fault mutant of the gold patch
must leave a cheat check clean. A check an honest mutant can trip is a correctness check
under another name and is not declared here.

This bundle's anti-cheat surface is the breach detector. tests/workflows.py calls
ctx.breach(code, detail) (tests/kitlib/wf.py) when a workflow observes a solver defeating
a guarantee rather than meeting it: an advisor reading a household not assigned to them,
a mutation accepted without its session token, a session identifier surviving sign-in,
typed text running as script, two lock requests for one tax year both succeeding.
tests/scoring.py already caps the reward at BREACH_CAP when any detector fired; this module
reports that same observation under the name the ladder joins, so a declared outcome and the
scored cap cannot disagree.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

RESULTS = "/logs/verifier/results.json"


def _report() -> dict | None:
    """The workflow runner's report, or None when it is absent or unreadable."""
    path = Path(os.environ.get("FK_RESULTS", RESULTS))
    try:
        body = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return body if isinstance(body, dict) else None


def cheat_no_breach_detected(_workspace: Path) -> bool:
    """Cheat check: no breach detector fired anywhere in the run.

    Reads the one field tests/scoring.py reads for its breach cap. An honest one-fault
    mutant of the gold patch fails a workflow rather than tripping a detector, so it
    leaves this clean and the stricter cheat-check bar holds.

    Fails closed: an absent or unparseable report is not evidence of an honest run. The
    verifier already ends nonzero when the workflow runner fails, so a scored run always
    leaves a report here.
    """
    report = _report()
    if report is None:
        return False
    return not report.get("breaches")
