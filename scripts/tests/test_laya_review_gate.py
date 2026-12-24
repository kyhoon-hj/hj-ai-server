"""Human-review completeness gates; all completed reviews here are test fixtures."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0,str(Path(__file__).parents[1]))
import laya_review_gate as g


class ReviewGateTests(unittest.TestCase):
    def setUp(self):
        base=Path(__file__).parents[2]/'work/laya-validation'
        base.mkdir(parents=True,exist_ok=True)
        self.temp=tempfile.TemporaryDirectory(dir=base)
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.w=self.root/'workspace'
        self.rows=[]; self.ledger=[]
        for i in range(200):
            event=f'{i:064x}'
            # Distinct prefix is needed by the real event-id contract.
            event=f'{i:024x}'+event[24:]
            self.rows.append({**dict.fromkeys(g.v.COLLECTION,''),'id':f'dev-{i}',
                'query':f'검수 fixture 질문 {i}', 'event_id':'evt-'+event[:24],'group_id':f'group-{i}','split':'development'})
            self.ledger.append({'event':event,'group_id':f'group-{i}','assignment':'development_blocked'})
        g.p.c.csv_file(self.w/'development/collection.csv',g.v.COLLECTION,self.rows)
        (self.w/'private').mkdir()
        g.p.c.write_jsonl(self.w/'private/split-registry.jsonl',self.ledger)
        g.v.write_json(self.w/'label-policy.json',{'policy_id':'parking-gold-v1.0','parking_intents':['pass_application'],
            'answerability':['lookup_required','verified_faq']})
        (self.w/'REVIEW_GUIDE.md').write_text('fixture guide',encoding='utf-8')
        self.data={}
        for role in ('a','b'):
            self.data[role]=[{**dict.fromkeys(g.REVIEW,''),'id':r['id'],'query':r['query'],
                'query_sha256':g.p.query_hash(r['query']),'policy_id':'parking-gold-v1.0'} for r in self.rows]
        self.privacy=[{**dict.fromkeys(g.PRIVACY,''),'id':r['id'],'query':r['query'],'query_sha256':g.p.query_hash(r['query'])} for r in self.rows]
        self.adjudications=[]
        immutable=('development/collection.csv','label-policy.json','REVIEW_GUIDE.md','private/split-registry.jsonl')
        g.v.write_json(self.w/'private/immutable-manifest.json',{'files':{name:g.v.file_record(self.w/name) for name in immutable}})
        self.save()

    def save(self):
        # Only synthetic fixture edits; production writer always creates exclusively.
        import csv
        for relative, fields, rows in [('privacy/workbench.csv',g.PRIVACY,self.privacy),
            ('reviewer-a/workbench.csv',g.REVIEW,self.data['a']),('reviewer-b/workbench.csv',g.REVIEW,self.data['b']),
            ('private/adjudications.csv',g.ADJUDICATION,self.adjudications)]:
            path=self.w/relative; path.parent.mkdir(parents=True,exist_ok=True)
            with path.open('w',encoding='utf-8-sig',newline='') as stream:
                writer=csv.DictWriter(stream,fieldnames=fields); writer.writeheader(); writer.writerows(rows)

    def complete(self):
        for role in ('a','b'):
            for row in self.data[role]:
                row.update(reviewer_id=f'test-human-{role}',reviewer_kind='human',expected='shipping_order',
                    parking_intent='pass_application',rationale='test fixture request',blind='true',reviewed_at='2026-10-23T09:00:00+09:00')
        for row in self.privacy:
            row.update(reviewer_id='test-privacy',reviewer_kind='human',status='approved',identity_safe='true',intent_preserved='true',reviewed_at='2026-10-23T09:00:00+09:00')
        self.save()

    def test_blank_and_ai_reviews_never_seal(self):
        checked=g.check(self.w)
        self.assertEqual(checked[0]['status'],'WAIT_REVIEW')
        self.assertEqual(checked[0]['classification_gold_complete'],0)
        with self.assertRaises(ValueError): g.seal(self.w,self.root/'sealed',checked)
        self.assertFalse((self.root/'sealed').exists())
        self.complete()
        for row in self.data['b']: row.update(reviewer_id='Codex',reviewer_kind='AI')
        self.save()
        self.assertFalse(g.check(self.w)[0]['classification_ready'])

    def test_two_humans_and_privacy_seal_classification_answer_facts_remain_pending(self):
        self.complete()
        checked=g.check(self.w)
        self.assertTrue(checked[0]['classification_ready'])
        self.assertFalse(checked[0]['all_review_complete'])
        self.assertEqual(checked[0]['answerability_pending'],200)
        g.seal(self.w,self.root/'sealed',checked)
        gold=g.v.read_json(self.root/'sealed/private/gold-classification.json')
        self.assertEqual(len(gold['cases']),200)
        public=g.v.read_json(self.root/'sealed/public/development-input.json')
        self.assertTrue(all(set(row)=={'id','query'} for row in public['cases']))
        self.assertFalse(gold['final_adoption_eligible'])

    def test_same_reviewer_and_unresolved_disagreement_hold(self):
        self.complete()
        self.data['b'][0]['reviewer_id']='test-human-a'
        self.data['b'][1]['expected']='other'
        self.save()
        result=g.check(self.w)[0]
        self.assertFalse(result['classification_ready'])
        self.assertEqual(result['classification_disagreements'],1)
        self.data['b'][0]['reviewer_id']='test-human-b'
        self.adjudications=[{**dict.fromkeys(g.ADJUDICATION,''),'id':self.rows[1]['id'],'reviewer_id':'test-third',
            'reviewer_kind':'human','expected':'shipping_order','parking_intent':'pass_application',
            'rationale':'test third review','reviewed_at':'2026-10-23T10:00:00+09:00','query_sha256':g.p.query_hash(self.rows[1]['query'])}]
        self.save()
        self.assertTrue(g.check(self.w)[0]['classification_ready'])

    def test_modified_query_or_missing_privacy_blocks(self):
        self.complete()
        self.privacy[0]['status']=''
        self.save()
        self.assertFalse(g.check(self.w)[0]['classification_ready'])
        self.data['a'][0]['query']='different question'
        self.save()
        with self.assertRaises(ValueError): g.check(self.w)


if __name__=='__main__': unittest.main()
