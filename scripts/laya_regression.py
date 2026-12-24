"""Freeze and audit known synthetic regression data. Never grants final adoption."""
import argparse
import collections
from pathlib import Path
import shutil
import sys

import laya_validation as v

PROJECT = Path(__file__).resolve().parents[1]


def legacy_metrics(cases, results):
    accepted = [c for c in cases if results[c["id"]]["applied"]]
    correct = sum(results[c["id"]]["predicted"] == c["expected"] for c in cases)
    return {"N": len(cases), "correct": correct, "accuracy": correct / len(cases),
            "accepted": len(accepted), "wrong_auto": sum(results[c["id"]]["predicted"] != c["expected"] for c in accepted),
            "hold": len(cases) - len(accepted),
            "accepted_other": sum(results[c["id"]]["predicted"] == "other" for c in accepted)}


def prepare(destination, cases_path, baseline_path, reference_path, environment_path, rules_path):
    v.require(not destination.exists(), "regression workspace already exists")
    reference = v.read_json(reference_path)
    for path, expected in reference["sha256"].items():
        v.require(v.digest(PROJECT / path) == expected, f"historical input changed: {path}")
    v.require(any((PROJECT / path).resolve() == rules_path.resolve() for path in reference["sha256"]),
              "rules must be covered by historical freeze")
    cases = v.read_json(cases_path)["cases"]
    v.require(len(cases) == 408, "known regression requires408 cases")
    v.indexed(cases, "regression")
    v.require(all(c["expected"] in v.CATEGORIES for c in cases) and
              len({v.normalized(c["query"]) for c in cases}) == 408, "invalid/duplicate regression cases")
    v.baseline_from_pc(baseline_path, cases)
    baseline = v.read_json(baseline_path)
    config = v.read_json(environment_path)
    policy = v.read_json(PROJECT / "scripts/laya_blind_policy_v11.json")
    v.require(baseline["version"]["version"] == config["runtime_version"] and
              any(m["name"] == config["model"] and m["digest"] == reference["modelDigest"]
                  for m in baseline["tags"]["models"]), "baseline model/runtime mismatch")
    v.require(baseline["criteria"] == policy["criteria"] and baseline["instructions"] == policy["instructions"],
              "baseline request policy mismatch")
    v.require(all(baseline["config"][key] == value for key, value in
                  {"cpuThreads": 2, "device": "cpu", "priority": "below_normal", "repeats": 3, "rulesEnabled": True}.items()),
              "baseline execution settings mismatch")
    private, public = destination / "private", destination / "public"
    private.mkdir(parents=True)
    public.mkdir()
    for name, path in (("gold.json", cases_path), ("baseline.json", baseline_path), ("reference-freeze.json", reference_path)):
        shutil.copyfile(path, private / name)
    for directory in (private / "inputs", public / "inputs"):
        v.write_json(directory / "regression.json", {"cases": [{"id": c["id"], "query": c["query"]} for c in cases]})
    paths = {"runner": PROJECT / "scripts/laya_blind_runner.py", "rules": rules_path,
             "thresholds": PROJECT / "scripts/laya_blind_policy_v11.json", "environment": environment_path}
    artifacts = {key: v.file_record(path) for key, path in paths.items()}
    v.write_json(private / "prepared.json", {"scope": "known_synthetic_regression_only", "files": [
        v.file_record(path) for path in sorted(private.rglob("*")) if path.is_file()]})
    frozen = {"stage": "regression", "scope": "known_synthetic_regression_only", "final_adoption_eligible": False,
        "frozen_at": v.stamp(), "candidate": {"version": "V11-blind-regression-v1", "model_digest": reference["modelDigest"],
        "execution": {"cpu_threads": 2, "priority": "below_normal", "device": "cpu"}},
        "artifacts": artifacts, "prepared": v.file_record(private / "prepared.json"),
        "tool": v.file_record(Path(v.__file__)), "regression_tool": v.file_record(Path(__file__)),
        "reference_files": [v.file_record(PROJECT / path) for path in reference["sha256"]],
        "environment": v.file_record(environment_path), "protocol": v.PROTOCOL}
    v.write_json(private / "freeze.json", frozen)
    ticket = {"version": "laya-blind-v1", "stage": "regression", "frozen_at": frozen["frozen_at"],
        "freeze_sha256": v.digest(private / "freeze.json"), "candidate_version": frozen["candidate"]["version"],
        "model_digest": reference["modelDigest"], "execution": frozen["candidate"]["execution"],
        "artifacts": dict(artifacts), "inputs": {"regression": v.digest(public / "inputs/regression.json")}}
    ticket["artifacts"]["validation_tool"] = frozen["tool"]
    for key in ("rules", "thresholds", "environment"):
        path = paths[key]
        target = public / "artifacts" / (key + path.suffix)
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(path, target)
        ticket["artifacts"][key] = v.file_record(target)
    v.write_json(public / "execution-ticket.json", ticket)
    return {"status": "REGRESSION_PREPARED", "scope": frozen["scope"], "final_adoption_eligible": False,
            "freeze_sha256": ticket["freeze_sha256"]}


def audit(workspace, runs):
    private = workspace / "private"
    frozen = v.read_json(private / "freeze.json")
    v.require(frozen["stage"] == "regression" and frozen["final_adoption_eligible"] is False and
              frozen["scope"] == "known_synthetic_regression_only" and frozen["protocol"] == v.PROTOCOL, "not a regression freeze")
    for record in [frozen["prepared"], frozen["tool"], frozen["regression_tool"], frozen["environment"],
                   *frozen["artifacts"].values(), *frozen["reference_files"]]:
        v.check_record(record)
    for record in v.read_json(private / "prepared.json")["files"]:
        v.check_record(record)
    cases = v.read_json(private / "gold.json")["cases"]
    baseline_report = v.read_json(private / "baseline.json")
    v.baseline_from_pc(private / "baseline.json", cases)
    freeze_hash = v.digest(private / "freeze.json")
    comparisons, previous, stable, proof = [], None, True, []
    for repeat in (1, 2, 3):
        path = runs / f"regression-{repeat}.json"
        run = v.read_json(path)
        run["_directory"] = str(path.parent)
        current, memory_log = v.validate_run(run, frozen, "regression", cases, repeat, freeze_hash)
        old = v.indexed([r for r in baseline_report["results"] if r["repeat"] == repeat], "baseline")
        before, after = v.metrics(cases, old), v.metrics(cases, current)
        signature = {key: (row["predicted"], row["applied"]) for key, row in current.items()}
        stable = stable and (previous is None or previous == signature)
        previous = signature
        changed = [c["id"] for c in cases if (old[c["id"]]["predicted"], old[c["id"]]["applied"]) != signature[c["id"]]]
        regressions = [c["id"] for c in cases if old[c["id"]]["predicted"] == c["expected"] and current[c["id"]]["predicted"] != c["expected"]]
        recoveries = [c["id"] for c in cases if old[c["id"]]["predicted"] != c["expected"] and current[c["id"]]["predicted"] == c["expected"]]
        samples = run["resources"]["samples"]
        comparisons.append({"repeat": repeat, "legacy_before": legacy_metrics(cases, old),
            "legacy_after": legacy_metrics(cases, current), "operating_before": before, "operating_after": after,
            "delta": {key: after[key] - before[key] for key in ("correct", "accuracy", "A", "W", "B")},
            "changed_ids": changed, "new_regression_ids": regressions, "recovered_ids": recoveries,
            "by_source": {source: v.metrics([c for c in cases if current[c["id"]]["source"] == source], current)
                          for source in ("rule", "laya", "fallback")},
            "outcomes": dict(collections.Counter(r["outcome"] for r in current.values())),
            "resources": {"before_gib": run["resources"]["available_before_bytes"] / v.GIB,
                "minimum_available_gib": min(s["host_available_bytes"] for s in samples) / v.GIB,
                "peak_private_gib": max(s["tree_private_bytes"] for s in samples) / v.GIB,
                "max_sample_gap_seconds": max(b["elapsed_seconds"] - a["elapsed_seconds"] for a, b in zip(samples, samples[1:]))}})
        proof.extend([v.file_record(path), memory_log, v.file_record(path.with_suffix(".process.log"))])
    clean = stable and all(not r["new_regression_ids"] and r["operating_after"]["W"] == 0 and
                           r["outcomes"] == {"ok": 408} for r in comparisons)
    return {"status": "REGRESSION_OK" if clean else "REGRESSION_REVIEW_REQUIRED", "final_evaluation": "NOT_EVALUATED",
            "scope": "known_synthetic_regression_only", "final_adoption_eligible": False,
            "freeze_sha256": freeze_hash, "unique_cases": 408, "execution_count": 1224,
            "repeats_stable": stable, "comparison": comparisons, "evidence": proof, "audited_at": v.stamp()}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    for option in ("destination", "cases", "baseline", "reference-freeze", "environment", "rules"):
        prep.add_argument("--" + option, required=True, type=Path)
    check = commands.add_parser("audit")
    for option in ("workspace", "runs", "output"):
        check.add_argument("--" + option, required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        if args.command == "prepare":
            report = prepare(args.destination.resolve(), args.cases.resolve(), args.baseline.resolve(),
                             args.reference_freeze.resolve(), args.environment.resolve(), args.rules.resolve())
        else:
            v.require(not args.output.exists(), "audit output already exists")
            report = audit(args.workspace.resolve(), args.runs.resolve())
            v.write_json(args.output, report)
        print(__import__("json").dumps({k: value for k, value in report.items() if k not in ("comparison", "evidence")}, ensure_ascii=False, indent=2))
        return 0 if report["status"] in ("REGRESSION_OK", "REGRESSION_PREPARED") else 3
    except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as exc:
        report = {"status": "WAIT", "final_evaluation": "NOT_EVALUATED", "reasons": [str(exc)]}
        if args.command == "audit" and not args.output.exists():
            v.write_json(args.output, report)
        print(__import__("json").dumps(report, ensure_ascii=False, indent=2))
        return 2


if __name__ == "__main__":
    sys.exit(main())
