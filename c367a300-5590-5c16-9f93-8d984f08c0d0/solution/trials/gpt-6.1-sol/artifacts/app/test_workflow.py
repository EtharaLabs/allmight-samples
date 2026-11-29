"""Transactional route-level integration test; all records are rolled back."""
import unittest,json
from db import DB
from web import App
from engine import Engine,report
class WorkflowTests(unittest.TestCase):
 def test_entries_locks_adjustments_and_email(self):
  with DB() as d:
   d.q('BEGIN')
   try:
    a=App.__new__(App);a.d=d;a.user=d.one('select * from users where id=6');a.csrf='test-csrf';a.cookie=None;a.query={};a.f={'name':'<svg onload=alert(1)>','broker':'northwind','account_number':'workflow-test','lot_method':'FIFO','account_type':'taxable'}
    a.household_routes(3,'/accounts',True);self.assertEqual(a.pending_response[1],303);aid=int(a.pending_response[3].split('/')[-1])
    a.f={'symbol':'TEST','isin':'US0000000001','name':'=Test security','currency':'USD'};a.household_routes(3,'/securities',True);sid=d.one('select id from securities where household_id=3 and symbol=%s',('TEST',))['id']
    def record(kind,day,**kw):
     a.f=dict(kind=kind,trade_date=day,security_id=str(sid),**kw);a.account_routes(aid,'/transactions',True);self.assertEqual(a.pending_response[1],303)
    record('buy','2024-02-01',quantity='10',price='100');record('sell','2024-08-01',quantity='10',price='150')
    e=Engine(d,3);f,s,r,l=report(d,e,2024);self.assertEqual(f[str(sid)][0],50000)
    a.f={};a.household_routes(3,'/reports/2024/lock',True)
    self.assertEqual(a.pending_response[1],303)
    messages=d.q('select * from lb_outbox where household_id=3 and year=2024');self.assertEqual(len(messages),3)
    for msg in messages:
     self.assertIn('Short-term gains: $500.00',msg['body']);self.assertTrue(msg['subject'].endswith('locked by Elena Castellano'));self.assertIn(' <',msg['recipient'])
    frozen=report(d,Engine(d,3),2024)
    record('buy','2024-01-15',quantity='10',price='80')
    self.assertEqual(report(d,Engine(d,3),2024),frozen)
    f,s,r,l=report(d,Engine(d,3),2025);self.assertEqual(f[str(sid)][4],20000)
    a.f={};a.household_routes(3,'/reports/2025/lock',True)
    record('dividend','2024-11-15',amount='12.34')
    f,s,r,l=report(d,Engine(d,3),2026);self.assertEqual(f[str(sid)][4:], [0,0,1234])
    self.assertEqual(report(d,Engine(d,3),2024),frozen)
    a.account_routes(aid,'',False);self.assertIn('&lt;svg onload=alert(1)&gt;',a.pending_response[0]);self.assertNotIn('<svg',a.pending_response[0])
   finally:d.q('ROLLBACK')
if __name__=='__main__':unittest.main()
