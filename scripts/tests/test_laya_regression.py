"""Known-regression scope and independent comparison tests; no model invocation."""
import copy
import datetime as dt
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import laya_regression as g
import laya_blind_runner as r
import test_laya_blind_runner as fixtures


class RegressionTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.ExportFixture()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.base = Path(self.fixture.temp.name)
        self.v = g.v

    def test_regression_ticket_batches_exactly_three_without_final_inputs(self):
        ticket_path = self.fixture.ticket_path
        ticket = self.v.read_json(ticket_path)
        ticket["stage"] = "regression"
        ticket["inputs"] = {"regression": ticket["inputs"]["regression"]}
        fixtures.rewrite(ticket_path, ticket)
        self.assertEqual(set(r.load_ticket(ticket_path)["inputs"]), {"regression"})
        with patch.object(r, "run", return_value={"completed": True}) as execute, patch.object(r.v, "file_record", return_value={}):
            result = r.batch(ticket_path, self.fixture.export / "inputs", self.base / "batch")
        self.assertTrue(result["complete"])
        self.assertEqual([call.args[3] for call in execute.call_args_list], [1, 2, 3])
        self.assertTrue(all(call.args[2] == "regression" for call in execute.call_args_list))

    def test_other_is_counted_separately_in_two_definitions(self):
        cases = [{"id": "1", "expected": "other"}, {"id": "2", "expected": "product"}]
        predictions = {"1": {"predicted": "other", "applied": True}, "2": {"predicted": "product", "applied": True}}
        old, new = g.legacy_metrics(cases, predictions), self.v.metrics(cases, predictions)
        self.assertEqual((old["accepted"], old["hold"], old["accepted_other"]), (2, 0, 1))
        self.assertEqual((new["A"], new["B"], new["W"]), (1, 1, 0))

    def test_prepared_regression_audits_but_never_becomes_final_pass(self):
        fixture = self.fixture.fixture
        baseline = self.v.read_json(fixture.baseline_path)
        policy = self.v.read_json(Path(r.__file__).with_name("laya_blind_policy_v11.json"))
        baseline.update(version={"version": "fixture-1"},
                        tags={"models": [{"name": "laya:multilingual", "digest": "a" * 64}]},
                        config={"cpuThreads": 2, "device": "cpu", "priority": "below_normal", "repeats": 3, "rulesEnabled": True},
                        criteria=policy["criteria"], instructions=policy["instructions"])
        fixtures.rewrite(fixture.baseline_path, baseline)
        reference = self.base / "reference.json"
        fixtures.rewrite(reference, {"modelDigest": "a" * 64,
            "sha256": {str(self.fixture.rules): self.v.digest(self.fixture.rules)}})
        workspace = self.base / "known-regression"
        prep = g.prepare(workspace, fixture.regression_path, fixture.baseline_path, reference,
                         self.fixture.environment, self.fixture.rules)
        self.assertFalse(prep["final_adoption_eligible"])
        frozen = self.v.read_json(workspace / "private/freeze.json")
        ticket = self.v.read_json(workspace / "public/execution-ticket.json")
        old_bundle = self.v.read_json(fixture.bundle())
        runs = workspace / "runs"
        runs.mkdir()
        for i, old_path in enumerate(old_bundle["runs"]["regression"], 1):
            report = self.v.read_json(old_path)
            start = self.v.timestamp(frozen["frozen_at"]) + dt.timedelta(microseconds=1)
            report.update(stage="regression", freeze_sha256=prep["freeze_sha256"], candidate_version=frozen["candidate"]["version"],
                          started_at=start.isoformat(), ended_at=(start + dt.timedelta(microseconds=1)).isoformat())
            report["resources"].update(input_sha256=ticket["inputs"]["regression"],
                pipeline_sha256=r.pipeline_hash(ticket["artifacts"]), runtime={"version": "fixture-1", "model_digest": "a" * 64})
            for row in report["results"]:
                row["applied"] = True  # reproduce this fixture baseline, including other
            fixtures.rewrite(runs / f"regression-{i}.json", report)
            (runs / f"regression-{i}.process.log").write_text("fixture log", encoding="utf-8")
        result = g.audit(workspace, runs)
        self.assertEqual(result["status"], "REGRESSION_OK")
        self.assertEqual(result["final_evaluation"], "NOT_EVALUATED")
        self.assertTrue(all(not row["changed_ids"] for row in result["comparison"]))
        path = runs / "regression-1.json"
        report = self.v.read_json(path)
        report["results"][0]["predicted"] = "other"
        report["results"][0]["applied"] = False
        fixtures.rewrite(path, report)
        self.assertEqual(g.audit(workspace, runs)["status"], "REGRESSION_REVIEW_REQUIRED")
        report["results"].pop()
        fixtures.rewrite(path, report)
        with self.assertRaisesRegex(g.v.EvidenceError, "ids missing"):
            g.audit(workspace, runs)


if __name__ == "__main__":
    unittest.main()
