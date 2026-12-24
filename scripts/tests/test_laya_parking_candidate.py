"""Synthetic parking boundaries and unchanged-gold candidate preparation."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import laya_parking_candidate as candidate
import laya_parking_rules_v1 as rules
import laya_validation as v


class ParkingBoundaries(unittest.TestCase):
    def test_current_goal_wins_over_payment_and_location_background(self):
        cases = [
            ("요금 납부는 끝났습니다. 신청 승인해 주세요.", "shipping_order"),
            ("환불 완료라고 안내받았는데 카드 취소 내역이 없습니다.", "billing_payment"),
            ("주차장 앱의 확인 버튼이 눌리지 않아요.", "technical_support"),
            ("결제가 안됩니다.", "technical_support"),
            ("정기권을 취소해주세요.", "refund_exchange"),
            ("자동결제를 해제해 주세요.", "billing_payment"),
            ("환불 말고 영수증을 보내 주세요.", "billing_payment"),
            ("주차장 출입구 위치를 알려 주세요.", "store_info"),
            ("야간 이용권의 가격은 얼마인가요?", "product"),
        ]
        for query, expected in cases:
            with self.subTest(query=query):
                self.assertFalse(rules.requires_review(query, expected))
                for wrong in set(v.CATEGORIES) - {expected}:
                    self.assertTrue(rules.requires_review(query, wrong))

    def test_compound_missing_context_and_long_contact_requests_are_not_direct(self):
        self.assertTrue(rules.requires_review("환불과 영수증 발급을 각각 부탁드립니다.", "refund_exchange"))
        self.assertTrue(rules.requires_review("이것을 확인해 주세요.", "billing_payment"))
        self.assertTrue(rules.requires_review("시설 위치", "other"))
        self.assertIsNone(rules.classify_explicit_intent("주차장 변경은 어디로 신청해야 하나요?"))
        self.assertIsNone(rules.classify_explicit_intent("승인해 주세요. 추가로 갱신 절차도 설명해 주세요. 상담원 연결은 연락 방법입니다."))
        self.assertEqual(rules.classify_explicit_intent("제목: 결제 확인 문의\n문의: 신청 승인해주세요.")[0], "shipping_order")
        self.assertEqual(rules.classify_explicit_intent("결제가 안됩니다.")[0], "technical_support")
        q = "환불은 원하지 않아요. 영수증만 필요합니다. 4만원은 그대로 유지합니다."
        self.assertEqual(rules.normalize_request(q), q)
        self.assertIsNone(rules.classify_explicit_intent(q))


class CandidateGoldContract(unittest.TestCase):
    def setUp(self):
        parent = candidate.ROOT / "work/laya-validation"
        parent.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=parent)
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.baseline, self.destination = self.base / "baseline", self.base / "candidate"
        cases = [{"id":f"synthetic-{i}","query":f"synthetic {i}","expected":"product"} for i in range(200)]
        v.write_json(self.baseline / "private/gold-provisional.json", {"cases":cases, "human_independent_gold":False,"final_adoption_eligible":False})
        inputs = {"cases":[{key:c[key] for key in ("id","query")} for c in cases]}
        for name in ("private/inputs/development.json", "public/inputs/development.json"):
            v.write_json(self.baseline / name, inputs)
        artifacts = {key:v.file_record(candidate.ROOT / name) for key,name in {
            "runner":"scripts/laya_provisional_runner.py", "core_runner":"scripts/laya_blind_runner.py",
            "validation_tool":"scripts/laya_validation.py", "rules":"tmp/laya_inquiry_rules.py",
            "thresholds":"scripts/laya_blind_policy_v11.json",
            "environment":"work/laya-validation/regression408-blind-20261023-v1-environment.json"}.items()}
        v.write_json(self.baseline / "private/prepared.json", {"files":[],"annotations":[],
            "source_collection":v.file_record(self.baseline / "private/gold-provisional.json"),
            "label_policy":artifacts["thresholds"],"label_guide":artifacts["thresholds"]})
        v.write_json(self.baseline / "private/freeze.json", {
            "stage":candidate.runner.STAGE,"scope":candidate.runner.SCOPE,
            "human_independent_gold":False,"final_adoption_eligible":False,
            "frozen_at":v.stamp(),"artifacts":artifacts,"candidate":{"version":"fixture",
                "model_digest":"a"*64,"execution":candidate.runner.core.EXECUTION},
            "reference_files":[],"tool":artifacts["validation_tool"],
            "diagnostic_tool":v.file_record(Path(candidate.diagnostic.__file__))})
        self.audit = patch.object(candidate.diagnostic, "audit", return_value={"unique_cases":200,"human_independent_gold":False})
        self.audit.start()
        self.addCleanup(self.audit.stop)

    def test_prepare_copies_exact_gold_and_public_inputs_without_final_eligibility(self):
        before = v.digest(self.baseline / "private/gold-provisional.json")
        result = candidate.prepare(self.baseline, self.destination)
        self.assertEqual(v.digest(self.destination / "private/gold-provisional.json"), before)
        self.assertEqual(v.digest(self.destination / "public/inputs/development.json"), v.digest(self.baseline / "public/inputs/development.json"))
        ticket = candidate.runner.load_ticket(self.destination / "public/execution-ticket.json")
        self.assertFalse(ticket["final_adoption_eligible"])
        self.assertFalse(ticket["human_independent_gold"])
        self.assertEqual(result["candidate_version"], candidate.VERSION)
        with self.assertRaises(ValueError):
            candidate.prepare(self.baseline, self.destination)

    def test_comparison_rejects_changed_gold_before_any_result_is_accepted(self):
        candidate.prepare(self.baseline, self.destination)
        gold_path = self.destination / "private/gold-provisional.json"
        data = v.read_json(gold_path)
        data["cases"][0]["expected"] = "other"
        gold_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        with self.assertRaises(ValueError):
            candidate.compare(self.destination)
        self.assertFalse((self.destination / "comparison.json").exists())


if __name__ == "__main__":
    unittest.main()
