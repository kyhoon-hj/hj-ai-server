"""Blind transport/guard/evaluator integration, with a non-model local HTTP stub."""
import ast
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import laya_blind_runner as r
from test_laya_validation import CampaignFixture, rewrite, v


class GuardJob:
    def __init__(self, available=8 * v.GIB, private=0):
        self.host, self.private, self.killed = available, private, 0
    def available(self):
        return self.host
    def private_bytes(self):
        return self.private
    def kill(self):
        self.killed += 1


class GuardAndClassificationTests(unittest.TestCase):
    def test_runtime_boundaries_and_monitor_error_kill_owned_job(self):
        for host, private, violation in ((3 * v.GIB, 6 * v.GIB, False),
                (3 * v.GIB - 1, 0, True), (8 * v.GIB, 6 * v.GIB + 1, True)):
            job = GuardJob(host, private)
            guard = r.MemoryGuard(job, r.time.perf_counter(), io.StringIO())
            guard.sample()
            self.assertEqual(bool(guard.reason), violation)
            self.assertEqual(bool(job.killed), violation)
        job = GuardJob()
        job.private_bytes = lambda: (_ for _ in ()).throw(OSError("probe error"))
        guard = r.MemoryGuard(job, r.time.perf_counter(), io.StringIO())
        guard.sample()
        self.assertEqual(guard.reason, "memory_monitor_error")
        self.assertEqual(job.killed, 1)

    def test_guard_gap_fails_closed(self):
        job = GuardJob()
        guard = r.MemoryGuard(job, 0, io.StringIO())
        with patch.object(r.time, "perf_counter", side_effect=[0, .501]):
            guard.sample()
            guard.sample()
        self.assertEqual(guard.reason, "memory_monitor_gap")

    def classify(self, response=None, error=None):
        class Rules:
            classify_explicit_intent = staticmethod(lambda q: None)
            normalize_request = staticmethod(lambda q: q)
            requires_review = staticmethod(lambda q, predicted=None: False)
        class HTTP:
            def call(self, path, body, timeout):
                self.body = body
                if error:
                    raise error
                return response
        http = HTTP()
        job = type("Job", (), {"alive": lambda self: True})()
        policy = r.v.read_json(Path(__file__).parents[1] / "laya_blind_policy_v11.json")
        return r.classify({"id": "opaque", "query": "sanitized"}, Rules, policy, http, job, .1), http

    def test_timeout_parse_failure_and_threshold_are_holds(self):
        for error, outcome in ((TimeoutError(), "timeout"), (ValueError(), "parse_error")):
            row, _ = self.classify(error=error)
            self.assertEqual((row["predicted"], row["applied"], row["outcome"], row["fallback"]),
                             (None, False, outcome, True))
        for confidence, probability, applied in ((.7, .7, True), (.69, .9, False), (.9, .69, False)):
            response = {"answers": {"intent": {"choice": "product", "confidence": confidence,
                "probabilities": dict.fromkeys(v.CATEGORIES, probability)}}}
            row, http = self.classify(response=response)
            self.assertEqual(row["applied"], applied)
            self.assertEqual(set(http.body["state"]), {"query"})
            self.assertNotIn("query", row)
            self.assertNotIn("expected", row)

    def test_nonfinite_or_unknown_category_is_parse_error(self):
        for choice, confidence in (("unknown", .9), ("product", float("nan")), ("product", True)):
            row, _ = self.classify(response={"answers": {"intent": {"choice": choice, "confidence": confidence,
                "probabilities": dict.fromkeys(v.CATEGORIES, .9)}}})
            self.assertEqual(row["outcome"], "parse_error")

    def test_v11_prompt_constants_match_original_without_importing_cases(self):
        source = Path(__file__).parents[2] / "tmp/laya-benchmark.py"
        if not source.exists():
            self.skipTest("historical local experiment not present")
        constants = {}
        for node in ast.parse(source.read_text(encoding="utf-8")).body:
            if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) and node.targets[0].id in ("criteria", "instructions"):
                constants[node.targets[0].id] = ast.literal_eval(node.value)
        policy = v.read_json(Path(__file__).parents[1] / "laya_blind_policy_v11.json")
        self.assertEqual(policy["criteria"], constants["criteria"])
        self.assertEqual(policy["instructions"], constants["instructions"])

    def test_never_posts_to_unowned_listener(self):
        job = type("Job", (), {"alive": lambda self: True, "owns_listener": lambda self, port: False})()
        http = r.LocalHTTP(job, 11436)
        with patch.object(http.opener, "open") as opened:
            with self.assertRaises(r.RunnerAbort):
                http.call("/v1/systemone", {"state": {"query": "private"}})
            opened.assert_not_called()


class ExportFixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).parents[2] / "work")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "custodian"
        self.fixture = CampaignFixture(self.root)
        self.export = Path(self.temp.name) / "public"
        self.outputs = Path(self.temp.name) / "results"
        self.rules = self.root / "evidence" / "fixture-rules.py"
        self.rules.write_text('def classify_explicit_intent(q): return None\n'
                              'def normalize_request(q): return q\n'
                              'def requires_review(q, predicted=None): return False\n', encoding="utf-8")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        helper = Path(__file__).with_name("laya_stub_service.py").resolve()
        cache = self.root / "evidence" / "model-cache"
        cache.mkdir()
        self.environment = self.root / "evidence" / "environment.json"
        rewrite(self.environment, {"executable": sys.executable, "arguments": ["-B", str(helper)],
            "executable_sha256": v.digest(sys.executable), "support_files": [v.file_record(helper)],
            "models_directory": str(cache), "model": "laya:multilingual", "runtime_version": "fixture-1",
            "port": port, "request_timeout_seconds": 1, "startup_timeout_seconds": 5, "pause_seconds": 0})
        candidate = v.read_json(self.root / "candidate.json")
        for name in ("rules", "preprocessing", "postprocessing"):
            candidate["artifacts"][name] = str(self.rules)
        for name in ("runner", "fallback"):
            candidate["artifacts"][name] = str(Path(r.__file__).resolve())
        candidate["artifacts"]["thresholds"] = str(Path(r.__file__).with_name("laya_blind_policy_v11.json"))
        candidate["artifacts"]["environment"] = str(self.environment)
        rewrite(self.root / "candidate.json", candidate)
        self.fixture.prepare_freeze()
        v.export_blind(self.root, "offline", self.export)
        self.ticket_path = self.export / "execution-ticket.json"

    def test_export_contains_no_gold_paths_or_labels_and_input_rejects_labels(self):
        ticket = r.load_ticket(self.ticket_path)
        raw = self.ticket_path.read_text(encoding="utf-8")
        for name in ("gold.json", "baseline.json", "review-a.csv", "label_policy", "expected"):
            self.assertNotIn(name, raw)
        path = self.export / "inputs" / "representative.json"
        value = v.read_json(path)
        value["cases"][0]["expected"] = "product"
        rewrite(path, value)
        # Even a matching hash cannot make a label-bearing input valid.
        ticket["inputs"]["representative"] = v.digest(path)
        with self.assertRaisesRegex(r.v.EvidenceError, "labels"):
            r.load_input(ticket, "representative", path)

    def test_start_below5GiB_never_starts_service(self):
        class LowJob(GuardJob):
            def __init__(self):
                super().__init__(5 * v.GIB - 1)
            def start(self, *args):
                raise AssertionError("service must not start")
            def close(self):
                pass
        path = self.outputs / "low-memory.json"
        result = r.run(self.ticket_path, self.export / "inputs" / "representative.json", "representative", 1,
                       path, job_factory=LowJob)
        self.assertFalse(result["completed"])
        self.assertEqual(len(result["results"]), 1000)
        self.assertTrue(all(row["outcome"] == "skipped" for row in result["results"]))
        self.assertFalse(path.with_suffix(".process.log").exists())

    def test_existing_port_never_starts_or_attaches_service(self):
        class NeverStart(GuardJob):
            def start(self, *args):
                raise AssertionError("must not start")
            def close(self):
                pass
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", v.read_json(self.environment)["port"]))
            sock.listen()
            result = r.run(self.ticket_path, self.export / "inputs" / "representative.json", "representative", 1,
                           self.outputs / "occupied.json", job_factory=NeverStart)
            self.assertFalse(result["completed"])
            self.assertEqual(result["error"], "OSError")

    def test_runtime_executable_change_prevents_start(self):
        ticket = r.load_ticket(self.ticket_path)
        environment = v.read_json(ticket["artifacts"]["environment"]["path"])
        environment["executable_sha256"] = "0" * 64
        path = self.export / "artifacts" / "environment.json"
        rewrite(path, environment)
        ticket["artifacts"]["environment"] = v.file_record(path)
        with self.assertRaisesRegex(r.v.EvidenceError, "executable hash"):
            r.load_configuration(ticket)

    @unittest.skipUnless(os.name == "nt", "Windows Job integration")
    def test_actual_owned_http_process_to_evaluator_and_no_gold_access(self):
        probe = r.WindowsJob()
        try:
            if probe.available() < 5 * v.GIB:
                self.skipTest("live fixture respects5GiB start guard")
        finally:
            probe.close()
        opened = []
        original = Path.open
        def traced(path, *args, **kwargs):
            opened.append(str(path))
            forbidden = {"gold.json", "baseline.json", "prepared.json", "freeze.json",
                         "collection.csv", "review-a.csv", "review-b.csv", "adjudications.csv"}
            self.assertNotIn(Path(path).name, forbidden)
            return original(path, *args, **kwargs)
        with patch.object(Path, "open", traced):
            result = r.batch(self.ticket_path, self.export / "inputs", self.outputs)
        self.assertTrue(result["complete"], result)
        self.assertTrue(opened)
        bundle_path = self.outputs / "bundle.json"
        # Mandatory human evidence is never manufactured by the runner.
        waiting = v.safe_evaluate(self.root, "offline", bundle_path)
        self.assertEqual(waiting["status"], "WAIT")
        bundle = v.read_json(bundle_path)
        self.assertEqual(sum(map(len, bundle["runs"].values())), 9)
        for paths in bundle["runs"].values():
            for path in paths:
                raw = Path(path).read_text(encoding="utf-8")
                self.assertNotIn('"expected"', raw)
                self.assertNotIn('"query"', raw)
        proof = self.root / "evidence" / "fixture-integration-review.txt"
        proof.write_text("transport fixture only; no live customer contracts tested", encoding="utf-8")
        bundle["integration"].update(reviewer_id="fixture-reviewer", reviewed_at=v.stamp(), evidence=str(proof))
        bundle["integration"]["checks"] = dict.fromkeys(bundle["integration"]["checks"], True)
        bundle_path = self.outputs / "bundle-reviewed.json"
        v.write_json(bundle_path, bundle)
        report = v.safe_evaluate(self.root, "offline", bundle_path)
        # Constant product stub is wrong for 875/1000 synthetic gold labels.
        # This intentionally verifies independent scoring, not a fake model pass.
        self.assertEqual(report["status"], "STOP", report)
        self.assertEqual([(m["N"], m["A"], m["W"], m["B"]) for m in report["sets"]["representative"]],
                         [(1000, 1000, 875, 0)] * 3)
        self.assertTrue(report["repeats_stable"])
        for paths in bundle["runs"].values():
            for path in paths:
                run = v.read_json(path)
                samples = run["resources"]["samples"]
                self.assertGreaterEqual(run["resources"]["available_before_bytes"], 5 * v.GIB)
                self.assertGreaterEqual(min(s["host_available_bytes"] for s in samples), 3 * v.GIB)
                self.assertLessEqual(max(s["tree_private_bytes"] for s in samples), 6 * v.GIB)
        # A completed but differently bound input must be WAIT, not a score.
        changed_path = Path(bundle["runs"]["representative"][0])
        before_raw = changed_path.read_text(encoding="utf-8")
        before = v.read_json(changed_path)
        altered = copy.deepcopy(before)
        altered["resources"]["input_sha256"] = "0" * 64
        rewrite(changed_path, altered)
        self.assertEqual(v.safe_evaluate(self.root, "offline", bundle_path)["status"], "WAIT")
        changed_path.write_text(before_raw, encoding="utf-8")
        evidence_directory = os.environ.get("LAYA_BLIND_TEST_EVIDENCE")
        if evidence_directory:
            target = Path(evidence_directory).resolve()
            workspace = Path(__file__).parents[2] / "work"
            self.assertTrue(target.is_relative_to(workspace.resolve()))
            target.mkdir(parents=True, exist_ok=True)
            summary = {"fixture_only": True, "laya_model_executed": False, "gold_accesses": 0,
                       "http_requests": 5424, "run_files": 9, "independent_score_status": report["status"],
                       "representative_per_repeat": [{key: m[key] for key in ("N", "A", "W", "B", "accuracy")}
                                                     for m in report["sets"]["representative"]],
                       "live_resources": [{"file": Path(path).name,
                           "before_gib": v.read_json(path)["resources"]["available_before_bytes"] / v.GIB,
                           "min_available_gib": min(s["host_available_bytes"] for s in v.read_json(path)["resources"]["samples"]) / v.GIB,
                           "peak_tree_private_mib": max(s["tree_private_bytes"] for s in v.read_json(path)["resources"]["samples"]) / 1024 ** 2}
                           for paths in bundle["runs"].values() for path in paths]}
            v.write_json(target / "integration-summary.json", summary)
            v.write_json(target / "synthetic-evaluator-result.json", report)
            # Preserve raw fixture reports/logs as test evidence, not as final data.
            shutil.copytree(self.outputs, target / "raw-fixture-results")
        with socket.socket() as sock:
            self.assertNotEqual(sock.connect_ex(("127.0.0.1", v.read_json(self.environment)["port"])), 0)


if __name__ == "__main__":
    unittest.main()
