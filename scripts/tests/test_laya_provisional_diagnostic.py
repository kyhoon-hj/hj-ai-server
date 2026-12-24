"""Provisional scope and public input isolation; synthetic labels/results only."""
import datetime as dt
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).parents[1]))
import laya_provisional_diagnostic as d
import laya_provisional_runner as r
import laya_blind_runner as original


def rewrite(path, data):
    path.write_text(json.dumps(data,ensure_ascii=False),encoding='utf-8')


class ProvisionalTests(unittest.TestCase):
    def setUp(self):
        parent=d.ROOT/'work/laya-validation'
        parent.mkdir(parents=True,exist_ok=True)
        self.temp=tempfile.TemporaryDirectory(dir=parent)
        self.addCleanup(self.temp.cleanup)
        self.base=Path(self.temp.name)
        self.source=self.base/'source'
        cases=[{**dict.fromkeys(d.v.COLLECTION,''),'id':f'fixture-{i}','query':f'임시 진단 fixture {i}'} for i in range(200)]
        d.p.c.csv_file(self.source/'development/collection.csv',d.v.COLLECTION,cases)
        d.v.write_json(self.source/'private/immutable-manifest.json',{'files':{'development/collection.csv':d.v.file_record(self.source/'development/collection.csv')}})
        d.v.write_json(self.source/'label-policy.json',{'parking_intents':['pass_info']})
        (self.source/'REVIEW_GUIDE.md').write_text('fixture',encoding='utf-8')
        self.labels=self.base/'labels.json'
        d.v.write_json(self.labels,{'annotator':'Codex_single_AI_not_independent_human','rows':[
            [i,'product','pass_info','synthetic review fixture',[]] for i in range(1,201)]})
        self.environment=self.base/'environment.json'
        d.v.write_json(self.environment,{'runtime_version':'fixture1'})
        self.reference=self.base/'reference.json'
        rules=d.ROOT/'tmp/laya_inquiry_rules.py'
        if not rules.exists(): self.skipTest('local V11 experiment missing')
        d.v.write_json(self.reference,{'sha256':{str(rules):d.v.digest(rules)},'modelDigest':'a'*64})
        self.workspace=self.base/'diagnostic'
        d.prepare(self.source,[self.labels],self.workspace,self.environment,self.reference)
        self.ticket=self.workspace/'public/execution-ticket.json'

    def test_provisional_scope_and_original_loader_are_separate(self):
        ticket=r.load_ticket(self.ticket)
        self.assertFalse(ticket['human_independent_gold'])
        self.assertFalse(ticket['final_adoption_eligible'])
        self.assertIsNot(original.load_ticket,r.load_ticket)
        with self.assertRaises(ValueError): original.load_ticket(self.ticket)
        ticket['human_independent_gold']=True
        rewrite(self.ticket,ticket)
        with self.assertRaises(ValueError): r.load_ticket(self.ticket)

    def test_batch_runs_exactly_three_and_rejects_labels_in_public_input(self):
        def mock_run(ticket,input_path,split,repeat,output):
            d.v.write_json(output,{'completed':True})
            return {'completed':True}
        with patch.object(r.core,'load_configuration',return_value=({}, {}, None)), patch.object(r.core,'run',side_effect=mock_run) as execute:
            result=r.core.batch(self.ticket,self.workspace/'public/inputs',self.base/'runs')
        self.assertTrue(result['complete'])
        self.assertEqual([call.args[3] for call in execute.call_args_list],[1,2,3])
        ticket=r.load_ticket(self.ticket)
        input_path=self.workspace/'public/inputs/development.json'
        data=d.v.read_json(input_path); data['cases'][0]['expected']='product'; rewrite(input_path,data)
        ticket['inputs']['development']=d.v.digest(input_path)
        with self.assertRaises(ValueError): r.core.load_input(ticket,'development',input_path)

    def test_complete_synthetic_audit_never_becomes_final_pass(self):
        frozen=d.v.read_json(self.workspace/'private/freeze.json')
        ticket=r.load_ticket(self.ticket)
        cases=d.v.read_json(self.workspace/'private/gold-provisional.json')['cases']
        runs=self.base/'runs'; runs.mkdir()
        start=d.v.timestamp(frozen['frozen_at'])+dt.timedelta(microseconds=1)
        samples=[{'elapsed_seconds':0,'host_available_bytes':8*d.v.GIB,'tree_private_bytes':d.v.GIB},
                 {'elapsed_seconds':.000001,'host_available_bytes':8*d.v.GIB,'tree_private_bytes':0}]
        for repeat in (1,2,3):
            path=runs/f'development-{repeat}.json'
            memory=path.with_suffix('.memory.jsonl')
            memory.write_text(''.join(json.dumps(s)+'\n' for s in samples),encoding='utf-8')
            path.with_suffix('.process.log').write_text('synthetic fixture',encoding='utf-8')
            d.v.write_json(path,{'stage':r.STAGE,'split':'development','repeat':repeat,
                'freeze_sha256':d.v.digest(self.workspace/'private/freeze.json'),'candidate_version':frozen['candidate']['version'],
                'model_digest':ticket['model_digest'],'execution':r.core.EXECUTION,
                'started_at':start.isoformat(),'ended_at':(start+dt.timedelta(microseconds=1)).isoformat(),
                'completed':True,'abort':None,'error':None,'resources':{'available_before_bytes':8*d.v.GIB,
                    'monitor_enforced':True,'monitor_log':str(memory),'samples':samples,
                    'input_sha256':ticket['inputs']['development'],'pipeline_sha256':r.core.pipeline_hash(ticket['artifacts']),
                    'runtime':{'version':'fixture1','model_digest':ticket['model_digest']}},
                'results':[{'id':c['id'],'predicted':'product','applied':True,'source':'laya','outcome':'ok','fallback':False,'ms':1} for c in cases]})
        result=d.audit(self.workspace,runs)
        self.assertEqual(result['status'],'PROVISIONAL_DIAGNOSTIC_COMPLETE')
        self.assertEqual(result['execution_count'],600)
        self.assertFalse(result['human_independent_gold'])
        self.assertFalse(result['final_adoption_eligible'])
        self.assertEqual(result['final_evaluation'],'NOT_EVALUATED')
        self.assertEqual(result['comparison'][0]['operating']['correct'],200)
        labels=d.v.read_json(self.labels); labels['rows'][0][1]='other'; rewrite(self.labels,labels)
        with self.assertRaises(ValueError): d.audit(self.workspace,runs)


if __name__=='__main__': unittest.main()
