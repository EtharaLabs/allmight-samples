"""Manifest invariants tests/scoring.py depends on.

tests/scoring.py builds one Reward Kit criterion per [[workflow]] in tests/workflows.toml
and its apply_cap caps the reward with [scoring].critical_cap. A manifest that repeats an id, or that
declares a workflow the runner never drives, would score a task nobody ran.

These are checker-adequacy assertions: they judge the graded manifest, never a solver's
submission, and need no services, no network and no database.
"""

from __future__ import annotations

import tomllib
from pathlib import Path

TESTS = Path(__file__).resolve().parent
MANIFEST = TESTS / "workflows.toml"


def _manifest() -> dict:
    return tomllib.loads(MANIFEST.read_text(encoding="utf-8"))


def _workflows() -> list[dict]:
    return _manifest()["workflow"]


def test_manifest_declares_workflows() -> None:
    assert MANIFEST.is_file(), f"{MANIFEST.name} is absent"
    assert _manifest().get("workflow"), "the manifest declares no workflow"


def test_workflow_ids_are_unique() -> None:
    ids = [wf.get("id") for wf in _workflows()]
    assert all(isinstance(i, str) and i.strip() for i in ids), f"a workflow has no id: {ids}"
    repeated = sorted({i for i in ids if ids.count(i) > 1})
    assert not repeated, f"duplicate workflow ids: {repeated}"


def test_every_workflow_is_titled_and_weighted() -> None:
    for wf in _workflows():
        wid = wf.get("id")
        title = wf.get("title")
        weight = wf.get("weight")
        assert isinstance(title, str) and title.strip(), f"{wid} has no title"
        assert isinstance(weight, int) and not isinstance(weight, bool), f"{wid} has a non-integer weight"
        assert weight >= 1, f"{wid} has a non-positive weight: {weight}"
        assert isinstance(wf.get("critical"), bool), f"{wid} has a non-boolean critical flag"


def test_critical_cap_is_a_fraction() -> None:
    cap = _manifest().get("scoring", {}).get("critical_cap")
    assert isinstance(cap, (int, float)) and not isinstance(cap, bool), "[scoring].critical_cap is absent"
    assert 0 < cap <= 1, f"[scoring].critical_cap is not a fraction: {cap}"


def test_every_declared_workflow_is_driven() -> None:
    """Each declared id appears in the runner source, so no declared workflow goes undriven."""
    here = Path(__file__).name
    sources = "\n".join(
        path.read_text(encoding="utf-8", errors="replace")
        for path in sorted(TESTS.glob("*.py"))
        if path.name != here
    )
    assert sources.strip(), "no runner source sits beside the manifest"
    undriven = [wf["id"] for wf in _workflows() if wf["id"] not in sources]
    assert not undriven, f"declared but never driven: {undriven}"
