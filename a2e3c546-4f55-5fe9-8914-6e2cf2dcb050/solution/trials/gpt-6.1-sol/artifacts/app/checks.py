"""Transactional integration checks; all test business changes roll back."""
import os,json
from datetime import timedelta
import app
from db import DB

def run():
 app.initialize();d=DB();d.q('begin');d.q('select pg_advisory_xact_lock(719342)');c=app.Context(d)
 try:
  # Worked distances and tax rounding.
  bs=[{'code':code,'aisle':a,'bay':b} for code,a,b in [('A03-07-2',3,7),('A05-15-1',5,15),('A03-18-4',3,18),('A05-04-3',5,4)]]
  stops,distance=app.route(bs);assert distance==82,(distance,stops)
  assert [b['code'] for b in stops]==['A03-07-2','A03-18-4','A05-15-1','A05-04-3']
  assert app.tax(11670,'0.08875')==1036
  assert app.tax(1,'0.5')==1
  assert app.verify('example secret',app.password('example secret'))
  assert not app.verify('wrong',app.password('example secret'))
  u=next(u for u in c.users.values() if u['role']=='buyer' and u['active'])
  cust=c.customers[u['customer_id']];cust['allow_split_cases']=True;cust['backorders_allowed']=True;cust['approval_limit_cents']=None;cust['min_shelf_life_days']=0
  o=c.create_order(u,{'ship_date':str(app.today()),'lines':[{'sku':'OIL-00001','qty':12}],'po_number':'test <tag>'})
  assert o['status']=='awaiting_payment'
  o['paid']=True;o['payment_intent']='test_intent';c.shortage(o,o['lines'][0],12);c.refresh(o)
  pub=c.public(o);line=pub['lines'][0];assert line['qty']==line['reserved']+line['backordered']+line['cancelled']+line['shipped']
  for lot in c.lots.values():assert c.reserved(lot['id'])<=lot['on_hand']
  h=app.Handler.__new__(app.Handler);h.c=c;h.u=next(u for u in c.users.values() if u['role']=='supervisor' and u['active']);h.csrf='test';h.query={};h.multi={};h.result=None
  h.post=True;h.f={'zone':'A','ship_date':o['ship_date'],'max_tasks':'12'};h.waves('/waves')
  assert h.result[0]==303,h.result
  wid=int(h.result[3]['Location'].split('/')[-1]);h.post=False;h.waves('/waves/'+str(wid));assert 'data-route-distance=' in h.result[1]
  for t in list(c.tasks()):
   if t['order_id']==o['id'] and t['wave_id']==wid:
    lot=c.lots[t['lot_id']];h.post=True;h.f={'bin_code':c.bins[lot['bin_id']]['code'],'lot_code':lot['lot_code'],'units':str(t['units'])};h.waves('/pick-tasks/'+str(t['id'])+'/confirm')
  h.post=True;h.f={};h.orders('/orders/'+str(o['id'])+'/ship');sid=int(h.result[3]['Location'].split('/')[-1]);assert c.public(o)['lines'][0]['shipped']>0
  h.post=False;h.fulfilment('/shipments/'+str(sid));assert 'data-invoice-total-cents=' in h.result[1]
  h.u=u;h.post=True;h.f={'line_no':'1','units':'1','reason':'Check return'};h.orders('/orders/'+str(o['id'])+'/rmas');rid=int(h.result[3]['Location'].split('/')[-1])
  h.u=next(u for u in c.users.values() if u['role']=='supervisor' and u['active']);h.f={};h.fulfilment('/rmas/'+str(rid)+'/receive');assert c.s['rmas'][str(rid)]['credit']>0
  h.f={'outcome':'restock'};h.fulfilment('/rmas/'+str(rid)+'/inspect');assert c.s['rmas'][str(rid)]['status']=='closed'
  h.post=False;h.report('/reports/on-hand.csv');assert h.result[0]==200;assert h.result[1].startswith('lot_id,sku,lot_code,bin,expiry_date,on_hand,reserved,available,status\r\n')
  h.u=next(u for u in c.users.values() if u['role']=='finance' and u['active']);h.query={'as_of':[app.stamp()]};h.report('/reports/valuation.csv');assert h.result[0]==200
  print('PASS: route, money rounding, password hashes, order pricing, allocation conservation, waves, picks, shipping, invoice, returns, restock, on-hand and valuation')
 finally:d.q('rollback');d.close()
if __name__=='__main__':run()
