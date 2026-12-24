"""Meaning preservation, immutable versions and genuinely blank review packets."""
import json
from pathlib import Path
import random
import string
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import laya_prepare_parking_review as p
from test_laya_collect_development import source


class ParkingReviewTests(unittest.TestCase):
    def test_common_word_collision_not_erased_and_places_redacted(self):
        raw = [source("evt-a", "member-a", "")]
        raw[0].update({"작성자": "이후", "주차장": "서울 가람오피스텔 주차장"})
        redact = p.additional_redactor(raw)
        query = "환불 말고 8/18 이후 7일 동안 10000원인 가람오피스텔을 이용합니다. [주차장] [이름]"
        result, counts, collision = redact(query)
        self.assertIn("환불 말고 8/18 이후 7일 동안 10000원", result)
        self.assertIn("[주차장] [이름]", result)
        self.assertNotIn("가람오피스텔", result)
        self.assertEqual(collision, 1)
        self.assertTrue(counts)

    def test_short_person_name_masks_but_generic_place_is_preserved(self):
        raw = [source("evt-a", "member-a", "")]
        raw[0].update({"작성자": "민수"})
        result, counts, _ = p.additional_redactor(raw)("민수입니다. 해당주차장과 공영주차장 이용 후 서울동 123-4에서 문의합니다.")
        self.assertNotIn("민수", result)
        self.assertIn("해당주차장과 공영주차장", result)
        self.assertNotIn("123-4", result)
        self.assertEqual(counts["short_name"], 1)

    def test_lot_address_never_consumes_condition_money_or_calendar(self):
        query = "아니면 2일 이후 자동연동 11만원 또는 자동연동 40만원이 청구되나요? 아니면 8/18인가요?"
        result, counts, _ = p.additional_redactor([])(query)
        self.assertEqual(result, query)
        self.assertNotIn("lot_address", counts)

    def test_new_masked_alias_can_connect_previously_different_queries(self):
        extra = p.additional_redactor([])
        queries = ["가람오피스텔 정기권 연장 방법을 자세히 알고 싶습니다", "나래오피스텔 정기권 연장 방법을 자세히 알고 싶습니다"]
        records = [{"event": str(i), "entities": [], "variants": [q, extra(q)[0]]} for i,q in enumerate(queries)]
        groups, _ = p.c.build_groups(records)
        self.assertEqual(groups.root(0), groups.root(1))

    def test_prepare_200_preserves_base_and_keeps_human_fields_blank(self):
        root = Path(__file__).parents[2]
        temporary = root / "work/laya-validation"
        temporary.mkdir(parents=True, exist_ok=True)
        rng = random.Random(4389)
        raw = [source("event-" + ''.join(rng.choices(string.ascii_lowercase, k=20)),
                      "member-" + ''.join(rng.choices(string.ascii_lowercase, k=20)),
                      ''.join(rng.choices(string.ascii_lowercase, k=70)) + " 정기권을 문의합니다") for _ in range(200)]
        with tempfile.TemporaryDirectory(dir=temporary) as temp:
            directory = Path(temp)
            final, regression = directory / "final.csv", directory / "regression.json"
            p.c.csv_file(final, p.v.COLLECTION, [])
            p.v.write_json(regression, {"cases": []})
            base = directory / "base"
            with patch.object(p.c, "read_exports", return_value=(raw, [])):
                p.c.collect([], base, final, regression, "test", "parking-draft")
            relative_files = [str(path.relative_to(base)).replace('\\','/') for path in base.rglob('*') if path.is_file()]
            p.v.write_json(base / "acquisition-artifacts-manifest.json", {"files": {
                relative: p.v.file_record(base / relative) for relative in relative_files}})
            old_hash = p.v.digest(base / "development/collection.csv")
            policy = root / "docs/laya-validation/parking-label-policy-v1.json"
            policy_doc = root / "docs/laya-validation/PARKING_GOLD_REVIEW_V1.md"
            destination = directory / "v2"
            with patch.object(p.c, "read_exports", return_value=(raw, [])):
                summary = p.prepare(base, destination, policy, policy_doc)
            self.assertEqual(p.v.digest(base / "development/collection.csv"), old_hash)
            self.assertEqual(summary["cases"], 200)
            self.assertFalse(summary["model_executed"])
            self.assertFalse(summary["final_adoption_eligible"])
            self.assertGreaterEqual(summary["development_blocked_records"], summary["base_development_blocked_records"])
            for role in ("a", "b"):
                packet = destination / f"reviewer-{role}"
                reviews = p.v.rows(packet / "review.csv", p.REVIEW)
                self.assertEqual(len(reviews), 200)
                for row in reviews:
                    for key in p.v.REVIEWS[1:] + ("parking_intent", "answerability", "policy_evidence"):
                        self.assertEqual(row[key], "")
                cases = p.v.rows(packet / "cases.csv", ("id", "query", "query_sha256"))
                self.assertTrue(all(row["query_sha256"] == p.query_hash(row["query"]) for row in cases))
                self.assertFalse((packet / "split-registry.jsonl").exists())
            self.assertEqual(p.v.digest(destination / "reviewer-a/cases.csv"), p.v.digest(destination / "reviewer-b/cases.csv"))
            privacy = p.v.rows(destination / "private/privacy-review.csv", p.PRIVACY)
            self.assertTrue(all(not row["status"] and not row["reviewer_id"] for row in privacy))
            with self.assertRaises(ValueError):
                p.prepare(base, destination, policy, policy_doc)
            # Tampered source data is rejected before a new packet is written.
            with (base / "development/collection.csv").open('a', encoding='utf-8') as stream:
                stream.write('changed')
            with self.assertRaises(ValueError):
                p.prepare(base, directory / "bad", policy, policy_doc)
            self.assertFalse((directory / "bad").exists())


if __name__ == "__main__":
    unittest.main()
