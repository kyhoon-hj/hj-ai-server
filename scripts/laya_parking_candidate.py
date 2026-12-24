"""Freeze a parking candidate against unchanged AI gold; compare development runs."""
import argparse
import json
from pathlib import Path
import shutil
import socket
import sys

import laya_provisional_diagnostic as diagnostic
import laya_provisional_runner as runner
import laya_review_gate as human_gate
import laya_validation as v

ROOT = Path(__file__).resolve().parents[1]
VERSION = "parking-domain-v1-AI-provisional-development"


def prepare(baseline, destination):
    v.require(not destination.exists(), "candidate destination exists")
    previous = diagnostic.audit(baseline, baseline / "runs")
    old = v.read_json(baseline / "private/freeze.json")
    previous_prepared = v.read_json(baseline / "private/prepared.json")
    policy = v.read_json(ROOT / "scripts/laya_parking_policy_v1.json")
    old_policy = v.read_json(old["artifacts"]["thresholds"]["path"])
    v.require(all(policy[key] == old_policy[key] == .7 for key in ("confidence_min", "selected_probability_min")), "threshold changed")
    v.require(previous["unique_cases"] == 200 and not previous["human_independent_gold"], "wrong baseline")
    private, public = destination / "private", destination / "public"
    (private / "inputs").mkdir(parents=True)
    (public / "inputs").mkdir(parents=True)
    for name in ("gold-provisional.json", "inputs/development.json"):
        shutil.copyfile(baseline / "private" / name, private / name)
    shutil.copyfile(baseline / "public/inputs/development.json", public / "inputs/development.json")
    v.write_json(private / "authorization.json", {
        "instruction": "주차 문의에 맞게 분류 프롬프트와 규칙을 개선하고, 임시 정답은 고정한 채 같은 200개로 Laya만 3회 재진단해줘. 메모리 보호 기준은 유지하고 개선 전후 결과를 인계 문서에 반영하되 최종 도입 합격으로 처리하지 말아줘.",
        "scope":runner.SCOPE, "human_fields_unchanged":True, "jev_allowed":False,
        "development_data_reused_for_improvement":True, "final_adoption_eligible":False})
    baseline_records = [v.file_record(path) for path in sorted(baseline.rglob("*")) if path.is_file()]
    v.write_json(private / "comparison-contract.json", {
        "baseline":str(baseline), "baseline_files":baseline_records,
        "gold":v.file_record(baseline / "private/gold-provisional.json"),
        "input":v.file_record(baseline / "public/inputs/development.json"),
        "human_readiness_snapshot":v.file_record(ROOT / "work/laya-validation/parking-development-20261023-v4/readiness-snapshot.json"),
        "metrics_definition_unchanged":True, "thresholds_unchanged":True,
        "development_only":True, "final_adoption_eligible":False})
    artifacts = dict(old["artifacts"])
    artifacts["rules"] = v.file_record(ROOT / "scripts/laya_parking_rules_v1.py")
    artifacts["thresholds"] = v.file_record(ROOT / "scripts/laya_parking_policy_v1.json")
    prepared = {**previous_prepared, "files":[v.file_record(path) for path in sorted(private.rglob("*")) if path.is_file()]}
    v.write_json(private / "prepared.json", prepared)
    frozen = {**old, "frozen_at":v.stamp(), "artifacts":artifacts,
        "candidate":{**old["candidate"], "version":VERSION}, "prepared":v.file_record(private / "prepared.json"),
        "reference_files":[*old["reference_files"], v.file_record(Path(__file__)), *baseline_records]}
    v.write_json(private / "freeze.json", frozen)
    ticket = {"version":"laya-provisional-v1", "stage":runner.STAGE, "scope":runner.SCOPE,
        "final_adoption_eligible":False, "human_independent_gold":False, "frozen_at":frozen["frozen_at"],
        "freeze_sha256":v.digest(private / "freeze.json"), "candidate_version":VERSION,
        "model_digest":frozen["candidate"]["model_digest"], "execution":runner.core.EXECUTION,
        "artifacts":dict(artifacts), "inputs":{"development":v.digest(public / "inputs/development.json")}}
    for key in ("rules", "thresholds", "environment"):
        original = Path(artifacts[key]["path"])
        target = public / "artifacts" / (key + original.suffix)
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(original, target)
        ticket["artifacts"][key] = v.file_record(target)
    v.write_json(public / "execution-ticket.json", ticket)
    v.require(v.digest(private / "gold-provisional.json") == v.digest(baseline / "private/gold-provisional.json"), "gold copy changed")
    v.require(ticket["inputs"]["development"] == v.digest(baseline / "public/inputs/development.json"), "input copy changed")
    runner.load_ticket(public / "execution-ticket.json")
    return {"status":"PARKING_CANDIDATE_FROZEN", "cases":200, "gold_unchanged":True,
        "input_unchanged":True, "freeze_sha256":ticket["freeze_sha256"], "candidate_version":VERSION,
        "human_independent_gold":False, "final_adoption_eligible":False}


def compare(workspace):
    for name in ("diagnostic-report.json", "comparison.json", "human-readiness-after.json", "error-review.json"):
        v.require(not (workspace / name).exists(), "comparison output exists")
    contract = v.read_json(workspace / "private/comparison-contract.json")
    for record in [*contract["baseline_files"], contract["human_readiness_snapshot"]]:
        v.check_record(record)
    baseline = Path(contract["baseline"])
    v.require(v.digest(workspace / "private/gold-provisional.json") == contract["gold"]["sha256"], "gold changed")
    v.require(v.digest(workspace / "public/inputs/development.json") == contract["input"]["sha256"], "input changed")
    before = v.read_json(baseline / "diagnostic-report.json")
    after = diagnostic.audit(workspace, workspace / "runs")
    human = human_gate.check(ROOT / "work/laya-validation/parking-development-20261023-v4")[0]
    v.require(human["status"] == "WAIT_REVIEW" and all(human[key] == 0 for key in (
        "privacy_approved", "review_a_complete", "review_b_complete", "classification_gold_complete", "answerability_complete")), "human fields changed")
    snapshot = v.read_json(contract["human_readiness_snapshot"]["path"])
    for record in snapshot["files"].values():
        v.check_record(record)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 11436))
    fields = ("N", "correct", "accuracy", "A", "W", "B", "auto_error_rate", "auto_rate", "hold_rate", "correct_auto_rate")
    rows = []
    for a, b in zip(before["comparison"], after["comparison"]):
        n = a["repeat"]
        old_results = v.indexed(v.read_json(baseline / f"runs/development-{n}.json")["results"], "old")
        new_run = v.read_json(workspace / f"runs/development-{n}.json")
        new_results = v.indexed(new_run["results"], "new")
        v.require(new_run["resources"]["samples"][-1]["tree_private_bytes"] == 0, "owned job cleanup incomplete")
        cases = v.read_json(workspace / "private/gold-provisional.json")["cases"]
        fixed = [c["id"] for c in cases if old_results[c["id"]]["predicted"] != c["expected"] == new_results[c["id"]]["predicted"]]
        regressed = [c["id"] for c in cases if old_results[c["id"]]["predicted"] == c["expected"] != new_results[c["id"]]["predicted"]]
        wrong = lambda c, results: results[c["id"]]["applied"] and results[c["id"]]["predicted"] not in (c["expected"], "other")
        rows.append({"repeat":n, "before":{key:a["operating"][key] for key in fields},
            "after":{key:b["operating"][key] for key in fields},
            "delta":{key:b["operating"][key]-a["operating"][key] for key in ("correct", "A", "W", "B")},
            "accuracy_fixed_ids":fixed, "accuracy_regressed_ids":regressed,
            "wrong_auto_resolved_ids":[c["id"] for c in cases if wrong(c,old_results) and not wrong(c,new_results)],
            "new_wrong_auto_ids":[c["id"] for c in cases if not wrong(c,old_results) and wrong(c,new_results)]})
    errors = []
    gold = {c["id"]:c for c in v.read_json(workspace / "private/gold-provisional.json")["cases"]}
    for run in after["comparison"]:
        for error in run["errors"]:
            c = gold[error["id"]]
            errors.append({"repeat":run["repeat"], **error, "query":c["query"],
                "provisional_rationale":c["rationale"], "preregistered_alternatives":c["alternative_expected"]})
    result = {"status":"PROVISIONAL_BEFORE_AFTER_COMPLETE", "candidate_version":VERSION,
        "unique_cases":200, "execution_count":600, "repeats_stable":after["repeats_stable"],
        "gold_unchanged":True, "input_unchanged":True, "baseline_all_files_preserved":True,
        "development_data_reused_for_improvement":True, "jev_calls":0, "human_independent_gold":False,
        "human_privacy_approved":0, "human_gold_complete":0, "final_evaluation":"NOT_EVALUATED",
        "final_adoption_eligible":False, "dedicated_port_free":True, "owned_job_cleanup_complete":True,
        "comparison":rows, "freeze_sha256":after["freeze_sha256"], "created_at":v.stamp()}
    v.write_json(workspace / "diagnostic-report.json", after)
    v.write_json(workspace / "human-readiness-after.json", human)
    v.write_json(workspace / "error-review.json", {"scope":runner.SCOPE,"final_adoption_eligible":False,"errors":errors})
    v.write_json(workspace / "comparison.json", result)
    return {key:value for key,value in result.items() if key != "comparison"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    prep.add_argument("--baseline", type=Path, required=True)
    prep.add_argument("--destination", type=Path, required=True)
    check = commands.add_parser("compare")
    check.add_argument("--workspace", type=Path, required=True)
    args = parser.parse_args()
    try:
        result = prepare(args.baseline.resolve(), args.destination.resolve()) if args.command == "prepare" else compare(args.workspace.resolve())
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as exc:
        print(json.dumps({"status":"WAIT", "error_type":type(exc).__name__, "final_adoption_eligible":False}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
