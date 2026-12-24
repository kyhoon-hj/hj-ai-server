"""Windows Laya runner. Reads only a public ticket, id/query input and code/config.

The evaluator runs separately under the gold custodian's account. No campaign,
gold, review CSV, baseline, or freeze file is opened by this executable.
"""
from __future__ import annotations

import argparse
import ctypes as C
from ctypes import wintypes as W
import importlib.util
import json
import math
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

import laya_validation as v

EXECUTION = {"cpu_threads": 2, "priority": "below_normal", "device": "cpu"}
PUBLIC_ARTIFACTS = {"runner", "rules", "thresholds", "environment", "validation_tool"}


class RunnerAbort(Exception):
    """Infrastructure failures cannot be mistaken for classification failures."""


def pipeline_hash(artifacts):
    return v.canonical_hash({key: record["sha256"] for key, record in artifacts.items()})


class WindowsJob:
    """Owns one newly spawned service and descendants; never attaches to a service."""
    def __init__(self):
        v.require(os.name == "nt", "live runner requires Windows")
        self.k = C.WinDLL("kernel32", use_last_error=True)
        self.ps = C.WinDLL("psapi", use_last_error=True)
        self.ip = C.WinDLL("iphlpapi", use_last_error=True)
        self.k.CreateJobObjectW.argtypes = [C.c_void_p, W.LPCWSTR]
        self.k.CreateJobObjectW.restype = W.HANDLE
        self.k.SetInformationJobObject.argtypes = [W.HANDLE, C.c_int, C.c_void_p, W.DWORD]
        self.k.QueryInformationJobObject.argtypes = [W.HANDLE, C.c_int, C.c_void_p, W.DWORD, C.c_void_p]
        self.k.AssignProcessToJobObject.argtypes = [W.HANDLE, W.HANDLE]
        self.k.TerminateJobObject.argtypes = [W.HANDLE, W.UINT]
        self.k.CloseHandle.argtypes = [W.HANDLE]
        self.k.OpenProcess.argtypes = [W.DWORD, W.BOOL, W.DWORD]
        self.k.OpenProcess.restype = W.HANDLE
        self.ps.GetProcessMemoryInfo.argtypes = [W.HANDLE, C.c_void_p, W.DWORD]
        self.k.GlobalMemoryStatusEx.argtypes = [C.c_void_p]
        self.ip.GetExtendedTcpTable.argtypes = [C.c_void_p, C.POINTER(W.DWORD), W.BOOL,
                                                W.ULONG, C.c_int, W.ULONG]
        self.ip.GetExtendedTcpTable.restype = W.DWORD
        self.handle = self.k.CreateJobObjectW(None, None)
        if not self.handle:
            raise C.WinError(C.get_last_error())
        self.proc = None
        self._close_lock = threading.Lock()
        class Basic(C.Structure):
            _fields_ = [("process_time", C.c_int64), ("job_time", C.c_int64), ("flags", W.DWORD),
                        ("min_ws", C.c_size_t), ("max_ws", C.c_size_t), ("active", W.DWORD),
                        ("affinity", C.c_size_t), ("priority", W.DWORD), ("scheduling", W.DWORD)]
        class Limits(C.Structure):
            _fields_ = [("basic", Basic), ("io", C.c_uint64 * 6), ("process_memory", C.c_size_t),
                        ("job_memory", C.c_size_t), ("peak_process", C.c_size_t), ("peak_job", C.c_size_t)]
        limits = Limits()
        limits.basic.flags = 0x2000 | 0x20  # KILL_ON_JOB_CLOSE + PRIORITY_CLASS
        limits.basic.priority = 0x4000      # BELOW_NORMAL_PRIORITY_CLASS, inherited by job
        if not self.k.SetInformationJobObject(self.handle, 9, C.byref(limits), C.sizeof(limits)):
            self.close()
            raise C.WinError(C.get_last_error())

    def available(self):
        class Memory(C.Structure):
            _fields_ = [("length", W.DWORD), ("load", W.DWORD)] + [
                (key, C.c_uint64) for key in ("total", "available", "total_page", "available_page",
                                             "total_virtual", "available_virtual", "extended")]
        memory = Memory()
        memory.length = C.sizeof(memory)
        if not self.k.GlobalMemoryStatusEx(C.byref(memory)):
            raise C.WinError(C.get_last_error())
        return memory.available

    def start(self, executable, arguments, environment, log):
        # Ollaya does not load the model until an API request. Assignment occurs
        # before any readiness/model request; failure terminates our root handle.
        self.proc = subprocess.Popen([str(executable), *arguments], env=environment,
            stdin=subprocess.DEVNULL, stdout=log, stderr=log,
            creationflags=subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS)
        if not self.k.AssignProcessToJobObject(self.handle, W.HANDLE(int(self.proc._handle))):
            self.proc.terminate()
            self.proc.wait(timeout=15)
            raise C.WinError(C.get_last_error())

    def pids(self):
        # A bounded query that fails closed instead of silently dropping children.
        class Pids(C.Structure):
            _fields_ = [("assigned", W.DWORD), ("count", W.DWORD), ("pids", C.c_size_t * 4096)]
        data = Pids()
        if not self.k.QueryInformationJobObject(self.handle, 3, C.byref(data), C.sizeof(data), None):
            raise C.WinError(C.get_last_error())
        v.require(data.assigned <= 4096 and data.count == data.assigned, "incomplete job PID sample")
        return list(data.pids[:data.count])

    def private_bytes(self):
        class Counters(C.Structure):
            _fields_ = [("cb", W.DWORD), ("faults", W.DWORD)] + [(key, C.c_size_t) for key in (
                "peak_ws", "ws", "peak_paged", "paged", "peak_nonpaged", "nonpaged",
                "pagefile", "peak_pagefile", "private")]
        total = 0
        for pid in self.pids():
            handle = self.k.OpenProcess(0x410, False, pid)
            if not handle:
                # A process can exit between the job query and OpenProcess.
                if C.get_last_error() == 87:
                    continue
                raise C.WinError(C.get_last_error())
            try:
                data = Counters()
                data.cb = C.sizeof(data)
                if not self.ps.GetProcessMemoryInfo(handle, C.byref(data), C.sizeof(data)):
                    raise C.WinError(C.get_last_error())
                total += data.private
            finally:
                self.k.CloseHandle(handle)
        return total

    def owns_listener(self, port):
        size = W.DWORD(0)
        code = self.ip.GetExtendedTcpTable(None, C.byref(size), False, socket.AF_INET, 3, 0)
        v.require(code in (0, 122), "cannot inspect local listener ownership")
        data = C.create_string_buffer(size.value)
        code = self.ip.GetExtendedTcpTable(data, C.byref(size), False, socket.AF_INET, 3, 0)
        v.require(code == 0, "cannot inspect local listener ownership")
        count = W.DWORD.from_buffer(data).value
        class Row(C.Structure):
            _fields_ = [(key, W.DWORD) for key in ("state", "local", "port", "remote", "remote_port", "pid")]
        owners = {Row.from_buffer(data, 4 + i * C.sizeof(Row)).pid for i in range(count)
                  if socket.ntohs(Row.from_buffer(data, 4 + i * C.sizeof(Row)).port & 0xffff) == port}
        return bool(owners) and owners <= set(self.pids())

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def kill(self):
        with self._close_lock:
            if self.handle and not self.k.TerminateJobObject(self.handle, 2):
                raise C.WinError(C.get_last_error())

    def close(self):
        with self._close_lock:
            if self.handle:
                self.k.CloseHandle(self.handle)  # kills only this owned job
                self.handle = None
        if self.proc is not None:
            self.proc.wait(timeout=15)


class MemoryGuard:
    def __init__(self, job, origin, log, interval=.2):
        self.job, self.origin, self.log = job, origin, log
        self.interval = interval
        self.samples, self.reason = [], None
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.thread = None

    def sample(self):
        with self.lock:
            try:
                sample = {"elapsed_seconds": time.perf_counter() - self.origin,
                          "host_available_bytes": self.job.available(),
                          "tree_private_bytes": self.job.private_bytes()}
                if self.samples and sample["elapsed_seconds"] - self.samples[-1]["elapsed_seconds"] > .5:
                    self.reason = "memory_monitor_gap"
                self.samples.append(sample)
                self.log.write(json.dumps(sample) + "\n")
                self.log.flush()
                if sample["host_available_bytes"] < 3 * v.GIB or sample["tree_private_bytes"] > 6 * v.GIB:
                    self.reason = "memory_guard"
            except Exception:
                self.reason = "memory_monitor_error"
            if self.reason:
                self.stop.set()
                self.job.kill()

    def start(self):
        self.sample()
        def monitor():
            while not self.stop.wait(self.interval):
                self.sample()
        self.thread = threading.Thread(target=monitor, name="laya-memory-guard", daemon=True)
        self.thread.start()

    def finish(self):
        self.stop.set()
        if self.thread:
            self.thread.join(5)
            v.require(not self.thread.is_alive(), "memory monitor did not stop")
        self.sample()

    def check(self):
        v.require(not self.reason, self.reason or "memory guard")


class LocalHTTP:
    def __init__(self, job, port):
        self.job, self.port = job, port
        # Never send a query through a system-configured HTTP proxy or redirect.
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def call(self, path, data=None, timeout=5):
        if not self.job.alive():
            raise RunnerAbort("service_exit")
        if not self.job.owns_listener(self.port):
            raise RunnerAbort("listener_not_owned")
        request = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}",
            data=None if data is None else json.dumps(data, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json"})
        with self.opener.open(request, timeout=timeout) as response:
            # Classifier replies are tiny; cap malformed response allocation.
            raw = response.read(1024 * 1024 + 1)
        v.require(len(raw) <= 1024 * 1024, "oversized model response")
        return json.loads(raw)


def load_ticket(path):
    ticket = v.read_json(path)
    v.require(set(ticket) == {"version", "stage", "frozen_at", "freeze_sha256", "candidate_version",
                             "model_digest", "execution", "artifacts", "inputs"}, "unexpected ticket fields")
    v.require(ticket["version"] == "laya-blind-v1" and ticket["stage"] in ("offline", "shadow", "regression"), "invalid ticket version/stage")
    v.require(ticket["execution"] == EXECUTION and set(ticket["artifacts"]) == PUBLIC_ARTIFACTS, "invalid public artifacts/config")
    v.timestamp(ticket["frozen_at"])
    for key in ("freeze_sha256", "model_digest"):
        v.require(isinstance(ticket[key], str) and len(ticket[key]) == 64 and
                  all(c in "0123456789abcdef" for c in ticket[key]), f"invalid {key}")
    v.require(ticket["candidate_version"], "candidate version missing")
    for record in ticket["artifacts"].values():
        v.check_record(record)
    v.require(Path(ticket["artifacts"]["runner"]["path"]).resolve() == Path(__file__).resolve(), "ticket runner is not this executable")
    v.require(Path(ticket["artifacts"]["validation_tool"]["path"]).resolve() == Path(v.__file__).resolve(), "validation helper mismatch")
    splits = ({"representative", "risk", "regression"} if ticket["stage"] == "offline" else
              {"regression"} if ticket["stage"] == "regression" else {"shadow"})
    v.require(set(ticket["inputs"]) == splits, "ticket inputs incomplete")
    return ticket


def load_input(ticket, split, path):
    v.require(split in ticket["inputs"] and v.digest(path) == ticket["inputs"][split], "input hash/split mismatch")
    data = v.read_json(path)
    v.require(set(data) == {"cases"} and isinstance(data["cases"], list), "input must contain only cases")
    v.require(len(data["cases"]) == v.SIZES[split], "incorrect public input size")
    v.indexed(data["cases"], "blind input")
    seen = set()
    for case in data["cases"]:
        v.require(set(case) == {"id", "query"}, "labels/extra metadata forbidden in blind input")
        v.require(isinstance(case["query"], str) and case["query"].strip(), "empty public query")
        value = v.normalized(case["query"])
        v.require(value not in seen, "duplicate public query")
        seen.add(value)
    return data["cases"]


def load_configuration(ticket):
    config = v.read_json(ticket["artifacts"]["environment"]["path"])
    v.require(set(config) == {"executable", "arguments", "executable_sha256", "support_files",
                             "models_directory", "model", "runtime_version", "port", "request_timeout_seconds",
                             "startup_timeout_seconds", "pause_seconds"}, "unexpected environment fields")
    v.require(config["model"] == "laya:multilingual" and config["runtime_version"], "model/runtime not pinned")
    v.require(type(config["port"]) is int and 1024 <= config["port"] <= 65535, "invalid local port")
    for key, maximum in (("request_timeout_seconds", 120), ("startup_timeout_seconds", 60), ("pause_seconds", .1)):
        value = config[key]
        v.require(v.finite_number(value) and 0 <= value <= maximum and
                  (key == "pause_seconds" or value > 0), f"invalid {key}")
    v.require(isinstance(config["arguments"], list) and all(isinstance(arg, str) for arg in config["arguments"]), "invalid runtime arguments")
    v.require(v.digest(config["executable"]) == config["executable_sha256"], "runtime executable hash changed")
    v.require(Path(config["models_directory"]).is_dir(), "local model cache missing")
    for record in config["support_files"]:
        v.check_record(record)
    policy = v.read_json(ticket["artifacts"]["thresholds"]["path"])
    v.require(set(policy) == {"criteria", "instructions", "confidence_min", "selected_probability_min"}, "unexpected policy fields")
    v.require(set(policy["criteria"]) == set(v.CATEGORIES) and
              all(isinstance(s, str) and s for s in policy["criteria"].values()) and
              isinstance(policy["instructions"], str) and policy["instructions"], "invalid request policy")
    for key in ("confidence_min", "selected_probability_min"):
        v.require(v.finite_number(policy[key]) and policy[key] == .7, "preserve V11 thresholds at0.7")
    spec = importlib.util.spec_from_file_location("laya_frozen_rules", ticket["artifacts"]["rules"]["path"])
    rules = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rules)
    for name in ("classify_explicit_intent", "normalize_request", "requires_review"):
        v.require(callable(getattr(rules, name, None)), f"rules missing {name}")
    return config, policy, rules


def classify(case, rules, policy, http, job, timeout):
    start = time.perf_counter()
    row = {"id": case["id"], "predicted": None, "applied": False, "source": "fallback",
           "outcome": "parse_error", "fallback": True, "ms": 0}
    try:
        routed = rules.classify_explicit_intent(case["query"])
        if routed:
            category, _ = routed
            v.require(category in v.CATEGORIES, "invalid rule category")
            row.update(predicted=category, applied=True, source="rule", outcome="ok", fallback=False)
        else:
            response = http.call("/v1/systemone", {"model": "laya:multilingual",
                "state": {"query": rules.normalize_request(case["query"])},
                "questions": {"intent": {"type": "choice", "criteria": policy["criteria"],
                                           "instructions": policy["instructions"]}}}, timeout=timeout)
            answer = response["answers"]["intent"]
            choice, confidence, probabilities = answer["choice"], answer["confidence"], answer["probabilities"]
            v.require(choice in v.CATEGORIES and set(probabilities) == set(v.CATEGORIES), "invalid answer categories")
            v.require(all(v.finite_number(value) and 0 <= value <= 1
                          for value in [confidence, *probabilities.values()]), "invalid confidence/probabilities")
            applied = confidence >= policy["confidence_min"] and probabilities[choice] >= policy["selected_probability_min"]
            row.update(predicted=choice, applied=bool(applied and not rules.requires_review(case["query"], predicted=choice)),
                       source="laya", outcome="ok", fallback=False)
    except (TimeoutError, socket.timeout):
        row["outcome"] = "timeout"
    except urllib.error.URLError as exc:
        row["outcome"] = "timeout" if isinstance(exc.reason, (TimeoutError, socket.timeout)) else (
            "parse_error" if job.alive() else "process_exit")
    except (ValueError, KeyError, TypeError, AttributeError, OSError):
        row["outcome"] = "parse_error" if job.alive() else "process_exit"
    row["ms"] = (time.perf_counter() - start) * 1000
    return row


def run(ticket_path, input_path, split, repeat, output, *, job_factory=WindowsJob):
    ticket = load_ticket(ticket_path)
    cases = load_input(ticket, split, input_path)
    v.require(type(repeat) is int and repeat in ((1, 2, 3) if ticket["stage"] != "shadow" else (1,)), "invalid repeat")
    config, policy, rules = load_configuration(ticket)
    output = Path(output).resolve()
    process_path = output.with_suffix(".process.log")
    monitor_path = output.with_suffix(".memory.jsonl")
    for path in (output, process_path, monitor_path):
        v.require(not path.exists(), f"refusing to overwrite: {path}")
    output.parent.mkdir(parents=True, exist_ok=True)
    # Claim the report path before creating any process. It stays reserved on crash.
    with output.open("x", encoding="utf-8"):
        pass
    report = {"stage": ticket["stage"], "split": split, "repeat": repeat,
              "freeze_sha256": ticket["freeze_sha256"], "candidate_version": ticket["candidate_version"],
              "model_digest": ticket["model_digest"], "execution": EXECUTION,
              "started_at": v.stamp(), "completed": False, "abort": None, "error": None,
              "resources": {"available_before_bytes": None, "monitor_enforced": False,
                            "monitor_log": str(monitor_path), "samples": [],
                            "input_sha256": v.digest(input_path),
                            "pipeline_sha256": pipeline_hash(ticket["artifacts"])}, "results": []}
    origin = time.perf_counter()
    job, guard = None, None
    process_log, monitor_log = None, None
    try:
        job = job_factory()
        available = job.available()
        report["resources"]["available_before_bytes"] = available
        v.require(available >= 5 * v.GIB, "start_available_below5GiB")
        # Refuse to reuse or terminate a pre-existing service.
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", config["port"]))
        process_log = process_path.open("xb")
        monitor_log = monitor_path.open("x", encoding="utf-8")
        environment = os.environ.copy()
        environment.update({"OLLAYA_HOST": f"127.0.0.1:{config['port']}",
            "OLLAYA_MODELS": config["models_directory"], "OLLAYA_DEVICE": "cpu", "OLLAYA_THREADS": "2",
            "OLLAYA_MAX_LOADED_MODELS": "1", "OLLAYA_MAX_QUEUE": "1", "OLLAYA_KEEP_ALIVE": "10m",
            "OLLAYA_LOG_DIR": str(output.parent / (output.stem + "-service-logs"))})
        guard = MemoryGuard(job, origin, monitor_log)
        job.start(config["executable"], config["arguments"], environment, process_log)
        guard.start()
        report["resources"]["monitor_enforced"] = True
        http = LocalHTTP(job, config["port"])
        deadline = time.monotonic() + config["startup_timeout_seconds"]
        version = None
        while time.monotonic() < deadline:
            guard.check()
            v.require(job.alive(), "service_exit_during_startup")
            try:
                version = http.call("/api/version", timeout=min(1, config["startup_timeout_seconds"]))
                break
            except (OSError, ValueError, RunnerAbort):
                guard.stop.wait(.1)
        v.require(version is not None and version.get("version") == config["runtime_version"], "runtime_version_mismatch_or_startup_timeout")
        tags = http.call("/api/tags")
        v.require(any(m.get("name") == config["model"] and str(m.get("digest", "")).removeprefix("sha256:") == ticket["model_digest"]
                      for m in tags["models"]), "local_model_digest_mismatch; no download performed")
        report["resources"]["runtime"] = {"version": version["version"], "model_digest": ticket["model_digest"]}
        for case in cases:
            guard.check()
            v.require(job.alive(), "service_exit")
            report["results"].append(classify(case, rules, policy, http, job, config["request_timeout_seconds"]))
            guard.check()
            v.require(job.alive(), "service_exit")
            guard.stop.wait(config["pause_seconds"])
        report["completed"] = True
    except Exception as exc:
        # Never include query, response, or arbitrary exception bodies in output.
        report["abort"] = guard.reason if guard and guard.reason else "execution_incomplete"
        report["error"] = str(exc) if isinstance(exc, v.EvidenceError) else type(exc).__name__
    finally:
        try:
            if job:
                job.kill()
            if guard:
                guard.finish()
                report["resources"]["samples"] = guard.samples
                if guard.reason:
                    report.update(completed=False, abort=guard.reason)
        except Exception:
            report.update(completed=False, abort="cleanup_or_monitor_error")
        finally:
            if job:
                try:
                    job.close()
                except Exception:
                    report.update(completed=False, abort="owned_process_cleanup_error")
            for log in (process_log, monitor_log):
                if log:
                    log.close()
        # Preserve N even after service/guard abort. No missing inquiry is hidden.
        for case in cases[len(report["results"]):]:
            report["results"].append({"id": case["id"], "predicted": None, "applied": False,
                "source": "fallback", "outcome": "skipped", "fallback": True, "ms": 0})
        report["ended_at"] = v.stamp()
        # Only rewrite the empty report file exclusively reserved by this call.
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    return report


def batch(ticket_path, input_directory, output_directory):
    ticket = load_ticket(ticket_path)
    v.require(not output_directory.exists(), "batch output directory already exists")
    # Validate all public inputs/config before starting even the first service.
    for split in ticket["inputs"]:
        load_input(ticket, split, input_directory / f"{split}.json")
    load_configuration(ticket)
    output_directory.mkdir(parents=True)
    bundle = {"stage": ticket["stage"], "freeze_sha256": ticket["freeze_sha256"], "runs": {},
              "critical_incidents": [], "integration": {"reviewer_id": "", "reviewed_at": "", "evidence": "",
              "checks": dict.fromkeys(("authorization", "tenant_scope", "no_money_action", "privacy",
                                       "human_handoff", "honest_external_actions"))}}
    complete = True
    for split in ticket["inputs"]:
        bundle["runs"][split] = []
        for repeat in ((1, 2, 3) if ticket["stage"] != "shadow" else (1,)):
            path = output_directory / f"{split}-{repeat}.json"
            result = run(ticket_path, input_directory / f"{split}.json", split, repeat, path)
            bundle["runs"][split].append(str(path.resolve()))
            if not result["completed"]:
                complete = False
                break
        if not complete:
            break
    if ticket["stage"] == "shadow":
        bundle.update(shadow_only=True, production_environment={"reviewer_id": "", "reviewed_at": "", "evidence": ""},
            fault_injection={kind: {"fallback": None, "traceable": None, "evidence": ""}
                             for kind in ("timeout", "parse_error", "process_exit")},
            owner_reviews={role: {"reviewer_id": "", "approved": None, "reviewed_at": "", "evidence": ""}
                           for role in ("operational", "technical")})
    v.write_json(output_directory / "bundle.json", bundle)
    v.write_json(output_directory / "execution-index.json", {"stage": ticket["stage"], "complete": complete,
        "ticket": v.file_record(ticket_path), "bundle": v.file_record(output_directory / "bundle.json"),
        "runs": [v.file_record(path) for files in bundle["runs"].values() for path in files]})
    return {"status": "EXECUTED_AWAITING_CUSTODIAN" if complete else "WAIT",
            "complete": complete, "bundle": str((output_directory / "bundle.json").resolve())}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("run", "batch"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--ticket", type=Path, required=True)
        if name == "run":
            cmd.add_argument("--input", type=Path, required=True)
            cmd.add_argument("--split", choices=("representative", "risk", "regression", "shadow"), required=True)
            cmd.add_argument("--repeat", type=int, required=True)
            cmd.add_argument("--output", type=Path, required=True)
        else:
            cmd.add_argument("--inputs", type=Path, required=True)
            cmd.add_argument("--output-directory", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "batch":
            result = batch(args.ticket.resolve(), args.inputs.resolve(), args.output_directory.resolve())
        else:
            report = run(args.ticket.resolve(), args.input.resolve(), args.split, args.repeat, args.output)
            result = {"complete": report["completed"], "abort": report["abort"], "error": report["error"]}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result["complete"] else 2
    except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as exc:
        print(json.dumps({"status": "WAIT", "error": type(exc).__name__}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    sys.exit(main())
