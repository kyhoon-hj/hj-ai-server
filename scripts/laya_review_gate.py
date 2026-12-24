"""Validate actual human parking reviews; never infer labels or approvals."""
import argparse
import collections
from pathlib import Path
import sys
import json

import laya_prepare_parking_review as p
v = p.v
REVIEW = ("id", "query", *p.REVIEW[1:], "reviewer_kind")
PRIVACY = ("id", "query", *p.PRIVACY[1:], "reviewer_kind", "required_checks")
ADJUDICATION = ("id", "reviewer_id", "expected", "parking_intent", "answerability", "policy_evidence", "rationale", "reviewed_at", "query_sha256", "reviewer_kind")


def human(row):
    identifier = row["reviewer_id"].strip()
    if not identifier or identifier.casefold() in {"ai", "codex", "chatgpt", "assistant", "llm", "model"} or row["reviewer_kind"] != "human":
        return False
    try:
        v.timestamp(row["reviewed_at"])
    except ValueError:
        return False
    return True


def check(workspace):
    immutable = v.read_json(workspace / "private/immutable-manifest.json")
    v.require({"development/collection.csv", "label-policy.json", "REVIEW_GUIDE.md", "private/split-registry.jsonl"} <= set(immutable["files"]), "incomplete immutable manifest")
    for name, record in immutable["files"].items():
        v.require((workspace / name).resolve().is_relative_to(workspace.resolve()), "immutable path outside workspace")
        v.require(v.digest(workspace / name) == record["sha256"], "immutable review input changed")
    collection = v.rows(workspace / "development/collection.csv", v.COLLECTION)
    v.require(len(collection) == 200, "exactly 200 development cases required")
    cases = v.indexed(collection, "cases")
    ledger = [json.loads(line) for line in (workspace / "private/split-registry.jsonl").read_text(encoding="utf-8").splitlines()]
    events = {"evt-" + row["event"][:24]: row for row in ledger}
    v.require(all(row["event_id"] in events and events[row["event_id"]]["assignment"] == "development_blocked"
        and events[row["event_id"]]["group_id"] == row["group_id"] for row in collection), "development isolation mismatch")
    policy = v.read_json(workspace / "label-policy.json")
    privacy = v.indexed(v.rows(workspace / "privacy/workbench.csv", PRIVACY), "privacy")
    reviews = [v.indexed(v.rows(workspace / f"reviewer-{role}/workbench.csv", REVIEW), role) for role in ("a", "b")]
    adjudications = v.indexed(v.rows(workspace / "private/adjudications.csv", ADJUDICATION), "adjudications")
    v.require(all(set(rows) == set(cases) for rows in (privacy, *reviews)), "review id coverage mismatch")
    v.require(set(adjudications) <= set(cases), "unknown adjudication id")
    issues, counts, gold = [], collections.Counter(), []
    for identifier, case in cases.items():
        expected_hash = p.query_hash(case["query"])
        for rows in (privacy, *reviews):
            v.require(rows[identifier]["query"] == case["query"] and rows[identifier]["query_sha256"] == expected_hash,
                      "review query or hash changed")
        pr = privacy[identifier]
        privacy_ok = human(pr) and pr["status"] == "approved" and pr["identity_safe"] == "true" and pr["intent_preserved"] == "true"
        counts["privacy_approved"] += privacy_ok
        if not privacy_ok:
            issues.append({"id": identifier, "reason": "human_privacy_review_pending"})
        a, b = (rows[identifier] for rows in reviews)
        valid = []
        for role, row in zip(("a", "b"), (a, b)):
            complete = (human(row) and row["blind"] == "true" and row["expected"] in v.CATEGORIES
                and row["parking_intent"] in policy["parking_intents"] and bool(row["rationale"].strip())
                and row["policy_id"] == policy["policy_id"])
            valid.append(complete)
            counts[f"review_{role}_complete"] += complete
        if not all(valid):
            issues.append({"id": identifier, "reason": "independent_classification_review_pending"})
            continue
        if a["reviewer_id"].strip() == b["reviewer_id"].strip():
            issues.append({"id": identifier, "reason": "same_reviewer_for_a_and_b"})
            continue
        selected = a
        disagreement = any(a[field] != b[field] for field in ("expected", "parking_intent"))
        adj = adjudications.get(identifier)
        adj_ok = (adj is not None and human(adj) and adj["query_sha256"] == expected_hash
            and adj["reviewer_id"].strip() not in {a["reviewer_id"].strip(), b["reviewer_id"].strip()}
            and adj["expected"] in v.CATEGORIES and adj["parking_intent"] in policy["parking_intents"]
            and bool(adj["rationale"].strip()))
        if disagreement:
            counts["classification_disagreements"] += 1
            if not adj_ok:
                issues.append({"id": identifier, "reason": "third_reviewer_adjudication_required"})
                continue
            selected = adj
            counts["classification_adjudicated"] += 1
        counts["classification_gold_complete"] += 1
        def answer_complete(row):
            return row["answerability"] in policy["answerability"] and (row["answerability"] != "verified_faq" or bool(row["policy_evidence"].strip()))
        answer_ready = (answer_complete(a) and answer_complete(b)
            and a["answerability"] == b["answerability"] and a["policy_evidence"] == b["policy_evidence"])
        if not answer_ready and adj_ok and answer_complete(adj):
            answer_ready = True
        counts["answerability_complete"] += answer_ready
        gold.append({"id": identifier, "expected": selected["expected"], "parking_intent": selected["parking_intent"],
            "query_sha256": expected_hash, "query": case["query"]})
    ready = counts["privacy_approved"] == 200 and counts["classification_gold_complete"] == 200
    result = {"status": "CLASSIFICATION_GOLD_READY" if ready else "WAIT_REVIEW", "cases": 200,
        **{key: counts[key] for key in ("privacy_approved", "review_a_complete", "review_b_complete", "classification_gold_complete",
            "classification_disagreements", "classification_adjudicated", "answerability_complete")},
        "classification_ready": ready, "all_review_complete": ready and counts["answerability_complete"] == 200,
        "answerability_pending": 200 - counts["answerability_complete"], "issues": issues,
        "checks_human_attestations_not_identity_or_os_custody": True,
        "scope": "development_only", "model_executed": False, "jev_calls": 0,
        "final_adoption_eligible": False, "created_at": v.stamp()}
    return result, gold, collection, reviews, privacy, adjudications


def seal(workspace, destination, checked):
    result, gold, collection, reviews, privacy, adjudications = checked
    v.require(result["classification_ready"], "human reviews incomplete; no gold may be sealed")
    v.require(not destination.exists(), "seal destination already exists")
    destination.mkdir(parents=True)
    v.write_json(destination / "private/gold-classification.json", {"scope": "development_only", "cases": gold,
        "answerability_pending": result["answerability_pending"], "final_adoption_eligible": False})
    for role, rows in zip(("a", "b"), reviews):
        p.c.csv_file(destination / f"private/review-{role}.csv", v.REVIEWS,
            [{key: row[key] for key in v.REVIEWS} for row in rows.values()])
    p.c.csv_file(destination / "private/adjudications.csv", v.ADJUDICATION,
        [{key: row[key] for key in v.ADJUDICATION} for row in adjudications.values()])
    p.c.csv_file(destination / "private/collection.csv", v.COLLECTION,
        [{**row, "pii_reviewer": privacy[row["id"]]["reviewer_id"], "pii_reviewed_at": privacy[row["id"]]["reviewed_at"]} for row in collection])
    v.write_json(destination / "public/development-input.json", {"split": "development", "cases": [
        {"id": row["id"], "query": row["query"]} for row in gold]})
    # Preserve the full original reviews and immutable input fingerprints.
    import shutil
    for name in ("reviewer-a/workbench.csv", "reviewer-b/workbench.csv", "privacy/workbench.csv", "private/adjudications.csv", "private/immutable-manifest.json"):
        target = destination / "private/review-sources" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(workspace / name, target)
    v.write_json(destination / "private/completion.json", result)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--seal-to", type=Path)
    args = parser.parse_args(argv)
    try:
        v.require(not args.output.exists(), "report output already exists")
        checked = check(args.workspace)
        if args.seal_to:
            seal(args.workspace, args.seal_to, checked)
        v.write_json(args.output, checked[0])
        print(json.dumps({k: value for k, value in checked[0].items() if k != "issues"}, ensure_ascii=False, indent=2))
        return 0 if checked[0]["classification_ready"] else 2
    except (ValueError, OSError, KeyError, TypeError) as exc:
        print(json.dumps({"status": "WAIT_REVIEW", "error_type": type(exc).__name__}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
