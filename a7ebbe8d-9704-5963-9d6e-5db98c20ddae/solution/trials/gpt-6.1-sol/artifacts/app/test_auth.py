"""Authentication integration checks, using a disposable employee and an in-memory email sink."""
import threading,secrets,re,json
from http.server import ThreadingHTTPServer
from urllib.parse import urlsplit
from http.cookies import SimpleCookie
import app,test_http
from db import DB
messages=[]
app.send_email=lambda e,s,b:messages.append((e,s,b))
srv=ThreadingHTTPServer(('127.0.0.1',0),app.Handler)
threading.Thread(target=srv.serve_forever,daemon=True).start()
test_http.BASE='http://127.0.0.1:'+str(srv.server_port)
req=test_http.request
email='auth-test-'+secrets.token_hex(6)+'@shiftbook.example';eid=None
def cookie(h):
 c=SimpleCookie();c.load(h['Set-Cookie']);return c['shiftbook'].value
def csrf(b):return re.search(r'name="csrf" data-csrf value="([^"]+)"',b)[1]
try:
 with DB() as db:eid=db.q("insert into employees(email,full_name,location_id,role,hired_on) values($1,'Auth test',1,'employee','2026-11-01') returning id",(email,))[0]['id']
 code,h,b=req('/password-reset');sid=cookie(h);token=csrf(b)
 a=req('/password-reset',{'csrf':token,'email':'  '+email.upper()+'  '},sid);b=req('/password-reset',{'csrf':token,'email':'unknown@example.invalid'},sid);assert a[0]==b[0] and a[2]==b[2];assert len(messages)==1
 path=urlsplit(re.search(r'http://\S+',messages[-1][2])[0]).path
 req('/password-reset',{'csrf':token,'email':email},sid);assert req(path,cookie=sid)[0]==400
 path=urlsplit(re.search(r'http://\S+',messages[-1][2])[0]).path
 assert req(path,{'csrf':token,'password':'a-good-test-password'},sid)[0]==303
 assert req(path,{'csrf':token,'password':'other-password'},sid)[0]==400
 assert req('/signin',{'csrf':token,'email':email,'password':'wrong'},sid)[0]==200
 code,h,b=req('/signin?next=https://example.invalid',{'csrf':token,'email':email.upper(),'password':'a-good-test-password'},sid);assert code==303 and h['Location']=='/timesheet';signed=cookie(h);assert signed!=sid
 assert req('/profile',cookie=sid)[0]==303
 code,h,b=req('/profile',cookie=signed);signedcsrf=csrf(b)
 assert req('/profile',{'csrf':signedcsrf,'full_name':'<script>alert(1)</script>','role':'payroll_admin'},signed)[0]==303
 code,h,b=req('/profile',cookie=signed);assert '&lt;script&gt;' in b and '<script>' not in b
 with DB() as db:assert db.q('select role from employees where id=$1',(eid,))[0]['role']=='employee'
 req('/password-reset',{'csrf':signedcsrf,'email':email},signed);path=urlsplit(re.search(r'http://\S+',messages[-1][2])[0]).path
 req(path,{'csrf':signedcsrf,'password':'another-good-password'},signed);assert req('/profile',cookie=signed)[0]==303
 code,h,b=req('/signin');sid=cookie(h);token=csrf(b)
 for i in range(5):req('/signin',{'csrf':token,'email':email,'password':'wrong'},sid)
 code,h,b=req('/signin',{'csrf':token,'email':email,'password':'another-good-password'},sid);assert code==200 and 'temporarily locked' in b
 print('Authentication checks passed')
finally:
 srv.shutdown()
 if eid:
  with DB() as db:
   for table in ('sb_auth','sb_sessions','sb_resets'):db.q('delete from '+table+' where employee_id=$1',(eid,))
   db.q('delete from employees where id=$1',(eid,))
