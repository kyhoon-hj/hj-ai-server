"""Privacy, split isolation and blank-gold tests; no workbook/model writes."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import laya_collect_development as c


def source(identifier, member, body, month="2026-08"):
    row = dict.fromkeys(c.HEADERS, "")
    row.update({"문의번호": identifier, "회원ID": member, "제목": "주차 문의", "문의내용": body,
                "카테고리": "HIDDEN_SOURCE_LABEL", "답변내용": "HIDDEN_SOURCE_ANSWER",
                "_file": "fixture.xlsx", "_source_sha": "a" * 64, "_sheet": "고객문의",
                "_row": 7, "_time": month + "-01T09:00:00+09:00", "_month": month})
    return row


class CollectionTests(unittest.TestCase):
    def test_redaction_preserves_negation_amount_and_duration(self):
        row = source("EVT-123456", "member12345", "")
        row.update({"작성자": "홍길동", "휴대폰": "010-1234-5678", "이메일": "hong@example.com",
                    "차량번호": "123가4567", "주차장": "한빛주차장"})
        raw = ("홍길동 hong@example.com 010-1234-5678 123가4567 한빛주차장 "
               "101동 502호 강남대로 123 계좌 123-456-789 "
               "환불하지 않겠습니다. 10000원 결제 후 7일 지났습니다.")
        query, counts = c.redactor([row])(raw, row)
        for value in ("홍길동", "hong@example.com", "010-1234-5678", "123가4567", "한빛주차장", "101동", "502호", "123-456-789"):
            self.assertNotIn(value, query)
        for value in ("환불하지 않겠습니다", "10000원", "7일"):
            self.assertIn(value, query)
        self.assertIn("account", counts)

    def test_group_links_identity_and_template_but_separates_unrelated(self):
        raw = [source("event-alpha", "member-alpha", "월 정기권 신청 가능 시간을 알고 싶습니다"),
               source("event-beta", "member-alpha", "차단기가 열리지 않아 차량 출차가 불가합니다"),
               source("event-gamma", "member-gamma", "자동 연장 10000원 청구를 취소해 주세요"),
               source("event-delta", "member-delta", "자동 연장 20000원 청구를 취소해 주세요"),
               source("event-other", "member-other", "비가 오면 주차장 천장에서 물이 떨어지는 상태입니다")]
        redact = c.redactor(raw)
        records = [c.fingerprints(row, b"k" * 32, redact) for row in raw]
        groups, _ = c.build_groups(records)
        self.assertEqual(groups.root(0), groups.root(1))
        self.assertEqual(groups.root(2), groups.root(3))
        self.assertNotEqual(groups.root(0), groups.root(4))

    def test_collect_blank_reviews_and_block_entire_identity_group(self):
        raw = [source("event-alpha", "member-alpha", "월 정기권 신청 가능 시간을 알고 싶습니다"),
               source("event-beta", "member-alpha", "차단기가 열리지 않아 차량 출차가 불가합니다"),
               source("event-gamma", "member-gamma", "주차장에 물건을 두고 왔는데 찾는 방법을 알려주세요", "2026-09")]
        base = Path(__file__).parents[2] / "work/laya-validation"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=base) as temp:
            root = Path(temp)
            final, regression = root / "final.csv", root / "regression.json"
            c.csv_file(final, c.v.COLLECTION, [])
            c.v.write_json(regression, {"cases": []})
            destination = root / "development"
            with patch.object(c, "read_exports", return_value=(raw, [])):
                summary = c.collect([], destination, final, regression, "fixture", "parking-draft")
            self.assertEqual((summary["collected"], summary["shortfall"]), (2, 198))
            self.assertFalse(summary["freeze_eligible"])
            collection = c.v.rows(destination / "development/collection.csv", c.v.COLLECTION)
            self.assertTrue(all(not r["pii_reviewer"] and not r["pii_reviewed_at"] for r in collection))
            for name in ("review-a.csv", "review-b.csv"):
                reviews = c.v.rows(destination / "development" / name, c.v.REVIEWS)
                self.assertEqual(len(reviews), 2)
                self.assertTrue(all(not row[key] for row in reviews for key in c.v.REVIEWS if key != "id"))
            ledger_path = destination / "private/split-registry.jsonl"
            ledger = [json.loads(line) for line in ledger_path.read_text(encoding="utf-8").splitlines()]
            self.assertTrue(all(row["assignment"] == "development_blocked" for row in ledger))
            serialized = ledger_path.read_text(encoding="utf-8")
            self.assertNotIn("member-alpha", serialized)
            exported = (destination / "development/collection.csv").read_text(encoding="utf-8-sig")
            self.assertNotIn("HIDDEN_SOURCE_LABEL", exported)
            self.assertNotIn("HIDDEN_SOURCE_ANSWER", exported)
            # Even an unselected inquiry from the same customer cannot enter final data.
            candidate = source("new-event", "member-alpha", "별개 문의로 이륜차 주차 구획을 확인합니다")
            with patch.object(c, "read_exports", return_value=([candidate], [])):
                checked = c.check_final([], destination)
            self.assertEqual(checked["blocked_records"], 1)
            novel = source("unseen-event", "unseen-member", "폭설로 지붕이 무너진 구역의 출입금지 표지판을 설치해주세요")
            with patch.object(c, "read_exports", return_value=([novel], [])):
                checked = c.check_final([], destination)
            self.assertEqual(checked["blocked_records"], 0)
            self.assertTrue(checked["human_near_duplicate_review_required"])
            self.assertTrue(checked["does_not_certify_final_readiness"])

    def test_shortfall_exits_nonzero(self):
        with patch.object(c, "collect", return_value={"shortfall": 1}), contextlib.redirect_stdout(io.StringIO()):
            result = c.main(["collect", "--sources", "a.xlsx", "--destination", "new", "--final-collection", "f.csv", "--regression", "r.json"])
        self.assertEqual(result, 2)

    def test_existing_final_and_known_regression_block_whole_groups(self):
        raw = [source("event-alpha", "member-alpha", "월 정기권 신청 가능 시간을 알고 싶습니다"),
               source("event-beta", "member-alpha", "차단기가 열리지 않아 차량 출차가 불가합니다"),
               source("event-gamma", "member-gamma", "자동 연장 요금이 두 번 청구되어 확인을 요청합니다")]
        base = Path(__file__).parents[2] / "work/laya-validation"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=base) as temp:
            root = Path(temp)
            final, regression = root / "final.csv", root / "regression.json"
            c.csv_file(final, c.v.COLLECTION, [{**dict.fromkeys(c.v.COLLECTION, ""),
                "split": "risk", "query": raw[0]["문의내용"]}])
            c.v.write_json(regression, {"cases": [{"query": raw[2]["문의내용"]}]})
            with patch.object(c, "read_exports", return_value=(raw, [])):
                result = c.collect([], root / "extraction", final, regression, "seed", "draft")
            self.assertEqual(result["collected"], 0)
            self.assertEqual(result["assignment_records"], {"existing_final_overlap": 2, "known_regression_overlap": 1})

    def test_existing_destination_never_overwritten(self):
        with self.assertRaises(ValueError):
            c.collect([], Path(__file__).parent, Path("unused"), Path("unused"), "seed", "draft")


if __name__ == "__main__":
    unittest.main()
