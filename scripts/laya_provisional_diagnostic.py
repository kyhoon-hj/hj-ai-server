"""Prepare/audit explicitly authorized single-AI provisional development labels."""
import argparse
import collections
import json
from pathlib import Path
import shutil
import sys

import laya_validation as v
import laya_prepare_parking_review as p
import laya_provisional_runner as runner
import laya_regression as regression

ROOT = Path(__file__).resolve().parents[1]


def prepare(source, annotations, destination, environment, reference_path):
    v.require(not destination.exists(), "diagnostic destination exists")
    for name, record in v.read_json(source / "private/immutable-manifest.json")["files"].items():
        v.require(v.digest(source / name) == record["sha256"], "source input changed")
    collection = v.rows(source / "development/collection.csv", v.COLLECTION)
    v.require(len(collection) == 200 and len(v.indexed(collection, "source")) == 200, "need same 200 source queries")
    labels = {}
    for path in annotations:
        data = v.read_json(path)
        v.require(data["annotator"] == "Codex_single_AI_not_independent_human", "provisional AI annotator required")
        for row in data["rows"]:
            v.require(len(row) == 5 and type(row[0]) is int and row[0] not in labels, "invalid/duplicate annotation index")
            labels[row[0]] = row
    v.require(set(labels) == set(range(1, 201)), "annotations must cover every source row exactly once")
    policy = v.read_json(source / "label-policy.json")
    cases = []
    for n, row in enumerate(collection, 1):
        _, expected, intent, rationale, alternatives = labels[n]
        v.require(expected in v.CATEGORIES and intent in policy["parking_intents"] and rationale.strip(), "invalid provisional label")
        v.require(isinstance(alternatives, list) and len(set(alternatives)) == len(alternatives)
            and all(x in v.CATEGORIES and x != expected for x in alternatives), "invalid alternatives")
        cases.append({"id": row["id"], "query": row["query"], "expected": expected, "parking_intent": intent,
            "rationale": rationale, "ambiguous": bool(alternatives), "alternative_expected": alternatives,
            "query_sha256": p.query_hash(row["query"]), "label_origin": "single_AI_provisional_not_human_gold"})
    v.require(len({v.normalized(c["query"]) for c in cases}) == 200, "duplicate development text")
    reference = v.read_json(reference_path)
    for name, digest in reference["sha256"].items():
        v.require(v.digest(ROOT / name) == digest, "historical V11 file changed")
    private, public = destination / "private", destination / "public"
    private.mkdir(parents=True)
    public.mkdir()
    v.write_json(private / "gold-provisional.json", {"scope": runner.SCOPE, "human_independent_gold": False,
        "human_privacy_approved": 0, "user_authorized_provisional_diagnosis": True, "cases": cases,
        "final_adoption_eligible": False, "created_at": v.stamp()})
    v.write_json(private / "authorization.json", {"instruction": "별도 검수자가 없으니 네가 200개를 검토해 개발용 임시 정답을 만들고 Laya만 3회 진단해줘. 사람 독립 검수와 구분하고 최종 도입 합격으로 처리하지 말아줘.",
        "scope": runner.SCOPE, "human_review_gate_bypassed": False, "human_fields_unchanged": True,
        "jev_allowed": False, "final_adoption_eligible": False})
    for folder in (private / "inputs", public / "inputs"):
        v.write_json(folder / "development.json", {"cases": [{"id": c["id"], "query": c["query"]} for c in cases]})
    paths = {"runner": ROOT / "scripts/laya_provisional_runner.py", "core_runner": ROOT / "scripts/laya_blind_runner.py",
        "rules": ROOT / "tmp/laya_inquiry_rules.py", "thresholds": ROOT / "scripts/laya_blind_policy_v11.json",
        "environment": environment, "validation_tool": ROOT / "scripts/laya_validation.py"}
    artifacts = {key: v.file_record(path) for key, path in paths.items()}
    v.write_json(private / "prepared.json", {"files": [v.file_record(path) for path in sorted(private.rglob('*')) if path.is_file()],
        "source_collection": v.file_record(source / "development/collection.csv"),
        "annotations": [v.file_record(path) for path in annotations], "label_policy": v.file_record(source / "label-policy.json"),
        "label_guide": v.file_record(source / "REVIEW_GUIDE.md")})
    frozen = {"stage": runner.STAGE, "scope": runner.SCOPE, "human_independent_gold": False, "final_adoption_eligible": False,
        "frozen_at": v.stamp(), "candidate": {"version": "V11-parking-AI-provisional-dev-v1",
        "model_digest": reference["modelDigest"], "execution": runner.core.EXECUTION}, "artifacts": artifacts,
        "tool": v.file_record(Path(v.__file__)), "diagnostic_tool": v.file_record(Path(__file__)),
        "prepared": v.file_record(private / "prepared.json"), "reference_files": [v.file_record(ROOT / name) for name in reference["sha256"]]}
    v.write_json(private / "freeze.json", frozen)
    ticket = {"version": "laya-provisional-v1", "stage": runner.STAGE, "scope": runner.SCOPE,
        "final_adoption_eligible": False, "human_independent_gold": False, "frozen_at": frozen["frozen_at"],
        "freeze_sha256": v.digest(private / "freeze.json"), "candidate_version": frozen["candidate"]["version"],
        "model_digest": reference["modelDigest"], "execution": runner.core.EXECUTION, "artifacts": dict(artifacts),
        "inputs": {"development": v.digest(public / "inputs/development.json")}}
    for key in ("rules", "thresholds", "environment"):
        target = public / "artifacts" / (key + paths[key].suffix)
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(paths[key], target)
        ticket["artifacts"][key] = v.file_record(target)
    v.write_json(public / "execution-ticket.json", ticket)
    return {"status": "PROVISIONAL_DEVELOPMENT_PREPARED", "cases": 200,
        "ambiguous": sum(c["ambiguous"] for c in cases), "labels": dict(collections.Counter(c["expected"] for c in cases)),
        "freeze_sha256": ticket["freeze_sha256"], "human_independent_gold": False, "final_adoption_eligible": False}


def audit(workspace, runs):
    frozen = v.read_json(workspace / "private/freeze.json")
    v.require(frozen["stage"] == runner.STAGE and frozen["scope"] == runner.SCOPE
        and frozen["human_independent_gold"] is False and frozen["final_adoption_eligible"] is False, "not provisional development")
    for record in [frozen["tool"], frozen["diagnostic_tool"], frozen["prepared"], *frozen["artifacts"].values(), *frozen["reference_files"]]:
        v.check_record(record)
    prepared = v.read_json(workspace / "private/prepared.json")
    for record in [*prepared["files"], prepared["source_collection"], prepared["label_policy"], prepared["label_guide"], *prepared["annotations"]]:
        v.check_record(record)
    gold = v.read_json(workspace / "private/gold-provisional.json")
    v.require(gold["human_independent_gold"] is False and gold["final_adoption_eligible"] is False, "provisional labels missing")
    cases = gold["cases"]
    v.require(len(cases) == 200 and all(c["label_origin"] == "single_AI_provisional_not_human_gold" for c in cases), "wrong gold origin/size")
    ticket = runner.load_ticket(workspace / "public/execution-ticket.json")
    freeze_hash = v.digest(workspace / "private/freeze.json")
    comparisons, signatures, evidence = [], [], []
    for repeat in (1, 2, 3):
        path = runs / f"development-{repeat}.json"
        report = v.read_json(path)
        report["_directory"] = str(path.parent)
        results, memory_record = v.validate_run(report, frozen, "development", cases, repeat, freeze_hash)
        resources = report["resources"]
        v.require(resources["input_sha256"] == ticket["inputs"]["development"] == v.digest(workspace / "private/inputs/development.json"), "input proof mismatch")
        v.require(resources["pipeline_sha256"] == runner.core.pipeline_hash(ticket["artifacts"]), "pipeline proof mismatch")
        config = v.read_json(ticket["artifacts"]["environment"]["path"])
        v.require(resources["runtime"] == {"version": config["runtime_version"], "model_digest": ticket["model_digest"]}, "runtime proof mismatch")
        samples = resources["samples"]
        logged = [json.loads(line) for line in Path(memory_record["path"]).read_text(encoding="utf-8").splitlines()]
        v.require(logged == samples, "memory log does not match result")
        signatures.append({key: (row["predicted"], row["applied"]) for key, row in results.items()})
        metrics = v.metrics(cases, results)
        by_group = lambda predicate: v.metrics([c for c in cases if predicate(c)], results)
        comparisons.append({"repeat": repeat, "operating": metrics, "legacy": regression.legacy_metrics(cases, results),
            "clear_labels": by_group(lambda c: not c["ambiguous"]), "ambiguous_labels": by_group(lambda c: c["ambiguous"]),
            "by_category": {category: by_group(lambda c: c["expected"] == category) for category in v.CATEGORIES},
            "by_source": {source: by_group(lambda c: results[c["id"]]["source"] == source) for source in ("rule", "laya", "fallback")},
            "outcomes": dict(collections.Counter(row["outcome"] for row in results.values())),
            "errors": [{"id": c["id"], "expected_provisional": c["expected"], "predicted": results[c["id"]]["predicted"],
                "applied": results[c["id"]]["applied"], "source": results[c["id"]]["source"], "ambiguous_label": c["ambiguous"],
                "matches_preregistered_alternative": results[c["id"]]["predicted"] in c["alternative_expected"]}
                for c in cases if results[c["id"]]["predicted"] != c["expected"]],
            "resources": {"started_at": report["started_at"], "ended_at": report["ended_at"],
                "before_gib": resources["available_before_bytes"] / v.GIB,
                "minimum_available_gib": min(s["host_available_bytes"] for s in samples) / v.GIB,
                "peak_private_gib": max(s["tree_private_bytes"] for s in samples) / v.GIB,
                "max_sample_gap_seconds": max(b["elapsed_seconds"]-a["elapsed_seconds"] for a,b in zip(samples,samples[1:]))}})
        evidence.extend([v.file_record(path), memory_record, v.file_record(path.with_suffix('.process.log'))])
    stable = signatures[0] == signatures[1] == signatures[2]
    metrics = [row["operating"] for row in comparisons]
    investment = ("CURRENT_CANDIDATE_NOT_READY_FOR_AUTOMATIC_CLASSIFICATION" if any(m["auto_rate"] < .5 or
        (m["auto_error_rate"] is not None and m["auto_error_rate"] > .01) for m in metrics) else
        "WORTH_INDEPENDENT_EVALUATION" if all(m["W"] == 0 and m["auto_rate"] >= .6 for m in metrics) and stable else "REVIEW_COST_AND_ALTERNATIVES")
    return {"status": "PROVISIONAL_DIAGNOSTIC_COMPLETE", "scope": runner.SCOPE, "unique_cases": 200, "execution_count": 600,
        "human_independent_gold": False, "human_privacy_approved": 0, "final_evaluation": "NOT_EVALUATED",
        "final_adoption_eligible": False, "jev_calls": 0, "repeats_stable": stable,
        "changed_between_repeats": [c["id"] for c in cases if len({s[c["id"]] for s in signatures}) > 1],
        "provisional_investment_signal": investment, "label_counts": dict(collections.Counter(c["expected"] for c in cases)),
        "ambiguous_label_count": sum(c["ambiguous"] for c in cases), "comparison": comparisons,
        "confidence_calibration_measured": False, "evidence": evidence, "freeze_sha256": freeze_hash, "audited_at": v.stamp()}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    for name in ("source", "destination", "environment", "reference"):
        prep.add_argument("--"+name, type=Path, required=True)
    prep.add_argument("--annotations", nargs='+', type=Path, required=True)
    check = commands.add_parser("audit")
    for name in ("workspace", "runs", "output"):
        check.add_argument("--"+name, type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "prepare":
            result = prepare(args.source.resolve(), [p.resolve() for p in args.annotations], args.destination.resolve(), args.environment.resolve(), args.reference.resolve())
        else:
            v.require(not args.output.exists(), "audit output exists")
            result = audit(args.workspace.resolve(), args.runs.resolve())
            v.write_json(args.output, result)
        print(json.dumps({k: value for k,value in result.items() if k not in ("comparison","evidence")}, ensure_ascii=False, indent=2))
        return 0
    except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as exc:
        print(json.dumps({"status":"WAIT", "error_type":type(exc).__name__, "final_adoption_eligible":False}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
