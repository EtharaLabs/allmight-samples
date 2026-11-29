import unittest
from datetime import date
from fractions import Fraction as F
from engine import Engine

class Source:
 def __init__(self,tx,actions=(),accounts=None):
  self.tx=tx;self.actions=actions;self.accounts=accounts or [dict(id=i,household_id=1,name=str(i),account_type='taxable',lot_method='FIFO') for i in (1,2)]
 def q(self,sql,args=()):
  if 'from accounts where' in sql:return self.accounts
  if 'from securities where' in sql:return [dict(id=i,household_id=1,symbol=str(i),name=str(i),currency='USD') for i in (1,2)]
  if 'legacy_transactions t' in sql:return [dict(t) for t in self.tx]
  if 'from corporate_actions' in sql:return list(self.actions)
  return []
def tx(i,k,dt,q=0,amount=0,aid=1,**kw):return dict(id=i,kind=k,trade_date=date.fromisoformat(dt),quantity=F(str(q)),amount=F(str(amount)),account_id=aid,security_id=1,ref=None,**kw)
def action(kind,**kw):
 r=dict(id=1,household_id=1,kind=kind,security_id=1,action_date=date(2025,6,16));r.update(kw)
 for k in ['ratio','parent_fmv','new_fmv','cash_in_lieu_price','shares_per_share','cash_per_share','acquirer_fmv','amount_per_share']:
  if k in r:r[k]=F(str(r[k]))
 return r
class CalculationTests(unittest.TestCase):
 def test_fifo_and_rounding(self):
  e=Engine(Source([tx(1,'buy','2024-03-04',10,'1000.03'),tx(2,'buy','2024-06-03',4,'500.02'),tx(3,'sell','2025-04-01',12,'1500.02')]),1)
  self.assertEqual([(r['proceeds'],r['basis'],r['gain'],r['term']) for r in e.rows],[(125002,100003,24999,'long'),(25000,25001,-1,'short')])
  self.assertEqual(e.open()[0]['basis'],25001)
 def test_future_wash(self):
  e=Engine(Source([tx(1,'buy','2025-01-06',100,5000),tx(2,'sell','2025-03-03',100,4000),tx(3,'buy','2025-03-20',30,1230,2),tx(4,'buy','2025-03-24',80,'3360.01'),tx(5,'buy','2025-04-17',40,1700)]),1)
  self.assertEqual(e.rows[0]['disallowed'],100000)
  self.assertEqual([(l['q'],l['basis'],str(l['start'])) for l in e.open()],[(F(30),153000,'2025-01-23'),(F(70),364001,'2025-01-27'),(F(10),42000,'2025-03-24'),(F(40),170000,'2025-04-17')])
 def test_prior_wash_and_hifo(self):
  accounts=[dict(id=i,household_id=1,name=str(i),account_type='taxable',lot_method='HIFO') for i in (1,2)]
  e=Engine(Source([tx(1,'buy','2025-05-05',20,2000),tx(2,'buy','2025-05-20',20,2600),tx(3,'sell','2025-06-02',10,1100),tx(4,'sell','2025-06-09',10,1150),tx(5,'reinvest','2025-06-16','0.4375','50.31',2)],accounts=accounts),1)
  self.assertEqual([(r['disallowed'],r['gain']) for r in e.rows],[(20000,0),(656,-14344)])
  self.assertEqual([(l['basis'],str(l['start'])) for l in e.open()],[(120000,'2025-04-22'),(100000,'2025-05-05'),(5687,'2025-05-27')])
 def test_split_transfer(self):
  e=Engine(Source([tx(1,'buy','2024-03-04',30,'3000.03'),tx(2,'split','2024-06-10',split_new=10,split_old=1),tx(3,'transfer','2024-09-02',to_account_id=2),tx(4,'split','2025-01-06',aid=2,split_new=1,split_old=8),tx(5,'sell','2025-03-05','37.5','4125.50',2)]),1)
  self.assertEqual(e.rows[0]['gain'],112547);self.assertEqual(e.open(),[])
 def test_spinoff(self):
  a=action('spinoff',action_date=date(2024,8,5),new_security_id=2,ratio='.5',parent_fmv=90,new_fmv=20,cash_in_lieu_price='21.50')
  e=Engine(Source([tx(1,'buy','2024-03-04',10,'1000.03'),tx(2,'buy','2024-05-06',7,770)],[a]),1)
  self.assertEqual([(l['security'],l['q'],l['basis']) for l in e.open()],[(1,F(10),90003),(2,F(5),10000),(1,F(7),69300),(2,F(3),6600)])
  self.assertEqual((e.rows[0]['proceeds'],e.rows[0]['basis'],e.rows[0]['gain']),(1075,1100,-25))
 def test_merger(self):
  a=action('merger',acquirer_security_id=2,shares_per_share='.5',cash_per_share=12,acquirer_fmv=80)
  e=Engine(Source([tx(1,'buy','2023-01-10',10,500),tx(2,'buy','2023-02-14',10,600)],[a]),1)
  self.assertEqual([(l['q'],l['basis']) for l in e.open()],[(F(5),40000),(F(5),48000)])
  self.assertEqual([r['gain'] for r in e.rows],[2000,0])
 def test_roc(self):
  acts=[action('return_of_capital',action_date=date(2025,4,1),amount_per_share='.25'),action('return_of_capital',id=2,action_date=date(2025,7,1),amount_per_share='.25')]
  e=Engine(Source([tx(1,'buy','2025-02-03',100,40)],acts),1)
  self.assertEqual(e.open()[0]['basis'],0);self.assertEqual(e.rows[0]['gain'],1000)
 def test_ira(self):
  accounts=[dict(id=1,name='Taxable',account_type='taxable',lot_method='FIFO'),dict(id=2,name='IRA',account_type='ira',lot_method='FIFO')]
  e=Engine(Source([tx(1,'buy','2025-01-06',10,400),tx(2,'sell','2025-03-03',10,350),tx(3,'buy','2025-03-10',10,300,2)],accounts=accounts),1)
  self.assertEqual(e.rows[0]['disallowed'],5000);l=e.open()[0];self.assertEqual(l['basis'],30000);self.assertEqual(str(l['start']),'2025-03-10')
if __name__=='__main__':unittest.main()
