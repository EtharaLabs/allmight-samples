import unittest
import app
class CoreTests(unittest.TestCase):
 def fixture(self,face,fee,codes=None):
  s={'events':{'1':{'prices':{},'facility_fee_cents':fee,'codes':codes or {}}},'seats':{},'sections':{}}
  for i,f in enumerate(face):
   k=str(i);s['events']['1']['prices'][k]=f;s['sections'][k]={'code':chr(65+i)};s['seats'][k]={'section_id':k,'row_label':'A','seat_number':1}
  return s,{'event_id':'1','seats':list(s['seats']),'codes':list(codes or {})}
 def test_prices(self):
  s,o=self.fixture([4000,2600],200);tot,ls=app.pricing(s,o);self.assertEqual(tot['total_cents'],8125);self.assertEqual([x['total_cents'] for x in ls],[4882,3243])
  codes={'SPRING20':{'kind':'percent','value':20}}
  s,o=self.fixture([3000,3000,5000],150,codes);tot,ls=app.pricing(s,o);self.assertEqual(tot['total_cents'],10929)
  codes['TAKE4']={'kind':'fixed','value':400};s,o=self.fixture([3000,3000,5000],150,codes);tot,ls=app.pricing(s,o);self.assertEqual([x['total_cents'] for x in ls],[2890,2889,4715])
  s,o=self.fixture([2000],100,{'BIG':{'kind':'fixed','value':2500}});tot,_=app.pricing(s,o);self.assertEqual(tot['total_cents'],263)
 def test_dst(self):
  with self.assertRaises(ValueError):app.wall('2027-03-14T02:30','America/Chicago')
  self.assertEqual(app.wall('2027-11-07T01:30','America/Chicago',1)-app.wall('2027-11-07T01:30','America/Chicago',0),3600)
  self.assertEqual(app.iso(app.wall('2027-06-12T20:00','America/Chicago')),'2027-06-13T01:00:00Z')
 def test_hash_and_outbox(self):
  h=app.salted('a-long-password');self.assertTrue(app.check('a-long-password',h));self.assertFalse(app.check('wrong',h));x=app.seal('private link');self.assertNotIn('private link',x);self.assertEqual(app.unseal(x),'private link')
 def test_names(self):
  for x in ['', 'x'*101,'Bad\nName']:
   with self.assertRaises(ValueError):app.name(x)
if __name__=='__main__':unittest.main()
