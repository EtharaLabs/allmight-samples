import os,secrets,json,urllib.request,urllib.error,urllib.parse,re,time
import app
from db import DB,lit
base=os.environ['PUBLIC_BASE_URL'].rstrip('/')
def call(path,token=None,data=None):
 headers={'Cookie':'pp_session='+token} if token else {}
 req=urllib.request.Request(base+path,headers=headers,data=None if data is None else urllib.parse.urlencode(data).encode())
 try:
  with urllib.request.urlopen(req,timeout=15) as r:return r.status,r.read().decode(),dict(r.headers)
 except urllib.error.HTTPError as e:return e.code,e.read().decode(),dict(e.headers)
app.initialize();d=DB();d.q('begin');d.q('select pg_advisory_xact_lock(719342)');c=app.Context(d);tokens={}
for role in ['buyer','picker','supervisor','finance']:
 token=secrets.token_urlsafe(32);u=next(u for u in c.users.values() if u['active'] and u['role']==role);c.s['sessions'][app.hashed(token)]={'user_id':u['id'],'csrf':'http-test'};tokens[role]=token
c.save();d.q('commit');d.close()
try:
 assert call('/healthz')[0]==200
 status,body,headers=call('/signin');assert status==200 and 'data-csrf' in body and 'HttpOnly' in headers['Set-Cookie']
 assert call('/profile',tokens['buyer'],{'full_name':'not changed'})[0]==403
 assert call('/users/new',tokens['buyer'])[0]==403
 assert call('/orders/new',tokens['picker'])[0]==403
 for role,path in [('buyer','/'),('buyer','/orders/new'),('buyer','/account/api-keys'),('supervisor','/waves'),('supervisor','/receipts/new'),('supervisor','/lots/1'),('finance','/users/new'),('finance','/customers/new'),('finance','/prices')]:
  status,body,_=call(path,tokens[role]);assert status==200,(role,path,status);assert 'data-action="signout"' in body
 start=time.monotonic();status,body,_=call('/reports/on-hand.csv',tokens['supervisor']);assert status==200 and body.startswith('lot_id,sku,lot_code,bin,expiry_date,on_hand,reserved,available,status\r\n');assert time.monotonic()-start<60
 status,body,_=call('/reports/valuation.csv?as_of='+urllib.parse.quote(app.stamp()),tokens['finance']);assert status==200
 # End session, then a copied cookie must no longer open the signed-in page.
 call('/signout',tokens['buyer'],{'csrf':'http-test'})
 status,body,_=call('/profile',tokens['buyer']);assert 'data-action="signin"' in body
 print('PASS: HTTP health, cookie attributes, CSRF refusal, role restrictions, pages, reports, signout invalidation')
finally:
 d=DB();d.q('begin');d.q('select pg_advisory_xact_lock(719342)');c=app.Context(d)
 for token in tokens.values():c.s['sessions'].pop(app.hashed(token),None)
 c.save();d.q('commit');d.close()
