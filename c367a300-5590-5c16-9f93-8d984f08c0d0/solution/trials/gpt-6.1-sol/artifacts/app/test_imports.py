import unittest,csv,io
from datetime import date
from fractions import Fraction as F
from engine import Engine
from test_engine import Source
from domain import parse_import,NW,HD
class ImportSource(Source):
 def q(self,sql,args=()):
  if 'from securities where' in sql:return [dict(id=1,symbol='MPLR',isin='CA0000000001',name='Maple',currency='CAD'),dict(id=2,symbol='RHC',isin='DE000RHC7341',name='Rhein',currency='EUR'),dict(id=3,symbol='ALP',isin='AT0000ALP551',name='Alpen',currency='EUR')]
  if 'from fx_rates' in sql:return [dict(currency='CAD',rate_date=date(2020,1,1),rate=F('1.36'),quote='units_per_usd'),dict(currency='EUR',rate_date=date(2020,1,1),rate=F('1.085'),quote='usd_per_unit')]
  return super().q(sql,args)
class ImportTests(unittest.TestCase):
 def setUp(self):self.e=Engine(ImportSource([]),1)
 def test_northwind(self):
  raw=('\ufeffarbitrary "junk\nAccount Number: ABC\n'+','.join(NW)+'\n03/02/2026,03/04/2026,SELL,MPLR,MAPLE RAIL,"(1,200)",88.1000,9.99,"105,710.01",CAD,NW26-000230\n').encode()
  ts,dup,errors=parse_import(self.e,dict(id=1,broker='northwind',account_number='ABC'),raw)
  self.assertEqual(errors,[]);self.assertEqual(dup,0);self.assertEqual(ts[0]['quantity'],1200);self.assertEqual(ts[0]['amount'],F('105710.01'));self.assertEqual(ts[0]['line'],4)
 def test_harbor(self):
  raw=('Depot: XYZ\r\n'+';'.join(HD)+'\r\n14.03.2026;18.03.2026;Purchase;DE000RHC7341;Rhein Chemie AG;1.200;185,4200;4,90;-222.508,90;EUR;HD-2026-00412\r\n16.03.2026;16.03.2026;Dividend reinvestment;AT0000ALP551;Alpen Versicherung AG;0,4375;52,1600;0,00;-22,82;EUR;HD-2026-00419\r\n').encode()
  ts,dup,errors=parse_import(self.e,dict(id=1,broker='harbor',account_number='XYZ'),raw)
  self.assertEqual(errors,[]);self.assertEqual([t['quantity'] for t in ts],[F(1200),F('.4375')]);self.assertEqual([t['amount'] for t in ts],[F('222508.90'),F('22.82')])
 def test_duplicates_multiline_and_failures(self):
  o=io.StringIO(newline='');o.write('Account Number: ABC\r\n');w=csv.writer(o);w.writerow(NW)
  row=['03/02/2026','','BUY','MPLR','quoted, "name"\nsecond line','10','','','-100.00','CAD','REF']
  w.writerow(row);w.writerow(row);row[8]='-101.00';w.writerow(row);w.writerow(['02/30/2026','','UNKNOWN','MPLR','','1','','','100','CAD','BAD'])
  ts,dup,errors=parse_import(self.e,dict(id=1,broker='northwind',account_number='ABC'),o.getvalue().encode())
  self.assertEqual(dup,1);self.assertEqual(len(ts),1);self.assertEqual([x[0] for x in errors],[7,9])
if __name__=='__main__':unittest.main()
