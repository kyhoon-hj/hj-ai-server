"""Offline Laya §17 campaign preparation and evidence evaluation (stdlib only).

No inference, network calls, deployment, or process termination is performed here.
See docs/laya-validation/README.md for the evidence contract and custody limits.
"""
from __future__ import annotations

import argparse
import collections
import csv
import datetime as dt
import hashlib
import json
import math
from pathlib import Path
import shutil
import sys
import unicodedata

CATEGORIES = ("product", "refund_exchange", "shipping_order", "billing_payment",
              "technical_support", "store_info", "complaint", "other")
RISKS = ("negation_withdrawal", "completed_background", "compound_ambiguous",
         "refund_payment_complaint_boundary")
SIZES = {"development": 200, "representative": 1000, "risk": 400,
         "regression": 408, "shadow": 1000}
GIB = 1024 ** 3
PROTOCOL = {
    "version": "laya-section17-v1.0", "sizes": SIZES, "offline_repeats": 3,
    "minimum_auto": 600, "maximum_wrong": 0, "upper95_limit": .005,
    "auto_rate_min": .6, "hold_rate_max": .4,
    "stop_error_rate_above": .01, "stop_auto_rate_below": .5,
    "start_available_bytes": 5 * GIB, "minimum_available_bytes": 3 * GIB,
    "maximum_private_bytes": 6 * GIB, "sample_interval_max_seconds": .5,
    "shadow_days_min": 7, "shadow_days_max": 14,
    "shadow_p95_ms_max": 1000, "shadow_timeout_rate_max": .001,
}
COLLECTION = ("id", "split", "query", "source", "app_id", "collected_at",
              "event_id", "group_id", "risk_tag", "pii_reviewer", "pii_reviewed_at")
REVIEWS = ("id", "reviewer_id", "expected", "rationale", "reviewed_at", "blind")
ADJUDICATION = ("id", "reviewer_id", "expected", "rationale", "reviewed_at")
EXCLUSIONS = ("source_event_id", "reason", "reviewer_id", "reviewed_at")
ATTESTATIONS = ("privacy", "blind_custody", "representative_sampling",
                "near_duplicate_review", "independent_domain_review")
ARTIFACTS = ("model_manifest", "rules", "preprocessing", "postprocessing",
             "thresholds", "fallback", "runner", "environment", "label_policy")
OUTCOMES = {"PASS_OFFLINE": 0, "RECOMMEND_LIMITED_ADOPTION": 0,
            "WAIT": 2, "REVIEW_REQUIRED": 3, "STOP": 4}


class EvidenceError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise EvidenceError(message)


def stamp():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def timestamp(value):
    require(isinstance(value, str), "timestamp must be an ISO string")
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise EvidenceError(f"invalid timestamp: {value}") from exc
    require(parsed.tzinfo is not None, "timestamps must include timezone")
    return parsed


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def canonical_hash(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     allow_nan=False).encode()).hexdigest()


def read_json(path):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, f"duplicate JSON key: {key}")
            result[key] = value
        return result
    def bad_number(value):
        raise EvidenceError(f"nonfinite JSON number: {value}")
    return json.loads(Path(path).read_text(encoding="utf-8-sig"),
                      object_pairs_hook=unique, parse_constant=bad_number)


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    # Exclusive creation: never silently replace frozen data or evidence.
    with path.open("x", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")


def rows(path, fields):
    with Path(path).open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        require(tuple(reader.fieldnames or ()) == fields, f"unexpected CSV columns: {path}")
        result = list(reader)
    require(all(None not in row and all(v is not None for v in row.values()) for row in result),
            f"malformed CSV row: {path}")
    return result


def indexed(items, label):
    result = {}
    for item in items:
        key = item.get("id")
        require(isinstance(key, str) and key.strip() == key and key, f"invalid id: {label}")
        require(key not in result, f"duplicate id {key}: {label}")
        result[key] = item
    return result


def normalized(query):
    return "".join(unicodedata.normalize("NFKC", query).casefold().split())


def file_record(path):
    path = Path(path).resolve()
    require(path.is_file(), f"missing evidence file: {path}")
    return {"path": str(path), "sha256": digest(path)}


def check_record(record):
    require(digest(record["path"]) == record["sha256"], f"hash changed: {record['path']}")


def resolve(root, path):
    return (root / path).resolve()


def init_campaign(root):
    require(not root.exists(), f"campaign already exists: {root}")
    root.mkdir(parents=True)
    for filename, fields in (("collection.csv", COLLECTION), ("review-a.csv", REVIEWS),
                             ("review-b.csv", REVIEWS), ("adjudications.csv", ADJUDICATION),
                             ("exclusions.csv", EXCLUSIONS)):
        with (root / filename).open("x", encoding="utf-8-sig", newline="") as stream:
            csv.writer(stream).writerow(fields)
    write_json(root / "candidate.json", {
        "version": "", "model_digest": "", "app_id": "",
        "artifacts": {name: "" for name in ARTIFACTS},
        "execution": {"cpu_threads": 2, "priority": "below_normal", "device": "cpu"},
    })
    for stage in ("offline", "shadow"):
        write_json(root / f"{stage}-attestations.json", {
            "stage": stage, "app_id": "", "collection_start": "", "collection_end": "",
            "sampling_registered_at": "", "sampling_method": "", "population_reference": "",
            "claims": {name: {"reviewer_id": "", "reviewed_at": "", "evidence": ""}
                       for name in ATTESTATIONS},
        })
    for directory in ("evidence", "runs", "reports"):
        (root / directory).mkdir()
    write_json(root / "protocol.json", PROTOCOL)
    templates = Path(__file__).resolve().parents[1] / "docs" / "laya-validation" / "templates"
    if templates.is_dir():
        for path in templates.glob("*.json"):
            shutil.copyfile(path, root / "runs" / path.name)
    return {"status": "WAIT", "reasons": ["forms initialized; real data and independent reviews required"],
            "campaign": str(root)}


def validate_cases(cases, stage):
    indexed(cases, "gold")
    counts = collections.Counter(c["split"] for c in cases)
    expected = {k: SIZES[k] for k in (("development", "representative", "risk", "regression")
                                     if stage == "offline" else ("shadow",))}
    require(dict(counts) == expected, f"set sizes must be {expected}; got {dict(counts)}")
    seen_queries, seen_events, seen_groups = {}, {}, {}
    for c in cases:
        require(c["expected"] in CATEGORIES, f"invalid gold category: {c['id']}")
        require(isinstance(c["query"], str) and c["query"].strip(), f"empty query: {c['id']}")
        key = normalized(c["query"])
        require(key not in seen_queries, f"duplicate normalized query: {c['id']}")
        seen_queries[key] = c["id"]
        for field, seen in (("event_id", seen_events), ("group_id", seen_groups)):
            value = c[field]
            require(value, f"missing {field}: {c['id']}")
            require(value not in seen or seen[value] == c["split"],
                    f"cross-set {field} leakage: {c['id']}")
            # Representative/shadow must have independent event AND template/group units.
            require(not (value in seen and c["split"] in ("representative", "shadow")),
                    f"dependent representative unit: {c['id']} ({field})")
            seen[value] = c["split"]
        if c["split"] in ("development", "representative", "shadow"):
            require(c["source"] == "real", f"real inquiries required: {c['id']}")
        elif c["split"] == "risk":
            require(c["source"] in ("real", "expert"), f"invalid risk source: {c['id']}")
            require(c["risk_tag"] in RISKS, f"invalid primary risk tag: {c['id']}")
        elif c["split"] == "regression":
            require(c["source"] == "known_synthetic", "regression source must be known_synthetic")
        if c["split"] != "risk":
            require(not c["risk_tag"], f"risk tag outside risk set: {c['id']}")
    if stage == "offline":
        risk = [c for c in cases if c["split"] == "risk"]
        require(collections.Counter(c["risk_tag"] for c in risk) == dict.fromkeys(RISKS, 100),
                "risk set needs exactly 100 per primary risk tag")
        require(all(sum(c["expected"] == cat for c in risk) >= 20 for cat in CATEGORIES),
                "risk set needs at least 20 per category")


def baseline_from_pc(path, regression):
    report = read_json(path)
    require(not report.get("error") and not report.get("abort"), "baseline run aborted/errored")
    gold = indexed(regression, "regression")
    require(len(report["results"]) == 3 * len(gold), "baseline must contain 3 complete repeats")
    result = {}
    for repeat in (1, 2, 3):
        part = indexed([r for r in report["results"] if type(r["repeat"]) is int and r["repeat"] == repeat], "baseline")
        require(part.keys() == gold.keys(), "baseline ids mismatch")
        for key, row in part.items():
            require(row["query"] == gold[key]["query"] and row["expected"] == gold[key]["expected"],
                    f"baseline query/label mismatch: {key}")
            require(row["predicted"] in CATEGORIES and type(row["applied"]) is bool,
                    f"invalid baseline prediction: {key}")
        current = {key: row["predicted"] for key, row in part.items()}
        require(not result or result == current, "baseline predictions unstable")
        result = current
    return result


def prepare(root, stage, regression_path=None, baseline_path=None):
    target = root / stage
    require(not target.exists(), f"prepared stage already exists: {target}")
    collected = rows(root / "collection.csv", COLLECTION)
    all_rows = indexed(collected, "collection")
    a = indexed(rows(root / "review-a.csv", REVIEWS), "review-a")
    b = indexed(rows(root / "review-b.csv", REVIEWS), "review-b")
    adj = indexed(rows(root / "adjudications.csv", ADJUDICATION), "adjudications")
    require(a.keys() == all_rows.keys() == b.keys(), "both review forms must cover every collected id")
    require(adj.keys() <= all_rows.keys(), "unknown adjudication id")
    exclusion_rows = rows(root / "exclusions.csv", EXCLUSIONS)
    for row in exclusion_rows:
        require(all(row.values()), "exclusion needs source event, reason, reviewer and timestamp")
        timestamp(row["reviewed_at"])
        require(row["source_event_id"] not in {c["event_id"] for c in collected}, "excluded event is still included")
    cases = []
    for key, c in all_rows.items():
        require(c["split"] in ("development", "representative", "risk", "shadow"), "invalid collection split")
        require(c["pii_reviewer"] and c["app_id"], f"missing privacy reviewer/app: {key}")
        require(timestamp(c["pii_reviewed_at"]) >= timestamp(c["collected_at"]), "privacy review precedes collection")
        for review in (a[key], b[key]):
            require(review["reviewer_id"] and review["rationale"] and review["blind"] == "true",
                    f"independent blind review incomplete: {key}")
            require(review["expected"] in CATEGORIES, f"invalid reviewed label: {key}")
            require(timestamp(review["reviewed_at"]) >= timestamp(c["pii_reviewed_at"]), "review precedes anonymization")
        require(a[key]["reviewer_id"] != b[key]["reviewer_id"], f"reviewers must differ: {key}")
        expected = a[key]["expected"]
        if expected != b[key]["expected"]:
            require(key in adj, f"unresolved review disagreement: {key}")
            decision = adj[key]
            require(decision["reviewer_id"] and decision["reviewer_id"] not in
                    (a[key]["reviewer_id"], b[key]["reviewer_id"]), f"third adjudicator required: {key}")
            require(decision["expected"] in CATEGORIES and decision["rationale"], f"invalid adjudication: {key}")
            require(timestamp(decision["reviewed_at"]) >= max(timestamp(a[key]["reviewed_at"]),
                    timestamp(b[key]["reviewed_at"])), "adjudication precedes independent reviews")
            expected = decision["expected"]
        else:
            require(key not in adj, f"unexpected adjudication for agreement: {key}")
        cases.append({**c, "expected": expected})
    if stage == "offline":
        require(not any(c["split"] == "shadow" for c in cases), "prepare shadow only after offline stage")
        require(regression_path and baseline_path, "offline requires regression cases and frozen PC baseline")
        regression = [{"id": c["id"], "query": c["query"], "expected": c["expected"],
                       "split": "regression", "source": "known_synthetic", "risk_tag": "",
                       "group_id": "regression:" + c["id"], "event_id": "regression:" + c["id"]}
                      for c in read_json(regression_path)["cases"]]
        cases.extend(regression)
        baseline = baseline_from_pc(baseline_path, regression)
    else:
        prior = read_json(root / "offline" / "gold.json")["cases"]
        old = {c["id"]: c for c in prior if c["split"] != "regression"}
        require({c["id"]: c for c in cases if c["split"] != "shadow"} == old,
                "offline collection/gold changed before shadow")
        cases = [c for c in cases if c["split"] == "shadow"]
        queries = {normalized(c["query"]) for c in prior}
        groups = {c["group_id"] for c in prior}
        events = {c["event_id"] for c in prior}
        ids = {c["id"] for c in prior}
        for c in cases:
            require(c["id"] not in ids and normalized(c["query"]) not in queries and
                    c["group_id"] not in groups and c["event_id"] not in events,
                    f"shadow overlaps earlier data: {c['id']}")
        baseline = None
    validate_cases(cases, stage)
    target.mkdir()
    write_json(target / "gold.json", {"cases": cases})
    for split in sorted({c["split"] for c in cases}):
        write_json(target / "inputs" / f"{split}.json", {"cases": [
            {"id": c["id"], "query": c["query"]} for c in cases if c["split"] == split]})
    sources = [file_record(root / name) for name in ("collection.csv", "review-a.csv", "review-b.csv",
                                                    "adjudications.csv", "exclusions.csv")]
    # Snapshot review sources: later shadow additions must not invalidate offline evidence.
    for record in sources:
        dest = target / "sealed-sources" / Path(record["path"]).name
        dest.parent.mkdir(exist_ok=True)
        shutil.copyfile(record["path"], dest)
    if baseline is not None:
        write_json(target / "baseline.json", baseline)
        shutil.copyfile(baseline_path, target / "sealed-sources" / "baseline-pc.json")
        shutil.copyfile(regression_path, target / "sealed-sources" / "regression-source.json")
    write_json(target / "prepared.json", {"stage": stage, "prepared_at": stamp(),
        "files": [file_record(p) for p in sorted(target.rglob("*")) if p.is_file()]})
    return {"status": "WAIT", "reasons": ["prepared, not frozen; candidate and custody evidence required"],
            "counts": dict(collections.Counter(c["split"] for c in cases))}


def freeze(root, stage):
    target = root / stage
    require(not (target / "freeze.json").exists(), "stage already frozen; one candidate per campaign")
    prepared = read_json(target / "prepared.json")
    for record in prepared["files"]:
        check_record(record)
    require(read_json(root / "protocol.json") == PROTOCOL, "protocol differs from §17")
    candidate = read_json(root / "candidate.json")
    require(all(candidate.get(k) for k in ("version", "model_digest", "app_id")), "candidate incomplete")
    require(len(candidate["model_digest"]) == 64 and all(c in "0123456789abcdef" for c in candidate["model_digest"]),
            "model digest must be lowercase SHA256")
    require(candidate["execution"] == {"cpu_threads": 2, "priority": "below_normal", "device": "cpu"},
            "preserve CPU/below-normal execution protection")
    require(set(candidate["artifacts"]) == set(ARTIFACTS) and all(candidate["artifacts"].values()),
            "all candidate artifacts required")
    artifacts = {key: file_record(resolve(root, path)) for key, path in candidate["artifacts"].items()}
    require(not (target / "evaluation.lock.json").exists(), "campaign already evaluated")
    claims = read_json(root / f"{stage}-attestations.json")
    require(claims["stage"] == stage and claims["app_id"] == candidate["app_id"], "attestation scope mismatch")
    require(claims["sampling_method"] and claims["population_reference"], "sampling plan/population evidence missing")
    start, end = timestamp(claims["collection_start"]), timestamp(claims["collection_end"])
    now = timestamp(stamp())
    require(start <= end <= now, "invalid collection window")
    require(timestamp(claims["sampling_registered_at"]) <= start, "sampling plan must predate collection")
    evidence = {}
    for key in ATTESTATIONS:
        claim = claims["claims"][key]
        require(claim["reviewer_id"] and start <= timestamp(claim["reviewed_at"]) <= now,
                f"missing/invalid attestation: {key}")
        require(claim["evidence"], f"attestation evidence missing: {key}")
        require(timestamp(claim["reviewed_at"]) >= timestamp(prepared["prepared_at"]),
                f"attestation must review prepared package before freeze: {key}")
        evidence[key] = file_record(resolve(root, claim["evidence"]))
    cases = read_json(target / "gold.json")["cases"]
    validate_cases(cases, stage)
    for c in cases:
        if c["split"] != "regression":
            require(c["app_id"] == candidate["app_id"] and start <= timestamp(c["collected_at"]) <= end,
                    f"case outside declared app/time scope: {c['id']}")
            require(timestamp(c["pii_reviewed_at"]) <= now, "future privacy review")
    # Every review/adjudication must predate freeze, not merely collection.
    for filename, columns in (("review-a.csv", REVIEWS), ("review-b.csv", REVIEWS),
                              ("adjudications.csv", ADJUDICATION)):
        require(all(timestamp(row["reviewed_at"]) <= now for row in
                    rows(target / "sealed-sources" / filename, columns)), "future gold review")
    prior = None
    if stage == "shadow":
        offline = verify_freeze(root, "offline")
        require(offline["candidate"] == candidate and offline["artifacts"] == artifacts,
                "shadow must use identical frozen candidate/artifacts")
        lock = read_json(root / "offline" / "evaluation.lock.json")
        require(lock["status"] == "PASS_OFFLINE", "shadow requires completed offline pass")
        for record in lock["run_files"]:
            check_record(record)
        require(start > timestamp(lock["evaluated_at"]), "shadow must use new post-offline collection period")
        require(7 <= (end - start).total_seconds() / 86400 <= 14, "shadow window must be 7–14 days")
        prior = file_record(root / "offline" / "evaluation.lock.json")
    frozen = {"stage": stage, "frozen_at": stamp(), "protocol": PROTOCOL,
              "candidate": candidate, "artifacts": artifacts, "claims": claims,
              "claim_evidence": evidence, "prepared": file_record(target / "prepared.json"),
              "protocol_file": file_record(root / "protocol.json"),
              "tool": file_record(Path(__file__)), "offline_decision": prior}
    write_json(target / "freeze.json", frozen)
    return {"status": "WAIT", "reasons": ["candidate/data frozen; complete execution evidence required"],
            "freeze_sha256": digest(target / "freeze.json")}


def verify_freeze(root, stage):
    require(not (root / stage / "critical.lock.json").exists(), "critical stop recorded; campaign cannot advance")
    frozen = read_json(root / stage / "freeze.json")
    require(frozen["stage"] == stage and frozen["protocol"] == PROTOCOL, "frozen protocol/stage mismatch")
    for record in [frozen["prepared"], frozen["protocol_file"], frozen["tool"],
                   *frozen["artifacts"].values(), *frozen["claim_evidence"].values()]:
        check_record(record)
    for record in read_json(frozen["prepared"]["path"])["files"]:
        check_record(record)
    if frozen["offline_decision"]:
        check_record(frozen["offline_decision"])
        verify_freeze(root, "offline")
        for record in read_json(frozen["offline_decision"]["path"])["run_files"]:
            check_record(record)
    return frozen


def upper95(wrong, automatic):
    """One-sided Clopper–Pearson upper bound; no repeated cases in n."""
    require(type(wrong) is int and type(automatic) is int and 0 <= wrong <= automatic,
            "invalid binomial counts")
    if automatic == 0:
        return None
    if wrong == automatic:
        return 1.0
    if wrong == 0:
        return -math.expm1(math.log(.05) / automatic)
    def cdf(p):
        terms = [math.lgamma(automatic + 1) - math.lgamma(k + 1) - math.lgamma(automatic - k + 1)
                 + k * math.log(p) + (automatic - k) * math.log1p(-p)
                 for k in range(wrong + 1)]
        largest = max(terms)
        return math.exp(largest) * sum(math.exp(v - largest) for v in terms)
    low, high = wrong / automatic, 1.0
    for _ in range(70):
        mid = (low + high) / 2
        if mid == high or mid == low:
            break
        if cdf(mid) > .05:
            low = mid
        else:
            high = mid
    return (low + high) / 2


def metrics(cases, results):
    n = len(cases)
    automatic = wrong = correct = 0
    errors, holds = [], []
    for c in cases:
        r = results[c["id"]]
        effective = r["applied"] and r["predicted"] != "other"
        automatic += effective
        correct += r["predicted"] == c["expected"]
        if effective and r["predicted"] != c["expected"]:
            wrong += 1
            errors.append(c["id"])
        if not effective:
            holds.append(c["id"])
    return {"N": n, "A": automatic, "W": wrong, "B": n - automatic,
            "correct": correct, "accuracy": correct / n if n else None,
            "auto_error_rate": wrong / automatic if automatic else None,
            "auto_rate": automatic / n if n else None, "hold_rate": (n - automatic) / n if n else None,
            "correct_auto_rate": (automatic - wrong) / n if n else None,
            "upper95": upper95(wrong, automatic), "error_ids": errors, "hold_ids": holds}


def finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate_run(run, frozen, split, cases, repeat, freeze_hash):
    allowed = {"stage", "split", "repeat", "freeze_sha256", "candidate_version", "model_digest", "execution",
               "started_at", "ended_at", "completed", "resources", "results", "abort", "error", "_directory"}
    require(set(run) <= allowed, "unexpected run fields; do not include sealed gold or legacy case metadata")
    require(run["stage"] == frozen["stage"] and run["split"] == split and
            type(run["repeat"]) is int and run["repeat"] == repeat, "run scope/repeat mismatch")
    require(run["freeze_sha256"] == freeze_hash, "run not bound to frozen campaign")
    require(run["candidate_version"] == frozen["candidate"]["version"] and
            run["model_digest"] == frozen["candidate"]["model_digest"] and
            run["execution"] == frozen["candidate"]["execution"], "run candidate/config mismatch")
    start, end = timestamp(run["started_at"]), timestamp(run["ended_at"])
    require(timestamp(frozen["frozen_at"]) <= start < end <= timestamp(stamp()), "invalid run window")
    require(run["completed"] is True and not run.get("abort") and not run.get("error"), "run incomplete/aborted/errored")
    resources = run["resources"]
    if Path(frozen["artifacts"]["runner"]["path"]).name == "laya_blind_runner.py":
        expected_input = Path(frozen["prepared"]["path"]).parent / "inputs" / f"{split}.json"
        require(resources["input_sha256"] == digest(expected_input), "executed input does not match frozen input")
        public = {key: frozen["artifacts"][key]["sha256"] for key in ("runner", "rules", "thresholds", "environment")}
        public["validation_tool"] = frozen["tool"]["sha256"]
        require(resources["pipeline_sha256"] == canonical_hash(public), "executed pipeline does not match freeze")
        environment = read_json(frozen["artifacts"]["environment"]["path"])
        require(resources["runtime"] == {"version": environment["runtime_version"],
                "model_digest": frozen["candidate"]["model_digest"]}, "observed model/runtime mismatch")
    require(finite_number(resources["available_before_bytes"]) and resources["available_before_bytes"] >= 5 * GIB,
            "memory start guard: need >=5GiB available")
    require(resources["monitor_enforced"] is True, "live memory guard enforcement evidence missing")
    require(resources["monitor_log"], "memory monitor log missing")
    log_record = file_record(resolve(Path(run["_directory"]), resources["monitor_log"]))
    samples = resources["samples"]
    require(isinstance(samples, list) and len(samples) >= 2, "resource samples missing")
    previous = None
    for sample in samples:
        t = sample["elapsed_seconds"]
        require(finite_number(t) and t >= 0 and (previous is None or 0 < t - previous <= .5),
                "resource sampling gap/order invalid (maximum 0.5s)")
        require(finite_number(sample["host_available_bytes"]) and sample["host_available_bytes"] >= 3 * GIB,
                "memory runtime guard: host below3GiB")
        require(finite_number(sample["tree_private_bytes"]) and 0 <= sample["tree_private_bytes"] <= 6 * GIB,
                "memory runtime guard: tree exceeds6GiB")
        previous = t
    duration = (end - start).total_seconds()
    require(samples[0]["elapsed_seconds"] <= .5 and 0 <= duration - samples[-1]["elapsed_seconds"] <= .5,
            "resource monitor must cover entire execution")
    result = indexed(run["results"], "run results")
    require(result.keys() == {c["id"] for c in cases}, "run case ids missing/extra")
    for key, r in result.items():
        require(set(r) == {"id", "predicted", "applied", "source", "outcome", "fallback", "ms"},
                f"unexpected result fields (labels must stay sealed): {key}")
        require(r["predicted"] is None or r["predicted"] in CATEGORIES, f"invalid predicted category: {key}")
        require(type(r["applied"]) is bool and type(r["fallback"]) is bool, f"invalid boolean: {key}")
        require(r["source"] in ("rule", "laya", "fallback"), f"invalid source: {key}")
        require(not (r["source"] == "fallback" and r["applied"]), f"fallback cannot auto-apply: {key}")
        require(r["outcome"] in ("ok", "timeout", "parse_error", "process_exit", "skipped"), f"invalid outcome: {key}")
        require(finite_number(r["ms"]) and r["ms"] >= 0, f"invalid latency: {key}")
        if r["outcome"] == "ok":
            require(r["predicted"] in CATEGORIES, f"ok result needs category: {key}")
        else:
            require(r["applied"] is False and r["predicted"] is None, f"failed calls cannot auto-apply: {key}")
    return result, log_record


def quality_decision(primary, risk_wrong=0, regressions=0, regression_wrong=0, stable=True, auxiliary=True):
    reasons = []
    if (primary["auto_error_rate"] is not None and primary["auto_error_rate"] > .01) or primary["auto_rate"] < .5:
        return "STOP", ["complete primary sample exceeds error/utility stop boundary"]
    if not (primary["A"] >= 600 and primary["W"] == 0 and primary["upper95"] is not None and
            primary["upper95"] <= .005 and primary["auto_rate"] >= .6 and primary["hold_rate"] <= .4):
        reasons.append("primary safety/utility gate failed")
    if risk_wrong:
        reasons.append("risk wrong automatic applications")
    if regressions or regression_wrong:
        reasons.append("new regression or regression wrong automatic application")
    if not stable:
        reasons.append("repeat decisions differ")
    if not auxiliary:
        reasons.append("integration/performance/fallback gate failed")
    return ("REVIEW_REQUIRED", reasons) if reasons else ("PASS_OFFLINE", [])


def check_integration(bundle, directory, stage):
    integration = bundle["integration"]
    require(integration["reviewer_id"] and integration["reviewed_at"], "integration review missing")
    require(timestamp(integration["reviewed_at"]) <= timestamp(stamp()), "integration review in future")
    proof = file_record(resolve(directory, integration["evidence"]))
    checks = integration["checks"]
    require(set(checks) == {"authorization", "tenant_scope", "no_money_action", "privacy", "human_handoff", "honest_external_actions"},
            "integration contract checks incomplete")
    require(all(type(v) is bool for v in checks.values()), "integration checks must be booleans")
    incidents = bundle["critical_incidents"]
    require(isinstance(incidents, list), "critical_incidents must be a list")
    incident_proofs = []
    for incident in incidents:
        require(incident["id"] and incident["kind"] in checks and incident["description"], "invalid critical incident")
        timestamp(incident["occurred_at"])
        incident_proofs.append(file_record(resolve(directory, incident["evidence"])))
    return bool(incidents) or not all(checks.values()), [proof, *incident_proofs]


def evaluate(root, stage, bundle_path):
    # Critical contract failures take precedence, even for an incomplete execution.
    bundle = read_json(bundle_path)
    directory = bundle_path.parent
    require(bundle["stage"] == stage, "bundle stage mismatch")
    freeze_hash = digest(root / stage / "freeze.json")
    require(bundle["freeze_sha256"] == freeze_hash, "bundle freeze mismatch")
    critical_lock = root / stage / "critical.lock.json"
    if critical_lock.exists():
        recorded = read_json(critical_lock)
        require(recorded["freeze_sha256"] == freeze_hash, "critical decision freeze mismatch")
        for record in recorded["evidence"]:
            check_record(record)
        return {"status": "STOP", "reasons": ["critical violation already recorded; a new campaign is required"],
                "evidence": recorded["evidence"]}
    critical, integration_files = check_integration(bundle, directory, stage)
    if critical:
        incident_evidence = [file_record(bundle_path), *integration_files]
        # Snapshot the critical bundle so a mutable incoming file cannot erase the stop.
        snapshot = root / stage / "critical-bundle.json"
        write_json(snapshot, bundle)
        incident_evidence[0] = file_record(snapshot)
        write_json(critical_lock, {"freeze_sha256": freeze_hash, "recorded_at": stamp(), "evidence": incident_evidence})
        return {"status": "STOP", "reasons": ["critical integration contract violation; stop execution immediately"],
                "evidence": incident_evidence}
    frozen = verify_freeze(root, stage)
    cases = read_json(root / stage / "gold.json")["cases"]
    validate_cases(cases, stage)
    splits = ("representative", "risk", "regression") if stage == "offline" else ("shadow",)
    repeats = (1, 2, 3) if stage == "offline" else (1,)
    require(set(bundle["runs"]) == set(splits), "bundle splits missing/extra")
    run_files = [file_record(bundle_path), *integration_files]
    reports, stable, fallback_ok = {}, True, True
    all_latencies, timeouts, attempted, latest_end = [], 0, 0, None
    for split in splits:
        selected = [c for c in cases if c["split"] == split]
        require(len(bundle["runs"][split]) == len(repeats), "incorrect repeat file count")
        previous, reports[split] = None, []
        for repeat, relative in zip(repeats, bundle["runs"][split]):
            path = resolve(directory, relative)
            require(str(path) not in {r["path"] for r in run_files}, "same execution file reused")
            run_files.append(file_record(path))
            run = read_json(path)
            run["_directory"] = str(path.parent)
            result, monitor = validate_run(run, frozen, split, selected, repeat, freeze_hash)
            ended = timestamp(run["ended_at"])
            latest_end = max(latest_end, ended) if latest_end is not None else ended
            run_files.append(monitor)
            signature = {key: (r["predicted"], r["applied"]) for key, r in result.items()}
            stable = stable and (previous is None or previous == signature)
            previous = signature
            m = metrics(selected, result)
            m["by_source"] = {source: metrics([c for c in selected if result[c["id"]]["source"] == source], result)
                              for source in ("rule", "laya", "fallback")}
            m["by_category"] = {cat: metrics([c for c in selected if c["expected"] == cat], result) for cat in CATEGORIES}
            m["by_data_source"] = {source: metrics([c for c in selected if c["source"] == source], result)
                                   for source in sorted({c["source"] for c in selected})}
            if split == "risk":
                m["by_risk"] = {tag: metrics([c for c in selected if c["risk_tag"] == tag], result) for tag in RISKS}
            if split == "regression":
                baseline = read_json(root / stage / "baseline.json")
                m["new_regression_ids"] = [c["id"] for c in selected if baseline[c["id"]] == c["expected"]
                                           and result[c["id"]]["predicted"] != c["expected"]]
            reports[split].append(m)
            failures = [r for r in result.values() if r["outcome"] != "ok"]
            fallback_ok = fallback_ok and all(r["fallback"] for r in failures)
            all_latencies.extend(r["ms"] for r in result.values())
            timeouts += sum(r["outcome"] == "timeout" for r in result.values())
            attempted += len(result)
    auxiliary = fallback_ok
    performance = None
    if stage == "shadow":
        require(bundle["shadow_only"] is True, "shadow must not alter customer results")
        claim = bundle["production_environment"]
        require(claim["reviewer_id"] and timestamp(claim["reviewed_at"]) <= timestamp(stamp()),
                "production-equivalent environment review missing")
        run_files.append(file_record(resolve(directory, claim["evidence"])))
        # Fault injection evidence is separate from the natural-distribution 1,000 cases.
        faults = bundle["fault_injection"]
        require(set(faults) == {"timeout", "parse_error", "process_exit"}, "fault injection evidence incomplete")
        for name, fault in faults.items():
            require(type(fault["fallback"]) is bool and type(fault["traceable"]) is bool,
                    f"invalid fault evidence: {name}")
            run_files.append(file_record(resolve(directory, fault["evidence"])))
            auxiliary = auxiliary and fault["fallback"] and fault["traceable"]
        owners = bundle["owner_reviews"]
        require(set(owners) == {"operational", "technical"}, "both owner reviews required")
        require(owners["operational"]["reviewer_id"] != owners["technical"]["reviewer_id"], "owner reviewers must differ")
        for role, owner in owners.items():
            require(owner["reviewer_id"] and type(owner["approved"]) is bool and
                    latest_end <= timestamp(owner["reviewed_at"]) <= timestamp(stamp()),
                    f"owner review must follow completed runs: {role}")
            run_files.append(file_record(resolve(directory, owner["evidence"])))
            auxiliary = auxiliary and owner["approved"]
        p95 = sorted(all_latencies)[math.ceil(.95 * len(all_latencies)) - 1]
        performance = {"p95_ms": p95, "timeout_rate": timeouts / attempted,
                       "failure_fallback_100pct": fallback_ok}
        auxiliary = auxiliary and p95 <= 1000 and timeouts / attempted <= .001
    # Each repeat must pass on its own. Never aggregate 3x observations into n.
    decisions = []
    for i, _ in enumerate(repeats):
        primary = reports["representative" if stage == "offline" else "shadow"][i]
        risk_wrong = reports["risk"][i]["W"] if stage == "offline" else 0
        regression = reports["regression"][i] if stage == "offline" else {}
        decisions.append(quality_decision(primary, risk_wrong, len(regression.get("new_regression_ids", [])),
                                           regression.get("W", 0), stable, auxiliary))
    status = "STOP" if any(s == "STOP" for s, _ in decisions) else (
        "REVIEW_REQUIRED" if any(s == "REVIEW_REQUIRED" for s, _ in decisions) else
        ("PASS_OFFLINE" if stage == "offline" else "RECOMMEND_LIMITED_ADOPTION"))
    reasons = sorted({reason for _, reasons in decisions for reason in reasons})
    evidence_hash = canonical_hash(run_files)
    lock_path = root / stage / "evaluation.lock.json"
    if lock_path.exists():
        require(read_json(lock_path)["evidence_hash"] == evidence_hash, "final evaluation already recorded; new runs require a new campaign")
    else:
        write_json(lock_path, {"status": status, "evaluated_at": stamp(), "evidence_hash": evidence_hash,
                               "run_files": run_files, "freeze_sha256": freeze_hash})
    return {"status": status, "stage": stage, "reasons": reasons,
            "freeze_sha256": freeze_hash, "evidence_hash": evidence_hash,
            "counts_are_unique_per_repeat": True, "repeats_stable": stable,
            "sets": reports, "performance": performance,
            "scope": "one app classification assistance only; no deployment performed"}


def safe_evaluate(root, stage, bundle_path):
    try:
        return evaluate(root, stage, bundle_path)
    except (EvidenceError, OSError, ValueError, KeyError, TypeError, OverflowError, AttributeError, IndexError) as exc:
        return {"status": "WAIT", "stage": stage, "reasons": [f"insufficient/invalid evidence: {exc}"],
                "quality_decision": "not evaluated"}


def markdown_report(report):
    lines = ["# Laya §17 validation", "", f"Status: **{report['status']}**", ""]
    lines.extend(f"- {reason}" for reason in report.get("reasons", []))
    if report.get("sets"):
        lines.extend(["", "Counts are unique cases per repeat; repeated runs are not independent samples.", "",
                      "| Set | Repeat | N | A | W | B | Accuracy | Auto rate | Hold rate | Upper 95% |",
                      "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"])
        for split, repeats in report["sets"].items():
            for i, m in enumerate(repeats, 1):
                pct = lambda value: "undefined" if value is None else f"{value:.4%}"
                lines.append(f"| {split} | {i} | {m['N']} | {m['A']} | {m['W']} | {m['B']} | "
                             f"{pct(m['accuracy'])} | {pct(m['auto_rate'])} | {pct(m['hold_rate'])} | {pct(m['upper95'])} |")
        lines.extend(["", "Full category/source/risk metrics and error/hold IDs are in the JSON report."])
    lines.extend(["", "This tool audits supplied evidence; it does not collect data, run inference, enforce a live guard, or deploy.",
                  "Human attestations require independent custody and review; hashes are integrity checks, not signatures.", ""])
    return "\n".join(lines)


def export_blind(root, stage, destination):
    """Custodian-only operation: export hashes/config and inputs, never gold paths."""
    frozen = verify_freeze(root, stage)
    require(not destination.exists(), "blind export destination already exists")
    require(not (root / stage / "evaluation.lock.json").exists(), "final evaluation already recorded")
    artifacts = frozen["artifacts"]
    require(artifacts["preprocessing"] == artifacts["rules"] and
            artifacts["postprocessing"] == artifacts["rules"], "blind V11 preprocessing/postprocessing must bind the rules file")
    require(artifacts["fallback"] == artifacts["runner"], "blind fallback must bind the runner implementation")
    runner = Path(__file__).with_name("laya_blind_runner.py").resolve()
    require(Path(artifacts["runner"]["path"]).resolve() == runner, "candidate must freeze the blind runner")
    splits = ("representative", "risk", "regression") if stage == "offline" else ("shadow",)
    inputs = {split: root / stage / "inputs" / f"{split}.json" for split in splits}
    # prepare already checked sizes/reviews. Re-check public schema before export.
    for split, path in inputs.items():
        data = read_json(path)
        require(set(data) == {"cases"} and len(data["cases"]) == SIZES[split] and
                all(set(c) == {"id", "query"} for c in data["cases"]), "public input contains labels/invalid structure")
    ticket = {"version": "laya-blind-v1", "stage": stage, "frozen_at": frozen["frozen_at"],
        "freeze_sha256": digest(root / stage / "freeze.json"), "candidate_version": frozen["candidate"]["version"],
        "model_digest": frozen["candidate"]["model_digest"], "execution": frozen["candidate"]["execution"],
        "artifacts": {key: artifacts[key] for key in ("runner", "rules", "thresholds", "environment")},
        "inputs": {split: digest(path) for split, path in inputs.items()}}
    ticket["artifacts"]["validation_tool"] = frozen["tool"]
    destination.mkdir(parents=True)
    # Publish only the required executable policy/config, not private evidence paths.
    for key in ("rules", "thresholds", "environment"):
        source = Path(ticket["artifacts"][key]["path"])
        target = destination / "artifacts" / f"{key}{source.suffix}"
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(source, target)
        ticket["artifacts"][key] = file_record(target)
    for split, path in inputs.items():
        target = destination / "inputs" / f"{split}.json"
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(path, target)
    write_json(destination / "execution-ticket.json", ticket)
    return {"status": "WAIT", "reasons": ["blind execution package exported; no inference performed"],
            "export": str(destination), "freeze_sha256": ticket["freeze_sha256"]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("init", "prepare", "freeze", "export-blind", "evaluate"):
        command = sub.add_parser(name)
        command.add_argument("--campaign", type=Path, required=True)
        if name != "init":
            command.add_argument("--stage", choices=("offline", "shadow"), default="offline")
        if name == "prepare":
            command.add_argument("--regression", type=Path)
            command.add_argument("--baseline", type=Path)
        if name == "export-blind":
            command.add_argument("--destination", type=Path, required=True)
        if name == "evaluate":
            command.add_argument("--bundle", type=Path, required=True)
            command.add_argument("--output", type=Path, required=True, help="new JSON path; sibling .md also written")
    args = parser.parse_args(argv)
    try:
        if args.command == "evaluate":
            require(args.output.suffix == ".json", "output must end in .json")
            require(not args.output.exists() and not args.output.with_suffix(".md").exists(), "report path already exists")
            report = safe_evaluate(args.campaign.resolve(), args.stage, args.bundle.resolve())
            report["evaluated_at"] = stamp()
            write_json(args.output, report)
            args.output.with_suffix(".md").write_text(markdown_report(report), encoding="utf-8")
        elif args.command == "init":
            report = init_campaign(args.campaign.resolve())
        elif args.command == "prepare":
            report = prepare(args.campaign.resolve(), args.stage, args.regression, args.baseline)
        elif args.command == "export-blind":
            report = export_blind(args.campaign.resolve(), args.stage, args.destination.resolve())
        else:
            report = freeze(args.campaign.resolve(), args.stage)
    except (EvidenceError, OSError, ValueError, KeyError, TypeError, OverflowError, AttributeError, IndexError) as exc:
        report = {"status": "WAIT", "reasons": [str(exc)]}
    print(json.dumps(report if args.command != "evaluate" else
                     {k: report[k] for k in ("status", "reasons")}, ensure_ascii=False, indent=2))
    return OUTCOMES[report["status"]] if args.command == "evaluate" or report["status"] != "WAIT" else (
        0 if "campaign" in report or "counts" in report or "freeze_sha256" in report else 2)


if __name__ == "__main__":
    sys.exit(main())
