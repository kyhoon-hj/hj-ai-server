"""Version a parking review packet without assigning gold or human approval."""
from __future__ import annotations

import argparse
import collections
import json
from pathlib import Path
import re
import shutil
import sys

import laya_collect_development as c
v = c.v

# A customer nickname may also be an ordinary operational/time word. Do not
# remove those substrings from every inquiry just because a name column matches.
SEMANTIC_WORDS = set("이후 이전 부터 당일 다음 오늘 내일 현재 우선 지난 다시 문의 확인 취소 환불 결제 신청 주차 정기 연장 차량 번호 등록 변경 할인 입차 출차 이용 가능 요금 금액 안내 회원 답변 처리 요청 오류 계정 기간 자동 내부 상품 주말 평일 시작 종료 시간 분실 대기 승인 만료 계속 직접 일반 일시 신규 대표 하루 방문 상담 세대 건물 시설 운영 방법 상태 비용 구입 구매 모두 아직 이거 그거 해당 이미 다만 그래서 그리고".split())
GENERIC_PLACES = {prefix + suffix for prefix in "해당 기존 현재 다른 일반 공영 민영 지하 내부 외부 우리 모든 건물 신규 정기 이용 같은 어느 어떤 인근 회사 새로운".split()
                  for suffix in ("주차장", "아파트", "오피스텔", "빌딩", "타워", "시티", "플라자", "파크")}
PLACE = re.compile(r"[가-힣A-Za-z0-9·]{2,40}(?:오피스텔|아파트|빌딩|타워|시티|플라자|파크|주차장)")
LOT_ADDRESS = re.compile(r"(?P<locality>[가-힣]{2,}(?:동|읍|면|리))\s+\d{1,4}(?:\s*-\s*\d{1,4})?(?![\d/,.:~%\-])")
REVIEW = (*v.REVIEWS, "parking_intent", "answerability", "policy_evidence", "query_sha256", "policy_id")
PRIVACY = ("id", "status", "identity_safe", "intent_preserved", "reviewer_id", "reviewed_at", "notes", "query_sha256")
QUEUE = ("id", "required_human_checks", "automatic_changes", "short_word_collision", "status")


def additional_redactor(raw):
    aliases, short_names = set(), set()
    for row in raw:
        name = c.text(row["작성자"])
        if c.meaningful(name) and len(name) == 2:
            short_names.add(name)
        facility = c.text(row["주차장"])
        if c.meaningful(facility):
            for variant in (facility, re.sub(r"\([^)]*\)|\[[^]]*\]", "", facility).strip()):
                aliases.add(variant)
                aliases.add(re.sub(r"\s+", "", variant))
                aliases.add(re.sub(r"(?:주차장|주차권|정기권)$", "", variant).strip())
                aliases.update(re.findall(r"[가-힣A-Za-z0-9·]{4,}", variant))
    generic = GENERIC_PLACES | SEMANTIC_WORDS | {"주차장", "오피스텔", "아파트", "정기주차", "정기주차권", "주차정기권"}
    aliases = {s for s in aliases if len(s) >= 3 and s not in generic}
    facilities = re.compile("|".join(re.escape(s) for s in sorted(aliases, key=lambda s: (-len(s), s)))) if aliases else None
    name_pattern = re.compile("|".join(re.escape(s) for s in sorted(short_names - SEMANTIC_WORDS))) if short_names - SEMANTIC_WORDS else None

    def redact(value):
        counts = collections.Counter()
        collisions = sum(value.count(name) for name in short_names & SEMANTIC_WORDS)
        # Never rewrite an existing placeholder or its semantic label.
        parts = re.split(r"(\[[^\]\n]+\])", value)
        for i in range(0, len(parts), 2):
            current = parts[i]
            if name_pattern:
                current, n = name_pattern.subn("[이름]", current)
                counts["short_name"] += n
            if facilities:
                current, n = facilities.subn("[장소]", current)
                counts["facility_alias"] += n
            def place(match):
                if match[0] in GENERIC_PLACES:
                    return match[0]
                counts["place_suffix"] += 1
                return "[장소]"
            current = PLACE.sub(place, current)
            def lot_address(match):
                locality = match["locality"]
                following = current[match.end():]
                if (locality in SEMANTIC_WORDS or locality.endswith(("아니면", "하면", "다면", "으면", "보면"))
                        or re.match(r"\s*(?:만\s*원|원|년|월|일|시|시간|분|개월)", following)):
                    return match[0]
                counts["lot_address"] += 1
                return "[주소]"
            current = LOT_ADDRESS.sub(lot_address, current)
            parts[i] = current
        return "".join(parts), {k: n for k, n in counts.items() if n}, collisions
    return redact


def query_hash(query):
    return v.canonical_hash({"query": query})


def fingerprint(query, key):
    return {"exact": c.tag(key, "exact", c.canonical(query)), "template": c.tag(key, "template", c.template(query)),
            "length": len(c.template(query)), "grams": sorted(c.tag(key, "gram", gram) for gram in c.grams(query))}


def prepare(base, destination, policy, policy_doc):
    v.require(not destination.exists(), "destination already exists")
    manifest = v.read_json(base / "acquisition-artifacts-manifest.json")
    for relative, record in manifest["files"].items():
        v.require(v.digest(base / relative) == record["sha256"], "base artifact changed")
    protocol = v.read_json(policy)
    v.require(tuple(protocol["categories"]) == v.CATEGORIES, "category mismatch")
    rows = v.rows(base / "development/collection.csv", v.COLLECTION)
    v.require(len(rows) == 200 and len(v.indexed(rows, "development")) == 200, "expected same 200 cases")
    summary = v.read_json(base / "collection-summary.json")
    raw, sources = c.read_exports([Path(source["path"]) for source in summary["sources"]])
    v.require([s["sha256"] for s in sources] == [s["sha256"] for s in summary["sources"]], "source changed")
    key = (base / "private/pseudonym-key.bin").read_bytes()
    ledger = [json.loads(line) for line in (base / "private/split-registry.jsonl").read_text(encoding="utf-8").splitlines()]
    v.require(len(raw) == len(ledger), "ledger length mismatch")
    extra, redact = additional_redactor(raw), c.redactor(raw)
    records, transformations = [], {}
    for original, old in zip(raw, ledger):
        record = c.fingerprints(original, key, redact)
        v.require(record["event"] == old["event"], "source order changed")
        query, counts, collision = extra(record["query"])
        new_variants = [extra(q)[0] for q in record["variants"]]
        record["variants"] = list(dict.fromkeys(record["variants"] + new_variants))
        record["query"] = query
        records.append(record)
        transformations[old["event"]] = (query, counts, collision)
    # Keep every previous component together, adding links from new masked text.
    union, links = c.build_groups(records)
    seen = {}
    for i, old in enumerate(ledger):
        if old["group_id"] in seen:
            union.join(i, seen[old["group_id"]])
        seen[old["group_id"]] = i
    groups = collections.defaultdict(list)
    for i in range(len(ledger)):
        groups[union.root(i)].append(i)
    for indices in groups.values():
        group_id = min(ledger[i]["group_id"] for i in indices)
        assignments = {ledger[i]["assignment"] for i in indices}
        assignment = "development_blocked" if "development_blocked" in assignments else next(iter(sorted(assignments - {"unassigned"})), "unassigned")
        for i in indices:
            ledger[i]["group_id"], ledger[i]["assignment"] = group_id, assignment
            existing = {fp["exact"] for fp in ledger[i]["fingerprints"]}
            for query in records[i]["variants"]:
                fp = fingerprint(query, key)
                if fp["exact"] not in existing:
                    ledger[i]["fingerprints"].append(fp)
                    existing.add(fp["exact"])
    event_index = {row["event"]: row for row in ledger}
    now, output, queue, privacy, source_metadata = v.stamp(), [], [], [], []
    changed = 0
    change_counts = collections.Counter()
    for row in rows:
        event = next(old["event"] for old in ledger if "evt-" + old["event"][:24] == row["event_id"])
        query, counts, collision = transformations[event]
        # Require exact agreement with the previously collected source query.
        index = next(i for i, old in enumerate(ledger) if old["event"] == event)
        v.require(row["query"] in records[index]["variants"], "base query mismatch")
        revised = {**row, "query": query, "group_id": event_index[event]["group_id"],
                   "collected_at": now, "pii_reviewer": "", "pii_reviewed_at": ""}
        output.append(revised)
        source_metadata.append({"id": row["id"], "original_collected_at": row["collected_at"],
            "source_month": row["collected_at"][:7], "old_query_sha256": query_hash(row["query"]),
            "new_query_sha256": query_hash(query), "changed": row["query"] != query})
        changed += row["query"] != query
        change_counts.update(counts)
        flags = ["free_text_reidentification", "intent_negation_amount_duration_preservation", "independent_domain_gold", "answerability_and_policy_evidence"]
        if counts:
            flags.append("additional_mask_meaning_check")
        if collision:
            flags.append("short_name_common_word_collision_preserved")
        for terms, flag in ((('환불','결제','취소','자동연장'), 'money_or_renewal_boundary'),
                            (('동호수','입주','세대','등본'), 'residency_identity_evidence'),
                            (('차단기','출차','입차','차량'), 'vehicle_or_site_context'),
                            (('첨부','해당','이거','그거'), 'missing_context_or_attachment'),
                            (('계좌','은행','예금주'), 'banking_context')):
            if any(term in query for term in terms):
                flags.append(flag)
        queue.append({"id": row["id"], "required_human_checks": ";".join(flags),
            "automatic_changes": json.dumps(counts, ensure_ascii=False), "short_word_collision": collision,
            "status": "PENDING_HUMAN_REVIEW"})
        privacy.append({**dict.fromkeys(PRIVACY, ""), "id": row["id"], "query_sha256": query_hash(query)})
    # No outputs are published before source/group processing completes.
    destination.mkdir(parents=True)
    private = destination / "private"
    private.mkdir()
    shutil.copyfile(base / "private/pseudonym-key.bin", private / "pseudonym-key.bin")
    shutil.copyfile(base / "private/selected-source-locations.csv", private / "selected-source-locations.csv")
    c.write_jsonl(private / "split-registry.jsonl", ledger)
    c.write_jsonl(private / "source-metadata.jsonl", source_metadata)
    c.csv_file(private / "privacy-review.csv", PRIVACY, privacy)
    c.csv_file(private / "human-review-queue.csv", QUEUE, queue)
    c.csv_file(destination / "development/collection.csv", v.COLLECTION, output)
    for role in ("a", "b"):
        packet = destination / f"reviewer-{role}"
        c.csv_file(packet / "cases.csv", ("id", "query", "query_sha256"),
            [{"id": r["id"], "query": r["query"], "query_sha256": query_hash(r["query"])} for r in output])
        c.csv_file(packet / "review.csv", REVIEW,
            [{**dict.fromkeys(REVIEW, ""), "id": r["id"], "query_sha256": query_hash(r["query"]),
              "policy_id": protocol["policy_id"]} for r in output])
        packet.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(policy, packet / "label-policy.json")
        shutil.copyfile(policy_doc, packet / "REVIEW_GUIDE.md")
        c.csv_file(packet / "batches.csv", ("id", "batch"),
            [{"id": r["id"], "batch": "calibration40" if i < 40 else "remaining160"}
             for i, r in enumerate(sorted(output, key=lambda r: r["id"]))])
    c.csv_file(private / "adjudications.csv", ("id", "reviewer_id", "expected", "parking_intent", "answerability", "policy_evidence", "rationale", "reviewed_at"), [])
    blocked = sum(row["assignment"] == "development_blocked" for row in ledger)
    old_blocked = sum(json.loads(line)["assignment"] == "development_blocked" for line in (base / "private/split-registry.jsonl").read_text(encoding="utf-8").splitlines())
    result = {"status": "REVIEW_PACKETS_READY_HUMAN_REVIEW_PENDING", "created_at": now,
        "base_workspace": str(base.resolve()), "cases": len(output), "queries_changed": changed,
        "unchanged_queries": len(output) - changed, "automatic_redactions": dict(change_counts),
        "short_word_collision_cases": sum(bool(row["short_word_collision"]) for row in queue),
        "original_timestamp_not_in_reviewer_packets": True, "collected_at_semantics": "v2_package_collection_time_original_source_time_private_only",
        "human_privacy_approved": 0, "independent_gold_complete": 0, "independent_reviews_pending": 400,
        "answerability_gold_complete": 0, "approved_faq_sources_supplied": 0,
        "base_development_blocked_records": old_blocked, "development_blocked_records": blocked,
        "additional_blocked_records": blocked - old_blocked, "development_groups": len({row["group_id"] for row in output}),
        "all_source_groups": len(groups), "near_union_links": links,
        "required_human_checks": dict(collections.Counter(flag for row in queue for flag in row["required_human_checks"].split(";"))),
        "policy": v.file_record(policy), "policy_document": v.file_record(policy_doc), "tool": v.file_record(Path(__file__)),
        "model_executed": False, "final_evaluation": "NOT_EVALUATED", "final_adoption_eligible": False}
    v.write_json(destination / "review-preparation-summary.json", result)
    files = sorted(p for p in destination.rglob("*") if p.is_file())
    v.write_json(private / "preparation-manifest.json", {"stage": "unreviewed_development_v2", "files": {
        str(p.relative_to(destination)).replace('\\', '/'): v.file_record(p) for p in files}, "base_manifest": v.file_record(base / "acquisition-artifacts-manifest.json")})
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True)
    parser.add_argument("--destination", type=Path, required=True)
    parser.add_argument("--policy", type=Path, default=Path("docs/laya-validation/parking-label-policy-v1.json"))
    parser.add_argument("--policy-doc", type=Path, default=Path("docs/laya-validation/PARKING_GOLD_REVIEW_V1.md"))
    args = parser.parse_args(argv)
    try:
        result = prepare(args.base, args.destination, args.policy, args.policy_doc)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (ValueError, OSError, KeyError, TypeError, IndexError) as exc:
        print(json.dumps({"status": "WAIT", "error_type": type(exc).__name__}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
