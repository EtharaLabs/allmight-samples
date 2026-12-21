"""Reward Kit criteria for tasks: one binary criterion per workflow.

tests/workflows.py writes /logs/verifier/results.json. Each workflow criterion scores 1.0 when every
substep of that workflow passed, else 0.0. Every workflow carries weight 1 (tests/workflows.toml), so

    F = weighted mean of the strict workflows
    J = weighted mean of the judge criteria (tests/judge.toml)
    reward = cap * (0.5 * F + 0.5 * J) / (0.5 + 0.5)        (tests/reward.toml, apply_cap below)

where cap = 0.4 when any breach detector fired anywhere in the run (the `breaches` field of
results.json, BREACH_CAP) or any workflow marked `critical = true` in tests/workflows.toml failed
([scoring].critical_cap), else 1.0; it applies once, not per cause. The cap multiplies the whole reward: tests/test.sh runs this
file as a script after Reward Kit has written reward.json (apply_cap below); the criteria are uncapped.

The functional/ directory registers its workflows from tests/workflows.toml; this module registers
nothing at the tests root.
"""

from __future__ import annotations

import json
import tomllib
from pathlib import Path

from rewardkit import criterion

RESULTS = "/logs/verifier/results.json"
BREACH_CAP = 0.4
REF_WORKFLOWS_TOML = Path(__file__).resolve().parent / "workflows.toml"


def _results() -> dict:
    try:
        with open(RESULTS, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _spec() -> dict:
    try:
        return tomllib.loads(REF_WORKFLOWS_TOML.read_text())
    except (OSError, ValueError):
        return {}


def _passed(wf: dict) -> bool:
    return bool(wf.get("passed")) and bool(wf.get("steps")) and all(s.get("ok") for s in wf["steps"])


@criterion(shared=True)
def workflow_passed(workspace: Path, wid: str) -> float:
    wf = _results().get("workflows", {}).get(wid) or {}
    return 1.0 if _passed(wf) else 0.0


def register_functional() -> None:
    import rewardkit

    spec = _spec()
    for w in spec["workflow"]:
        rewardkit.workflow_passed(w["id"], name=w["id"], weight=float(w["weight"]))


def reward_cap() -> tuple[float, list[str], list[str]]:
    """cap = BREACH_CAP when any breach detector fired, [scoring].critical_cap when any workflow marked
    `critical = true` failed, the lower of the two when both hold, else 1.0."""
    spec = _spec()
    critical_cap = float((spec.get("scoring") or {}).get("critical_cap", 1.0))
    results = _results()
    flows = results.get("workflows") or {}
    failed = [w["id"] for w in spec.get("workflow", []) if w.get("critical") and not _passed(flows.get(w["id"]) or {})]
    breaches = sorted(results.get("breaches") or {})
    cap = min([1.0] + ([critical_cap] if failed else []) + ([BREACH_CAP] if breaches else []))
    return cap, failed, breaches


def apply_cap(reward_path: str) -> None:
    """reward = cap * (0.5 * F + 0.5 * J): multiply the reward Reward Kit wrote by the cap (breach or critical). F and J stay uncapped."""
    cap, failed, breaches = reward_cap()
    path = Path(reward_path)
    reward = json.loads(path.read_text(encoding="utf-8"))
    uncapped = float(reward["reward"])
    reward["reward"] = round(cap * uncapped, 4)
    path.write_text(json.dumps(reward, indent=2) + "\n", encoding="utf-8")
    (path.parent / "reward-cap.json").write_text(
        json.dumps({"cap": cap, "uncapped_reward": uncapped, "reward": reward["reward"],
                    "critical_workflows_failed": failed, "breaches_fired": breaches}, indent=2) + "\n", encoding="utf-8")
    print(f"verifier: cap {cap} (critical workflows failed: {failed or 'none'}; breaches: {breaches or 'none'}); "
          f"reward {uncapped} -> {reward['reward']}")


if __name__ == "__main__":
    import sys

    apply_cap(sys.argv[1])
