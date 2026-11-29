import app,json,os,time,hmac,hashlib
from db import DB

def run():
 app.initialize();d=DB();d.q('begin');d.q('select pg_advisory_xact_lock(719342)');c=app.Context(d)
 try:
  h=app.Handler.__new__(app.Handler);h.c=c;h.u=None;h.csrf='csrf';h.query={};h.multi={};h.result=None;h.sid='test-session';h.post=True
  captured=[];original=app.sendmail;app.sendmail=lambda *args:captured.append(args)
  u=next(u for u in c.users.values() if u['role']=='buyer' and u['active']);email=u['email'].strip().lower()
  h.f={'email':' '+email.upper()+' '};h.route('/password-reset');assert len(captured)==1
  link=captured[-1][-1].split()[-1];assert link.startswith(app.BASE);token=link.split('/')[-1];first=token
  h.route('/password-reset');assert len(captured)==2;second=captured[-1][-1].split()[-1].split('/')[-1]
  try:h.route('/password-reset/'+first);raise AssertionError('replaced token worked')
  except app.Bad as e:assert e.status==410
  h.f={'password':'sufficient secret'};h.route('/password-reset/'+second)
  try:h.route('/password-reset/'+second);raise AssertionError('used token worked')
  except app.Bad as e:assert e.status==410
  h.f={'email':email,'password':'wrong'}
  try:h.route('/signin');raise AssertionError('wrong password worked')
  except app.Bad as e:assert e.status==422
  c.s['sessions']['test-session']={'user_id':None,'csrf':'csrf'};h.f={'email':' '+email.upper()+' ','password':'sufficient secret'};h.query={'next':['//attacker.example']};h.route('/signin');assert h.result[3]['Location']=='/' and 'test-session' not in c.s['sessions'];assert 'HttpOnly' in h.setcookie and 'SameSite=Lax' in h.setcookie
  h.f={'email':'unknown@example.test'};h.query={};h.route('/password-reset');assert len(captured)==2
  h.u=u
  try:h.management('/users/new');raise AssertionError('buyer saw user management')
  except app.Bad as e:assert e.status==403
  other=next(x for x in c.customers.values() if x['id']!=u['customer_id'])
  try:h.own({'customer_id':other['id']});raise AssertionError('company leak')
  except app.Bad as e:assert e.status==404
  # Only correctly signed checkout completion can allocate. Repeated completions remain inert.
  cust=c.customers[u['customer_id']];cust['allow_split_cases']=True;cust['approval_limit_cents']=None
  o=c.create_order(u,{'ship_date':str(app.today()),'lines':[{'sku':'OIL-00001','qty':12}]});o['session']='cs_test'
  event={'id':'event_test','type':'checkout.session.completed','data':{'object':{'id':'cs_test','metadata':{'order_id':str(o['id'])},'payment_status':'paid','amount_total':o['total_cents'],'payment_intent':'pi_test'}}}
  h.raw=json.dumps(event).encode();h.headers={'Stripe-Signature':'bad'}
  try:h.webhook();raise AssertionError('invalid signature accepted')
  except app.Bad as e:assert e.status==400 and not o['paid']
  t=str(int(time.time()));key=open(os.environ['PAYMENTS_WEBHOOK_SIGNING_FILE']).read().strip();sig=hmac.new(key.encode(),t.encode()+b'.'+h.raw,hashlib.sha256).hexdigest();h.headers={'Stripe-Signature':'t='+t+',v1='+sig};h.webhook();assert o['paid'];public=c.public(o);h.webhook();assert c.public(o)==public
  # New event id for same completion also cannot allocate twice.
  event['id']='second_event';h.raw=json.dumps(event).encode();sig=hmac.new(key.encode(),t.encode()+b'.'+h.raw,hashlib.sha256).hexdigest();h.headers={'Stripe-Signature':'t='+t+',v1='+sig};h.webhook();assert c.public(o)==public
  print('PASS: reset normalization, replacement, single use, password refusal, session rotation, redirect safety, role/company isolation, signed checkout, webhook replay')
 finally:
  app.sendmail=original;d.q('rollback');d.close()
if __name__=='__main__':run()
