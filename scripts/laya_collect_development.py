"""Read supplied parking inquiry exports; redact and isolate development data.

Run with the bundled Python/openpyxl runtime. No workbook writes, model calls,
database access, inferred gold labels, or production data changes.
"""
from __future__ import annotations

import argparse
import collections
import csv
import datetime as dt
import difflib
import hashlib
import hmac
from html import unescape
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import secrets
import sys
import unicodedata

import laya_validation as v

HEADERS = ("문의번호", "문의등록일", "회원구분", "회원ID", "작성자", "이메일", "휴대폰",
           "카테고리", "주차장", "상품", "차량번호", "추가연락처", "제목", "문의내용", "처리상태",
           "답변내용", "답변작성자", "답변일")
KEY_FIELDS = {"회원ID": "member", "이메일": "email", "휴대폰": "phone", "추가연락처": "phone", "차량번호": "vehicle"}
PLACEHOLDERS = {"작성자": "[이름]", "회원ID": "[회원ID]", "이메일": "[이메일]", "휴대폰": "[전화번호]",
                "추가연락처": "[전화번호]", "차량번호": "[차량번호]", "주차장": "[주차장]", "문의번호": "[문의번호]"}
EMPTY = {"", "-", "--", "없음", "미등록", "선택안함", "비회원", "익명", "고객", "관리자", "고객센터", "null", "none"}
PATTERNS = [
    ("resident_number", re.compile(r"(?<!\d)\d{6}\s*[- ]\s*[1-8]\d{6}(?!\d)"), "[주민식별번호]"),
    ("email", re.compile(r"[\w.+%-]+@[\w.-]+\.[\w.-]{2,}", re.I), "[이메일]"),
    ("phone", re.compile(r"(?<!\d)(?:\+82[- .]?(?:0)?|0)(?:1[016789]|2|[3-6][1-5])[- .]?[\d*＊xX]{3,4}[- .]?[\d*＊xX]{4}(?!\d)"), "[전화번호]"),
    ("vehicle", re.compile(r"(?:[가-힣]{2}\s*)?\d{2,3}\s*[가-힣]\s*\d{4}"), "[차량번호]"),
    ("url", re.compile(r"(?:https?://|www\.)[^\s<>]+", re.I), "[링크]"),
    ("unit", re.compile(r"(?:[A-Za-z가-힣]|\d{1,4})\s*동\s*[-/ ]?\s*\d{1,5}\s*호(?:실)?"), "[동호수]"),
    ("unit", re.compile(r"(?<!\d)\d{1,4}\s*(?:동|호실|호)(?![가-힣])"), "[동호수]"),
    ("address", re.compile(r"[가-힣A-Za-z0-9]+(?:대로|로|길)\s*\d+(?:\s*-\s*\d+)?(?:\s*\d+\s*(?:층|호|동))?"), "[주소]"),
    ("name_context", re.compile(r"((?:성함|성명|이름|예금주|신청자|담당자)[은는]?\s*[:：=]?\s*)([가-힣]{2,6}?)(?=입니다|이고|으로|[,.\s]|$)"), r"\1[이름]"),
    ("identifier_context", re.compile(r"((?:아이디|회원\s*ID|ID|계정번호|예약번호|주문번호|문의번호|거래번호)\s*[:：=]\s*)[A-Za-z0-9_.@-]+", re.I), r"\1[식별번호]"),
    ("account", re.compile(r"(?<!\d)\d{2,6}[- ]\d{2,8}[- ]\d{2,8}(?:[- ]\d{2,8})?(?!\d)"), "[계좌또는식별번호]"),
    ("identifier", re.compile(r"(?<![\w])(?=[A-Za-z0-9_-]{7,}(?![\w]))(?=[A-Za-z0-9_-]*\d)[A-Za-z][A-Za-z0-9_-]{6,}(?![\w])"), "[식별번호]"),
]


class PlainText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts, self.skip = [], 0
    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.skip += 1
        if tag in ("br", "p", "div", "li"):
            self.parts.append("\n")
    def handle_endtag(self, tag):
        if tag in ("script", "style") and self.skip:
            self.skip -= 1
        if tag in ("p", "div", "li"):
            self.parts.append("\n")
    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)


def text(value):
    return unicodedata.normalize("NFKC", str(value or "")).strip()


def plain(value):
    value = unescape(text(value))
    if re.search(r"</?(?:p|div|br|span|script|style|li)\b", value, re.I):
        parser = PlainText()
        parser.feed(value)
        value = "".join(parser.parts)
    return re.sub(r"[ \t]+", " ", value).strip()


def canonical(value):
    return re.sub(r"[^0-9a-z가-힣]", "", text(value).casefold())


def template(value):
    return re.sub(r"\d+", "#", canonical(value))


def tag(key, namespace, value):
    return hmac.new(key, (namespace + "\0" + value).encode(), hashlib.sha256).hexdigest()


def meaningful(value):
    value = text(value)
    return value.casefold() not in EMPTY and len(value) >= 2


def read_exports(paths):
    # Existing bundled analysis dependency; never save or modify workbooks.
    from openpyxl import load_workbook
    rows, sources = [], []
    for path in paths:
        source = v.file_record(path)
        workbook = load_workbook(path, read_only=True, data_only=False)
        try:
            sheet = workbook.worksheets[0]
            header = tuple(c.value for c in next(sheet.iter_rows(min_row=6, max_row=6)))
            v.require(header == HEADERS, f"unexpected source columns: {path.name}")
            count = 0
            for number, cells in enumerate(sheet.iter_rows(min_row=7), 7):
                if not any(c.value is not None for c in cells):
                    continue
                v.require(not any(c.data_type == "f" for c in cells), "source data contains formulas; manual extraction needed")
                row = {name: cell.value for name, cell in zip(header, cells)}
                row["_file"], row["_row"], row["_sheet"] = path.name, number, sheet.title
                row["_source_sha"] = source["sha256"]
                value = row["문의등록일"]
                parsed = value if isinstance(value, dt.datetime) else dt.datetime.fromisoformat(text(value))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=dt.timezone(dt.timedelta(hours=9)))
                row["_time"] = parsed.isoformat()
                row["_month"] = parsed.strftime("%Y-%m")
                v.require(meaningful(row["문의번호"]), "source event id missing")
                rows.append(row)
                count += 1
            source.update(sheet=sheet.title, header_row=6, data_rows=count)
            sources.append(source)
        finally:
            workbook.close()
    return rows, sources


def redactor(rows):
    # Also mask names/facilities mentioned in a different customer's text.
    global_terms = {}
    for row in rows:
        for field in ("작성자", "주차장"):
            value = text(row[field])
            if meaningful(value) and len(value) >= 3:
                global_terms[value] = PLACEHOLDERS[field]
    ordered = sorted(global_terms, key=len, reverse=True)
    pattern = re.compile("|".join(re.escape(s) for s in ordered)) if ordered else None
    def redact(value, row):
        value, counts = plain(value), collections.Counter()
        # Own structured identifiers first, longest first, without copying them out.
        own = [(text(row[field]), replacement) for field, replacement in PLACEHOLDERS.items() if meaningful(row[field])]
        for original, replacement in sorted(own, key=lambda pair: len(pair[0]), reverse=True):
            if original in value:
                n = value.count(original)
                value = value.replace(original, replacement)
                counts["source_identifier"] += n
        if pattern:
            value, n = pattern.subn(lambda m: global_terms[m[0]], value)
            counts["source_name_or_facility"] += n
        for name, rule, replacement in PATTERNS:
            value, n = rule.subn(replacement, value)
            counts[name] += n
        # Remaining long numeric strings are identifiers unless explicitly amounts/years.
        def number(match):
            following = value[match.end():match.end() + 5]
            if re.match(r"\s*(?:원|만원|년)", following):
                return match[0]
            counts["long_numeric_identifier"] += 1
            return "[식별번호]"
        value = re.sub(r"(?<!\d)\d{4,}(?!\d)", number, value)
        value = re.sub(r"\n{3,}", "\n\n", value).strip()
        return value, {k: n for k, n in counts.items() if n}
    return redact


def grams(value):
    value = template(value)
    return {value[i:i + 5] for i in range(max(0, len(value) - 4))}


def near(a, b):
    # Conservative grouping; not a semantic equivalence or label decision.
    a, b = template(a), template(b)
    if a == b:
        return True
    if min(len(a), len(b)) < 20 or min(len(a), len(b)) / max(len(a), len(b)) < .8:
        return False
    ga, gb = grams(a), grams(b)
    score = len(ga & gb) / len(ga | gb) if ga or gb else 0
    return score >= .85 or (score >= .65 and difflib.SequenceMatcher(None, a, b, autojunk=False).ratio() >= .93)


def simhash(value):
    weights = [0] * 64
    for gram in grams(value):
        number = int.from_bytes(hashlib.blake2b(gram.encode(), digest_size=8).digest(), "big")
        for bit in range(64):
            weights[bit] += 1 if number & (1 << bit) else -1
    return sum(1 << bit for bit, weight in enumerate(weights) if weight > 0)


class Union:
    def __init__(self, size):
        self.parents = list(range(size))
    def root(self, value):
        while value != self.parents[value]:
            self.parents[value] = self.parents[self.parents[value]]
            value = self.parents[value]
        return value
    def join(self, a, b):
        a, b = self.root(a), self.root(b)
        self.parents[max(a, b)] = min(a, b)


def entity_tags(row, key):
    result = []
    for field, namespace in KEY_FIELDS.items():
        if meaningful(row[field]):
            value = canonical(row[field])
            if value:
                result.append(tag(key, namespace, value))
    return sorted(set(result))


def fingerprints(row, key, redact):
    title, title_counts = redact(row["제목"], row)
    body, body_counts = redact(row["문의내용"], row)
    query = "제목: " + title + "\n문의: " + body
    variants = [query]
    if len(canonical(body)) >= 12:
        variants.append(body)
    counts = collections.Counter(title_counts) + collections.Counter(body_counts)
    return {"query": query, "variants": variants, "redactions": dict(counts),
            "event": tag(key, "event", canonical(row["문의번호"])), "entities": entity_tags(row, key)}


def build_groups(records):
    union, seen, buckets = Union(len(records)), {}, collections.defaultdict(set)
    candidate_pairs = set()
    for i, record in enumerate(records):
        keys = ["event:" + record["event"], *("entity:" + s for s in record["entities"])]
        keys += ["text:" + template(q) for q in record["variants"]]
        for key in keys:
            if key in seen:
                union.join(i, seen[key])
            else:
                seen[key] = i
        for value in record["variants"]:
            fingerprint = simhash(value)
            for band in range(8):
                key = (band, (fingerprint >> (band * 8)) & 255)
                for j in buckets[key]:
                    if j != i:
                        candidate_pairs.add((j, i))
                buckets[key].add(i)
    near_links = 0
    for a, b in sorted(candidate_pairs):
        if union.root(a) != union.root(b) and any(near(x, y) for x in records[a]["variants"] for y in records[b]["variants"]):
            union.join(a, b)
            near_links += 1
    return union, near_links


def csv_file(path, fields, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def write_jsonl(path, rows):
    with path.open("x", encoding="utf-8") as stream:
        for row in rows:
            stream.write(json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n")


def collect(paths, destination, final_collection, regression, seed, app_id):
    v.require(not destination.exists(), "development extraction already exists")
    raw, sources = read_exports(paths)
    v.require(raw, "no source inquiries")
    destination.mkdir(parents=True)
    private = destination / "private"
    private.mkdir()
    key = secrets.token_bytes(32)
    with (private / "pseudonym-key.bin").open("xb") as stream:
        stream.write(key)
    os.chmod(private / "pseudonym-key.bin", 0o600)
    redact = redactor(raw)
    records = [fingerprints(row, key, redact) for row in raw]
    union, near_links = build_groups(records)
    groups = collections.defaultdict(list)
    for i in range(len(raw)):
        groups[union.root(i)].append(i)
    known = [c["query"] for c in v.read_json(regression)["cases"]]
    existing_final = [row for row in v.rows(final_collection, v.COLLECTION)
                      if row["split"] in ("representative", "risk", "shadow")]
    forbidden = [row["query"] for row in existing_final]
    blocked = {}
    for group, indices in groups.items():
        variants = [q for i in indices for q in records[i]["variants"]]
        reason = None
        if any(any(near(q, f) for f in forbidden) for q in variants):
            reason = "existing_final_overlap"
        elif any(any(near(q, k) for k in known) for q in variants):
            reason = "known_regression_overlap"
        if reason:
            blocked[group] = reason
    # Month-proportional, deterministic ranking, one inquiry per group. No labels/models.
    months = collections.Counter(row["_month"] for row in raw)
    quotas = {month: int(200 * count / len(raw)) for month, count in months.items()}
    for month in sorted(months, key=lambda m: (-(200 * months[m] / len(raw) - quotas[m]), m))[:200 - sum(quotas.values())]:
        quotas[month] += 1
    selected, selected_groups = [], set()
    for month in sorted(months):
        candidates = sorted((i for i, row in enumerate(raw) if row["_month"] == month),
                            key=lambda i: hashlib.sha256((seed + records[i]["event"]).encode()).hexdigest())
        for i in candidates:
            group = union.root(i)
            if quotas[month] == 0:
                break
            if group in blocked or group in selected_groups:
                continue
            if len(canonical(records[i]["query"])) < 12:
                continue
            selected.append(i)
            selected_groups.add(group)
            quotas[month] -= 1
    # Fill any month shortfall from remaining groups; report the actual distribution.
    if len(selected) < 200:
        for i in sorted(range(len(raw)), key=lambda i: hashlib.sha256((seed + records[i]["event"]).encode()).hexdigest()):
            group = union.root(i)
            if group not in blocked and group not in selected_groups and len(canonical(records[i]["query"])) >= 12:
                selected.append(i)
                selected_groups.add(group)
                if len(selected) == 200:
                    break
    group_ids = {group: "grp-" + tag(key, "group", min(records[i]["event"] for i in indices))[:24]
                 for group, indices in groups.items()}
    output, queue = [], []
    for i in selected:
        row, record = raw[i], records[i]
        identifier = "dev-" + record["event"][:24]
        output.append({"id": identifier, "split": "development", "query": record["query"], "source": "real",
            "app_id": app_id, "collected_at": row["_time"], "event_id": "evt-" + record["event"][:24],
            "group_id": group_ids[union.root(i)], "risk_tag": "", "pii_reviewer": "", "pii_reviewed_at": ""})
        flags = ["two_independent_labels_required", "human_privacy_review_required", "parking_label_policy_required"]
        if any(word in record["query"] for word in ("동호수", "세대", "아파트", "내부정기권")):
            flags.append("housing_unit_context")
        if any(word in record["query"] for word in ("그거", "이거", "해당", "첨부")) or len(canonical(plain(row["문의내용"]))) < 20:
            flags.append("context_or_attachment_check")
        if any(word in record["query"] for word in ("환불", "결제", "자동연장", "취소")):
            flags.append("payment_refund_renewal_boundary")
        if any(word in record["query"] for word in ("계좌", "은행", "예금주")):
            flags.append("banking_context_privacy_check")
        queue.append({"id": identifier, "privacy_status": "automated_redaction_only",
            "gold_status": "pending_two_independent_reviewers", "flags": ";".join(flags),
            "redactions": json.dumps(record["redactions"], ensure_ascii=False), "notes": ""})
    csv_file(destination / "development/collection.csv", v.COLLECTION, output)
    for name in ("review-a.csv", "review-b.csv"):
        csv_file(destination / "development" / name, v.REVIEWS,
                 [{**dict.fromkeys(v.REVIEWS, ""), "id": row["id"]} for row in output])
    csv_file(destination / "development/adjudications.csv", v.ADJUDICATION, [])
    csv_file(destination / "development/review-queue.csv", ("id", "privacy_status", "gold_status", "flags", "redactions", "notes"), queue)
    ledger = []
    for i, row in enumerate(raw):
        group = union.root(i)
        assignment = "development_blocked" if group in selected_groups else blocked.get(group, "unassigned")
        record = records[i]
        ledger.append({"source_sha256": row["_source_sha"], "source_file": row["_file"], "sheet": row["_sheet"],
            "row": row["_row"], "event": record["event"], "entities": record["entities"],
            "group_id": group_ids[group], "assignment": assignment,
            "fingerprints": [{"exact": tag(key, "exact", canonical(q)), "template": tag(key, "template", template(q)),
                "length": len(template(q)), "grams": sorted(tag(key, "gram", gram) for gram in grams(q))}
                for q in record["variants"]]})
    write_jsonl(private / "split-registry.jsonl", ledger)
    group_rows = [{"group_id": group_ids[group], "assignment": "development_blocked" if group in selected_groups else
                   blocked.get(group, "unassigned"), "source_records": len(indices)} for group, indices in groups.items()]
    csv_file(private / "group-assignments.csv", ("group_id", "assignment", "source_records"), group_rows)
    selected_ids = {i: output[j]["id"] for j, i in enumerate(selected)}
    csv_file(private / "selected-source-locations.csv", ("id", "source_file", "source_sha256", "sheet", "row"),
        [{"id": selected_ids[i], "source_file": raw[i]["_file"], "source_sha256": raw[i]["_source_sha"],
          "sheet": raw[i]["_sheet"], "row": raw[i]["_row"]} for i in selected])
    # Verify no original structured direct identifier survives in selected text.
    residuals = []
    for i in selected:
        for field in ("작성자", "회원ID", "이메일", "휴대폰", "추가연락처", "차량번호", "문의번호"):
            value = text(raw[i][field])
            if meaningful(value) and len(value) >= 3 and value in records[i]["query"]:
                residuals.append({"id": selected_ids[i], "field": field})
    v.require(not residuals, "structured identifier residuals detected; release blocked")
    counts = collections.Counter(item["assignment"] for item in ledger)
    summary = {"status": "COLLECTED_REVIEW_REQUIRED", "scope": "parking_inquiry_development_only",
        "source_authenticity": "provided_customer_exports_owner_confirmation_pending", "app_id": app_id,
        "production_app_registration": "pending", "source_records": len(raw), "target": 200,
        "collected": len(output), "shortfall": 200 - len(output), "sources": sources,
        "source_months": dict(months), "selected_months": dict(collections.Counter(raw[i]["_month"] for i in selected)),
        "group_count": len(groups), "near_duplicate_union_links": near_links, "development_groups": len(selected_groups),
        "assignment_records": dict(counts), "assignment_groups": dict(collections.Counter(row["assignment"] for row in group_rows)),
        "existing_final_rows_checked": len(existing_final), "existing_final_groups_blocked": sum(r == "existing_final_overlap" for r in blocked.values()),
        "known_regression_groups_blocked": sum(r == "known_regression_overlap" for r in blocked.values()),
        "structured_identifier_residuals": len(residuals), "human_privacy_reviewed": 0, "independent_gold_complete": 0,
        "review_flags": dict(collections.Counter(flag for row in queue for flag in row["flags"].split(";"))),
        "seed": seed, "selection": "month_proportional_one_case_per_group_no_labels_or_model",
        "near_duplicate_limits": "heuristic LSH grouping; semantic and unseen template review remains human-required",
        "source_columns_not_exported": [h for h in HEADERS if h not in ("제목", "문의내용")],
        "created_at": v.stamp(), "collector": v.file_record(Path(__file__)),
        "final_data_eligible": False, "freeze_eligible": False}
    v.write_json(destination / "collection-summary.json", summary)
    return summary


def check_final(paths, workspace):
    """Fail closed for matches to ANY record in a development-assigned group."""
    key = (workspace / "private/pseudonym-key.bin").read_bytes()
    ledger = [json.loads(line) for line in (workspace / "private/split-registry.jsonl").read_text(encoding="utf-8").splitlines()]
    blocked = [row for row in ledger if row["assignment"] != "unassigned"]
    for old in blocked:
        old["entities"] = set(old["entities"])
        for fingerprint in old["fingerprints"]:
            fingerprint["grams"] = set(fingerprint["grams"])
    rows, _ = read_exports(paths)
    redact = redactor(rows)
    hits = []
    for row in rows:
        record = fingerprints(row, key, redact)
        current = [{"exact": tag(key, "exact", canonical(q)), "template": tag(key, "template", template(q)),
            "length": len(template(q)), "grams": {tag(key, "gram", gram) for gram in grams(q)}} for q in record["variants"]]
        matched = set()
        for old in blocked:
            reason = None
            if old["event"] == record["event"] or set(old["entities"]) & set(record["entities"]):
                reason = "source_event_or_identity"
            for a in current:
                for b in old["fingerprints"]:
                    if a["exact"] == b["exact"] or a["template"] == b["template"]:
                        reason = "exact_or_template"
                    ga, gb = a["grams"], b["grams"]
                    if min(a["length"], b["length"]) >= 20 and ga and gb and len(ga & gb) / len(ga | gb) >= .65:
                        reason = "near_copy_requires_review"
            if reason:
                matched.add((old["group_id"], reason))
        if matched:
            hits.append({"source_file": row["_file"], "row": row["_row"],
                         "event": record["event"], "matches": sorted(matched)})
    return {"status": "BLOCKED_OVERLAP" if hits else "NO_AUTOMATED_OVERLAP_FOUND",
            "candidate_records": len(rows), "blocked_records": len(hits), "hits": hits,
            "human_near_duplicate_review_required": True, "does_not_certify_final_readiness": True}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    collect_cmd = commands.add_parser("collect")
    collect_cmd.add_argument("--sources", nargs="+", type=Path, required=True)
    collect_cmd.add_argument("--destination", type=Path, required=True)
    collect_cmd.add_argument("--final-collection", type=Path, required=True)
    collect_cmd.add_argument("--regression", type=Path, required=True)
    collect_cmd.add_argument("--app-id", default="parking-inquiry-service-draft")
    collect_cmd.add_argument("--seed", default="laya-parking-dev-20261023-v1")
    check = commands.add_parser("check-final")
    check.add_argument("--sources", nargs="+", type=Path, required=True)
    check.add_argument("--workspace", type=Path, required=True)
    check.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "collect":
            result = collect(args.sources, args.destination, args.final_collection, args.regression, args.seed, args.app_id)
        else:
            v.require(not args.output.exists(), "overlap output exists")
            result = check_final(args.sources, args.workspace)
            v.write_json(args.output, result)
        print(json.dumps({k: value for k, value in result.items() if k not in ("sources", "hits")}, ensure_ascii=False, indent=2))
        if args.command == "collect":
            return 2 if result["shortfall"] else 0
        return 2 if result["blocked_records"] else 0
    except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as exc:
        # Do not emit raw source values or library exception bodies containing PII.
        print(json.dumps({"status": "WAIT", "error_type": type(exc).__name__}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    sys.exit(main())
