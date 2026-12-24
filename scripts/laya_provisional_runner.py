"""Public-only development runner; provisional AI gold is never read here.

Load an isolated copy of the unchanged core module and replace only its ticket
loader. Its original batch/run/classify/WindowsJob/MemoryGuard implementations
then handle exactly the development split, three times. No final ticket accepted.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import sys

import laya_validation as v

CORE_PATH = Path(__file__).with_name("laya_blind_runner.py")
spec = importlib.util.spec_from_file_location("laya_provisional_core", CORE_PATH)
core = importlib.util.module_from_spec(spec)
spec.loader.exec_module(core)
STAGE = "development_provisional"
SCOPE = "single_ai_labeled_development_only"
ARTIFACTS = core.PUBLIC_ARTIFACTS | {"core_runner"}


def load_ticket(path):
    ticket = v.read_json(path)
    v.require(set(ticket) == {"version", "stage", "frozen_at", "freeze_sha256", "candidate_version",
        "model_digest", "execution", "artifacts", "inputs", "scope", "final_adoption_eligible", "human_independent_gold"}, "unexpected development ticket fields")
    v.require(ticket["version"] == "laya-provisional-v1" and ticket["stage"] == STAGE
        and ticket["scope"] == SCOPE and ticket["final_adoption_eligible"] is False
        and ticket["human_independent_gold"] is False, "provisional-only ticket required")
    v.require(ticket["execution"] == core.EXECUTION and set(ticket["artifacts"]) == ARTIFACTS, "invalid execution/artifacts")
    v.timestamp(ticket["frozen_at"])
    for key in ("freeze_sha256", "model_digest"):
        v.require(isinstance(ticket[key], str) and len(ticket[key]) == 64 and all(c in "0123456789abcdef" for c in ticket[key]), "invalid digest")
    v.require(ticket["candidate_version"], "candidate missing")
    for record in ticket["artifacts"].values():
        v.check_record(record)
    for key, source in (("runner", Path(__file__)), ("core_runner", CORE_PATH), ("validation_tool", Path(v.__file__))):
        v.require(Path(ticket["artifacts"][key]["path"]).resolve() == source.resolve(), "runner/helper path mismatch")
    v.require(set(ticket["inputs"]) == {"development"}, "only 200-case development input allowed")
    return ticket


core.load_ticket = load_ticket


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", type=Path, required=True)
    parser.add_argument("--inputs", type=Path, required=True)
    parser.add_argument("--output-directory", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        result = core.batch(args.ticket.resolve(), args.inputs.resolve(), args.output_directory.resolve())
        result.update(scope=SCOPE, final_adoption_eligible=False, human_independent_gold=False)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result["complete"] else 2
    except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as exc:
        print(json.dumps({"status": "WAIT", "error_type": type(exc).__name__, "final_adoption_eligible": False}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
