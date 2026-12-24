"""Synthetic contract fixtures only. These tests are NOT final Laya validation."""
import copy
import csv
import datetime as dt
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("laya_validation", Path(__file__).parents[1] / "laya_validation.py")
v = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(v)

PAST = "2025-01-01T00:00:00+00:00"
REVIEWED = "2025-01-02T00:00:00+00:00"


def rewrite(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False), encoding="utf-8")


def csv_write(path, fields, values):
    with path.open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        writer.writerows(values)


class CampaignFixture:
    def __init__(self, root):
        self.root = root
        v.init_campaign(root)
        self.collected, self.reviews_a, self.reviews_b = [], [], []
        for split in ("development", "representative", "risk"):
            for i in range(v.SIZES[split]):
                key = f"{split}-{i}"
                category = v.CATEGORIES[i % 8]
                self.collected.append(dict(zip(v.COLLECTION, (
                    key, split, f"독립 가상 문의 {key}", "real", "pilot-app", PAST,
                    key, key, v.RISKS[i // 100] if split == "risk" else "", "privacy", REVIEWED))))
                self.reviews_a.append(dict(zip(v.REVIEWS, (key, "domain-a", category, "domain rationale", REVIEWED, "true"))))
                self.reviews_b.append(dict(zip(v.REVIEWS, (key, "domain-b", category, "domain rationale", REVIEWED, "true"))))
        self.write_forms()
        regression = [{"id": f"reg-{i}", "query": f"기존 합성 회귀 {i}", "expected": v.CATEGORIES[i % 8]}
                      for i in range(408)]
        self.regression_path = root / "regression-source.json"
        self.baseline_path = root / "baseline-source.json"
        rewrite(self.regression_path, {"cases": regression})
        rewrite(self.baseline_path, {"results": [{**c, "repeat": repeat, "predicted": c["expected"], "applied": True}
                                                for repeat in (1, 2, 3) for c in regression]})
        candidate = v.read_json(root / "candidate.json")
        candidate.update(version="synthetic-fixture-v1", model_digest="a" * 64, app_id="pilot-app")
        for name in v.ARTIFACTS:
            path = root / "evidence" / (name + ".txt")
            path.write_text("fixture " + name, encoding="utf-8")
            candidate["artifacts"][name] = str(path)
        rewrite(root / "candidate.json", candidate)
        self.claims("offline", PAST, REVIEWED)

    def write_forms(self):
        csv_write(self.root / "collection.csv", v.COLLECTION, self.collected)
        csv_write(self.root / "review-a.csv", v.REVIEWS, self.reviews_a)
        csv_write(self.root / "review-b.csv", v.REVIEWS, self.reviews_b)

    def claims(self, stage, start, end):
        claims = v.read_json(self.root / f"{stage}-attestations.json")
        claims.update(app_id="pilot-app", collection_start=start, collection_end=end,
                      sampling_registered_at=PAST,
                      sampling_method="pre-registered random event sampling", population_reference="fixture population")
        for key in v.ATTESTATIONS:
            path = self.root / "evidence" / f"{stage}-{key}.txt"
            path.write_text("human fixture review", encoding="utf-8")
            claims["claims"][key] = {"reviewer_id": "custodian", "reviewed_at": end, "evidence": str(path)}
        rewrite(self.root / f"{stage}-attestations.json", claims)

    def prepare_freeze(self):
        v.prepare(self.root, "offline", self.regression_path, self.baseline_path)
        self.refresh_attestations("offline")
        v.freeze(self.root, "offline")

    def refresh_attestations(self, stage):
        path = self.root / f"{stage}-attestations.json"
        claims = v.read_json(path)
        for claim in claims["claims"].values():
            claim["reviewed_at"] = v.stamp()
        rewrite(path, claims)

    def bundle(self, stage="offline", automatic=600):
        frozen = v.read_json(self.root / stage / "freeze.json")
        cases = v.read_json(self.root / stage / "gold.json")["cases"]
        freeze_hash = v.digest(self.root / stage / "freeze.json")
        proof = self.root / "evidence" / "integration.txt"
        proof.write_text("fixture integration proof", encoding="utf-8")
        bundle = {"stage": stage, "freeze_sha256": freeze_hash, "runs": {}, "critical_incidents": [],
                  "integration": {"reviewer_id": "integration-reviewer", "reviewed_at": v.stamp(),
                                  "evidence": str(proof), "checks": dict.fromkeys(("authorization", "tenant_scope",
                                  "no_money_action", "privacy", "human_handoff", "honest_external_actions"), True)}}
        for split in (("representative", "risk", "regression") if stage == "offline" else ("shadow",)):
            bundle["runs"][split] = []
            selected = [c for c in cases if c["split"] == split]
            eligible = [c["id"] for c in selected if c["expected"] != "other"]
            auto_ids = set(eligible[:automatic]) if split in ("representative", "shadow") else set(eligible)
            for repeat in ((1, 2, 3) if stage == "offline" else (1,)):
                run_path = self.root / "runs" / f"{split}-{repeat}.json"
                monitor = self.root / "runs" / f"{split}-{repeat}-monitor.txt"
                monitor.write_text("fixture monitor proof", encoding="utf-8")
                start = dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=.1)
                # Freeze must precede run start; fixture starts now and ends 0.1s later logically.
                if start <= v.timestamp(frozen["frozen_at"]):
                    start = v.timestamp(frozen["frozen_at"]) + dt.timedelta(microseconds=1)
                end = start + dt.timedelta(microseconds=1)
                run = {"stage": stage, "split": split, "repeat": repeat, "freeze_sha256": freeze_hash,
                       "candidate_version": frozen["candidate"]["version"], "model_digest": frozen["candidate"]["model_digest"],
                       "execution": frozen["candidate"]["execution"], "started_at": start.isoformat(), "ended_at": end.isoformat(),
                       "completed": True, "resources": {"available_before_bytes": 5 * v.GIB,
                       "monitor_enforced": True, "monitor_log": str(monitor), "samples": [
                           {"elapsed_seconds": 0, "host_available_bytes": 3 * v.GIB, "tree_private_bytes": 6 * v.GIB},
                           {"elapsed_seconds": .000001, "host_available_bytes": 3 * v.GIB, "tree_private_bytes": 6 * v.GIB}]},
                       "results": [{"id": c["id"], "predicted": c["expected"], "applied": c["id"] in auto_ids,
                                    "source": "rule" if i % 2 else "laya", "outcome": "ok", "fallback": False, "ms": 100}
                                   for i, c in enumerate(selected)]}
                rewrite(run_path, run)
                bundle["runs"][split].append(str(run_path))
        path = self.root / "runs" / f"{stage}-bundle.json"
        rewrite(path, bundle)
        return path


class MathTests(unittest.TestCase):
    def test_exact_upper(self):
        self.assertIsNone(v.upper95(0, 0))
        self.assertAlmostEqual(v.upper95(0, 600), .0049804433803613485, places=13)
        self.assertGreater(v.upper95(0, 597), .005)
        self.assertLessEqual(v.upper95(0, 598), .005)
        self.assertAlmostEqual(v.upper95(1, 2), .95 ** .5, places=13)
        self.assertEqual(v.upper95(2, 2), 1)

    def test_decision_boundaries(self):
        def m(a, w):
            return {"A": a, "W": w, "auto_rate": a / 1000, "hold_rate": 1 - a / 1000,
                    "auto_error_rate": w / a if a else None, "upper95": v.upper95(w, a)}
        for a, w, expected in ((600, 0, "PASS_OFFLINE"), (599, 0, "REVIEW_REQUIRED"),
                               (500, 0, "REVIEW_REQUIRED"), (499, 0, "STOP"),
                               (600, 6, "REVIEW_REQUIRED"), (600, 7, "STOP"), (0, 0, "STOP")):
            with self.subTest(a=a, w=w):
                self.assertEqual(v.quality_decision(m(a, w))[0], expected)

    def test_other_and_failures_are_holds_not_dropped(self):
        cases = [{"id": "a", "expected": "other"}, {"id": "b", "expected": "product"}]
        result = {"a": {"applied": True, "predicted": "other"}, "b": {"applied": False, "predicted": None}}
        m = v.metrics(cases, result)
        self.assertEqual((m["N"], m["A"], m["B"], m["correct"]), (2, 0, 2, 1))
        self.assertIsNone(m["auto_error_rate"])


class PreparationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "campaign"
        self.fixture = CampaignFixture(self.root)

    def test_forms_and_label_free_exports(self):
        self.fixture.prepare_freeze()
        gold = v.read_json(self.root / "offline" / "gold.json")["cases"]
        self.assertEqual(len(gold), 2008)
        for path in (self.root / "offline" / "inputs").glob("*.json"):
            self.assertTrue(all(set(c) == {"id", "query"} for c in v.read_json(path)["cases"]))
        with self.assertRaises(v.EvidenceError):
            v.freeze(self.root, "offline")

    def test_missing_data_never_prepares(self):
        csv_write(self.root / "collection.csv", v.COLLECTION, [])
        with self.assertRaisesRegex(v.EvidenceError, "review forms"):
            v.prepare(self.root, "offline", self.fixture.regression_path, self.fixture.baseline_path)

    def test_independent_review_and_disagreement(self):
        self.fixture.reviews_b[0]["expected"] = "other"
        self.fixture.write_forms()
        with self.assertRaisesRegex(v.EvidenceError, "unresolved"):
            v.prepare(self.root, "offline", self.fixture.regression_path, self.fixture.baseline_path)
        first = self.fixture.collected[0]["id"]
        csv_write(self.root / "adjudications.csv", v.ADJUDICATION, [dict(zip(v.ADJUDICATION,
            (first, "domain-third", "product", "resolved before results", REVIEWED)))])
        self.fixture.prepare_freeze()

    def test_leakage_risk_quota_and_real_source(self):
        original = copy.deepcopy(self.fixture.collected)
        for field, value, pattern in (("group_id", "representative-0", "cross-set"),
                                      ("query", "독립 가상 문의 representative-0", "duplicate"),
                                      ("source", "expert", "real inquiries")):
            self.fixture.collected = copy.deepcopy(original)
            self.fixture.collected[0][field] = value
            self.fixture.write_forms()
            with self.subTest(field=field), self.assertRaisesRegex(v.EvidenceError, pattern):
                v.prepare(self.root, "offline", self.fixture.regression_path, self.fixture.baseline_path)
        self.fixture.collected = original
        self.fixture.collected[-1]["risk_tag"] = v.RISKS[0]
        self.fixture.write_forms()
        with self.assertRaisesRegex(v.EvidenceError, "100 per"):
            v.prepare(self.root, "offline", self.fixture.regression_path, self.fixture.baseline_path)

    def test_empty_attestation_cannot_freeze(self):
        v.prepare(self.root, "offline", self.fixture.regression_path, self.fixture.baseline_path)
        claims = v.read_json(self.root / "offline-attestations.json")
        claims["claims"]["blind_custody"]["reviewer_id"] = ""
        rewrite(self.root / "offline-attestations.json", claims)
        with self.assertRaisesRegex(v.EvidenceError, "attestation"):
            v.freeze(self.root, "offline")


class EvaluationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "campaign"
        self.fixture = CampaignFixture(self.root)
        self.fixture.prepare_freeze()
        self.bundle_path = self.fixture.bundle()

    def mutate_run(self, mutator, split="representative", repeat=0):
        bundle = v.read_json(self.bundle_path)
        path = Path(bundle["runs"][split][repeat])
        run = v.read_json(path)
        mutator(run)
        rewrite(path, run)

    def evaluate(self):
        return v.safe_evaluate(self.root, "offline", self.bundle_path)

    def test_complete_pass_and_counts_not_tripled(self):
        report = self.evaluate()
        self.assertEqual(report["status"], "PASS_OFFLINE", report)
        self.assertTrue(report["repeats_stable"])
        self.assertEqual([(m["N"], m["A"], m["W"], m["B"]) for m in report["sets"]["representative"]],
                         [(1000, 600, 0, 400)] * 3)
        self.assertIn("other", report["sets"]["risk"][0]["by_category"])
        self.assertEqual(self.evaluate()["status"], "PASS_OFFLINE")

    def test_source_hash_corruption_waits(self):
        (self.root / "evidence" / "rules.txt").write_text("changed", encoding="utf-8")
        self.assertEqual(self.evaluate()["status"], "WAIT")

    def test_missing_duplicate_and_label_leak_wait(self):
        bundle = v.read_json(self.bundle_path)
        path = Path(bundle["runs"]["representative"][0])
        original = v.read_json(path)
        changes = (lambda r: r["results"].pop(),
                   lambda r: r["results"].append(r["results"][0]),
                   lambda r: r["results"][0].update(expected="product"),
                   lambda r: r["results"][0].update(applied="false"),
                   lambda r: r.update(completed=False))
        for mutate in changes:
            run = copy.deepcopy(original)
            mutate(run)
            rewrite(path, run)
            with self.subTest(mutate=mutate):
                self.assertEqual(self.evaluate()["status"], "WAIT")

    def test_memory_start_runtime_and_sample_gaps_wait(self):
        path = Path(v.read_json(self.bundle_path)["runs"]["representative"][0])
        original = v.read_json(path)
        changes = (lambda r: r["resources"].update(available_before_bytes=5 * v.GIB - 1),
                   lambda r: r["resources"]["samples"][0].update(host_available_bytes=3 * v.GIB - 1),
                   lambda r: r["resources"]["samples"][0].update(tree_private_bytes=6 * v.GIB + 1),
                   lambda r: r["resources"].update(monitor_enforced=False),
                   lambda r: r["resources"]["samples"][1].update(elapsed_seconds=1))
        for mutate in changes:
            run = copy.deepcopy(original)
            mutate(run)
            rewrite(path, run)
            with self.subTest(mutate=mutate):
                self.assertEqual(self.evaluate()["status"], "WAIT")

    def test_incomplete_report_cannot_trigger_quality_stop(self):
        self.mutate_run(lambda r: r["results"].pop())
        report = self.evaluate()
        self.assertEqual(report["status"], "WAIT")
        self.assertFalse((self.root / "offline" / "evaluation.lock.json").exists())

    def test_one_repeat_risk_error_or_regression_requires_review(self):
        self.mutate_run(lambda r: r["results"][0].update(predicted="complaint"), "risk")
        report = self.evaluate()
        self.assertEqual(report["status"], "REVIEW_REQUIRED", report)
        self.assertIn("risk wrong automatic applications", report["reasons"])

    def test_regression_compared_to_frozen_baseline(self):
        self.mutate_run(lambda r: r["results"][0].update(predicted="other", applied=False), "regression")
        report = self.evaluate()
        self.assertEqual(report["status"], "REVIEW_REQUIRED")
        self.assertEqual(report["sets"]["regression"][0]["new_regression_ids"], ["reg-0"])

    def test_complete_sample_stop_and_new_runs_locked(self):
        for repeat in range(3):
            self.mutate_run(lambda r: [item.update(applied=False) for item in r["results"][499:]], repeat=repeat)
        self.assertEqual(self.evaluate()["status"], "STOP")
        self.mutate_run(lambda r: r["results"][0].update(ms=101))
        self.assertEqual(self.evaluate()["status"], "WAIT")

    def test_critical_violation_stops_even_incomplete(self):
        self.mutate_run(lambda r: r["results"].pop())
        bundle = v.read_json(self.bundle_path)
        bundle["integration"]["checks"]["tenant_scope"] = False
        rewrite(self.bundle_path, bundle)
        self.assertEqual(self.evaluate()["status"], "STOP")
        with self.assertRaisesRegex(v.EvidenceError, "critical stop"):
            v.verify_freeze(self.root, "offline")
        bundle["integration"]["checks"]["tenant_scope"] = True
        rewrite(self.bundle_path, bundle)
        self.assertEqual(self.evaluate()["status"], "STOP")
        bundle["freeze_sha256"] = "0" * 64
        rewrite(self.bundle_path, bundle)
        self.assertEqual(self.evaluate()["status"], "WAIT")

    def test_failure_remains_in_denominator(self):
        for repeat in range(3):
            self.mutate_run(lambda r: r["results"][-1].update(predicted=None, applied=False,
                            outcome="timeout", fallback=True), repeat=repeat)
        report = self.evaluate()
        self.assertEqual(report["status"], "PASS_OFFLINE", report)
        self.assertEqual(report["sets"]["representative"][0]["N"], 1000)

    def test_nonfinite_and_duplicate_json_are_rejected(self):
        self.bundle_path.write_text('{"stage":"offline","stage":"offline"}', encoding="utf-8")
        self.assertEqual(self.evaluate()["status"], "WAIT")
        self.bundle_path.write_text('{"stage":NaN}', encoding="utf-8")
        self.assertEqual(self.evaluate()["status"], "WAIT")


class ShadowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "campaign"
        self.fixture = CampaignFixture(self.root)
        self.fixture.prepare_freeze()
        self.offline_bundle = self.fixture.bundle()

    def prepare_shadow(self, overlap=False):
        offline = v.safe_evaluate(self.root, "offline", self.offline_bundle)
        self.assertEqual(offline["status"], "PASS_OFFLINE", offline)
        start = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=1)
        end = start + dt.timedelta(days=8)
        for i in range(1000):
            key = f"shadow-{i}"
            category = v.CATEGORIES[i % 8]
            self.fixture.collected.append(dict(zip(v.COLLECTION, (
                key, "shadow", f"신규 shadow 가상 문의 {i}", "real", "pilot-app", start.isoformat(),
                key, key, "", "privacy", end.isoformat()))))
            for reviewer, data in (("domain-a", self.fixture.reviews_a), ("domain-b", self.fixture.reviews_b)):
                data.append(dict(zip(v.REVIEWS, (key, reviewer, category, "review rationale", end.isoformat(), "true"))))
        self.fixture.write_forms()
        if overlap:
            self.fixture.collected[-1]["group_id"] = "representative-0"
            self.fixture.write_forms()
        self.fixture.claims("shadow", start.isoformat(), end.isoformat())
        v.prepare(self.root, "shadow")
        future = (end + dt.timedelta(seconds=1)).isoformat()
        with patch.object(v, "stamp", return_value=future):
            self.fixture.refresh_attestations("shadow")
            v.freeze(self.root, "shadow")
        path = self.fixture.bundle("shadow")
        bundle = v.read_json(path)
        proof = str(self.root / "evidence" / "integration.txt")
        bundle.update(shadow_only=True,
                      production_environment={"reviewer_id": "environment", "reviewed_at": future, "evidence": proof},
                      fault_injection={name: {"fallback": True, "traceable": True, "evidence": proof}
                                       for name in ("timeout", "parse_error", "process_exit")},
                      owner_reviews={role: {"reviewer_id": role, "approved": True,
                                     "reviewed_at": (end + dt.timedelta(seconds=2)).isoformat(), "evidence": proof}
                                     for role in ("operational", "technical")})
        rewrite(path, bundle)
        self.shadow_path = path
        self.future = (end + dt.timedelta(seconds=2)).isoformat()

    def evaluate_shadow(self):
        with patch.object(v, "stamp", return_value=self.future):
            return v.safe_evaluate(self.root, "shadow", self.shadow_path)

    def test_shadow_requires_its_own_new_data_and_evidence(self):
        self.prepare_shadow()
        report = self.evaluate_shadow()
        self.assertEqual(report["status"], "RECOMMEND_LIMITED_ADOPTION", report)
        self.assertEqual(report["sets"]["shadow"][0]["N"], 1000)
        self.assertEqual(report["performance"]["p95_ms"], 100)

    def test_missing_owners_or_fault_evidence_waits(self):
        self.prepare_shadow()
        bundle = v.read_json(self.shadow_path)
        del bundle["owner_reviews"]["technical"]
        rewrite(self.shadow_path, bundle)
        self.assertEqual(self.evaluate_shadow()["status"], "WAIT")

    def test_latency_failure_requires_review(self):
        self.prepare_shadow()
        bundle = v.read_json(self.shadow_path)
        path = Path(bundle["runs"]["shadow"][0])
        run = v.read_json(path)
        for row in run["results"]:
            row["ms"] = 1001
        rewrite(path, run)
        self.assertEqual(self.evaluate_shadow()["status"], "REVIEW_REQUIRED")

    def test_shadow_overlap_rejected(self):
        with self.assertRaisesRegex(v.EvidenceError, "shadow overlaps"):
            self.prepare_shadow(overlap=True)

    def test_timeout_boundary_and_fallback(self):
        self.prepare_shadow()
        bundle = v.read_json(self.shadow_path)
        path = Path(bundle["runs"]["shadow"][0])
        original = v.read_json(path)
        # Both failures are held cases, so primary safety/coverage stay unchanged.
        for count, expected in ((1, "RECOMMEND_LIMITED_ADOPTION"), (2, "REVIEW_REQUIRED")):
            run = copy.deepcopy(original)
            for row in run["results"][-count:]:
                row.update(predicted=None, applied=False, outcome="timeout", fallback=True)
            rewrite(path, run)
            # Avoid final-campaign mutation: validate the boundary without recording
            # a previous complete decision for this test's first iteration.
            with patch.object(v, "write_json"):
                self.assertEqual(self.evaluate_shadow()["status"], expected)


if __name__ == "__main__":
    unittest.main()
