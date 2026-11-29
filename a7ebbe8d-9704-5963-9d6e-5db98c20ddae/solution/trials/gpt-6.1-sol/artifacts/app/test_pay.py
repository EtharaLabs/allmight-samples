import unittest
from datetime import datetime,timedelta,timezone
import pay
class PayrollRules(unittest.TestCase):
 def calc(self,shifts,rules='CA',rate=2000,rates=None,zone='America/Los_Angeles'):
  ps=[]
  for shift in shifts:
   for kind,at in shift:ps.append({'kind':kind,'time':datetime.fromisoformat(at),'job_code':'COOK' if kind=='in' else None})
  return pay.compute({}, {'timezone':zone,'ruleset':rules},ps,rates or [{'job_code':'COOK','rate_cents':rate,'effective_from':'2026-01-01'}])
 def shift(self,d,start=8,length=8):
  a=datetime(2026,11,d,start,tzinfo=timezone(timedelta(hours=-8)));return [('in',a.isoformat()),('out',(a+timedelta(hours=length)).isoformat())]
 def test_daily_double_and_meal(self):
  v=self.calc([self.shift(2,length=13)])['2026-11-01'];self.assertEqual((v['reg'],v['ot'],v['dt']),(28800,14400,3600));self.assertEqual((v['straight'],v['ot_premium'],v['dt_premium'],v['meal'],v['gross']),(26000,4000,2000,2000,34000))
 def test_weekly_regular_limit(self):
  v=self.calc([self.shift(d,length=9) for d in range(1,7)])['2026-11-01'];self.assertEqual((v['reg'],v['ot'],v['dt']),(144000,50400,0))
 def test_seventh(self):
  v=self.calc([self.shift(d,length=2) for d in range(1,7)]+[self.shift(7,length=10)])['2026-11-01'];self.assertEqual((v['reg'],v['ot'],v['dt']),(43200,28800,7200))
 def test_break(self):
  v=self.calc([[('in','2026-11-02T08:00:00-08:00'),('break_start','2026-11-02T13:00:00-08:00'),('break_end','2026-11-02T13:30:00-08:00'),('out','2026-11-02T17:00:00-08:00')]])['2026-11-01'];self.assertEqual(v['meals'],0);self.assertEqual(v['reg']+v['ot'],30600)
 def test_interruption(self):
  v=self.calc([[('in','2026-11-02T08:00:00-08:00'),('in','2026-11-02T09:00:00-08:00'),('out','2026-11-02T17:00:00-08:00')]])['2026-11-01'];self.assertTrue(v['errors']);self.assertEqual(v['reg'],0)
 def test_long_shift(self):
  v=self.calc([self.shift(2,length=17)])['2026-11-01'];self.assertTrue(v['errors']);self.assertEqual(v['gross'],0)
 def test_round(self):
  self.assertEqual(pay.rounded(datetime.fromisoformat('2026-11-02T08:03:00+00:00')),int(datetime.fromisoformat('2026-11-02T08:06:00+00:00').timestamp()))
 def test_blended(self):
  rates=[{'job_code':'COOK','rate_cents':2000,'effective_from':'2026-01-01'},{'job_code':'COOK','rate_cents':3000,'effective_from':'2026-11-06'}]
  v=self.calc([self.shift(d,length=8) for d in range(1,7)],rules='FLSA',rates=rates)['2026-11-01'];self.assertEqual((v['straight'],v['ot_premium']),(104000,8667))
 def test_dst_fold_real_elapsed(self):
  from zoneinfo import ZoneInfo
  z=ZoneInfo('America/Los_Angeles')
  a=datetime(2026,11,1,1,0,tzinfo=z,fold=0).astimezone(timezone.utc)
  b=datetime(2026,11,1,1,0,tzinfo=z,fold=1).astimezone(timezone.utc)
  v=self.calc([[('in',a.isoformat()),('out',b.isoformat())]])['2026-11-01'];self.assertEqual(v['reg'],3600)
 def test_cross_week(self):
  vs=self.calc([[('in','2026-11-07T22:00:00-08:00'),('out','2026-11-08T04:00:00-08:00')]])
  self.assertEqual(vs['2026-11-01']['reg'],7200);self.assertEqual(vs['2026-11-08']['reg'],14400);self.assertEqual(vs['2026-11-01']['meals'],1)
 def test_missing_rate(self):
  v=self.calc([self.shift(2)],rates=[{'job_code':'COOK','rate_cents':2000,'effective_from':'2026-11-03'}])['2026-11-01'];self.assertTrue(v['errors'])
 def test_multiple_shift_daily_total(self):
  v=self.calc([self.shift(2,start=6,length=5),self.shift(2,start=12,length=5)])['2026-11-01'];self.assertEqual(v['reg'],28800);self.assertEqual(v['ot'],7200);self.assertEqual(v['meals'],0)
if __name__=='__main__':unittest.main()
