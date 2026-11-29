"""Integration smoke checks; run against a local running Shiftbook with env exported."""
import urllib.request as U,urllib.parse as P,urllib.error as E,json,secrets,re,time
from db import DB
from app import digest
BASE='http://127.0.0.1:8080'
class NoRedirect(U.HTTPRedirectHandler):
 def redirect_request(self,*args):return None
op=U.build_opener(NoRedirect)
def request(path,data=None,cookie=None,js=False,bearer=None):
 headers={}
 if cookie:headers['Cookie']='shiftbook='+cookie
 if bearer:headers['Authorization']='Bearer '+bearer
 if js:headers['Content-Type']='application/json';data=json.dumps(data).encode()
 elif data is not None:data=P.urlencode(data).encode()
 try:r=op.open(U.Request(BASE+path,data=data,headers=headers))
 except E.HTTPError as e:r=e
 return r.code,dict(r.headers),r.read().decode()
def run():
 admin=secrets.token_urlsafe(32);employee=secrets.token_urlsafe(32);csrf=secrets.token_urlsafe(32);runid=None;device=None
 with DB() as db:
  eid=db.q("select id from employees where role='employee' and active limit 1")[0]['id']
  db.q('insert into sb_sessions(hash,employee_id,csrf) values($1,1,$2),($3,$4,$2)',(digest(admin),csrf,digest(employee),eid))
 try:
  assert request('/healthz')[0]==200
  assert request('/timesheet')[0]==303
  for path in ['/timesheet?week=2026-11-01','/approvals','/profile','/admin/employees/new','/admin/employees/3','/admin/devices','/payroll']:
   code,headers,body=request(path,cookie=admin);assert code==200,(path,code,body);assert headers['Cache-Control']=='no-store';assert headers['X-Frame-Options']=='DENY';assert 'data-csrf' in body
  assert request('/payroll',cookie=employee)[0]==403
  assert request('/admin/devices',{'location_id':1,'label':'bad'},admin)[0]==403
  assert request('/profile',{'csrf':csrf,'full_name':'bad\nname'},employee)[0]==400
  code,h,b=request('/admin/devices',{'csrf':csrf,'location_id':1,'label':'Integration test clock'},admin);assert code==200
  device=int(re.search(r'data-device-id="(\d+)"',b)[1]);key=re.search(r'data-device-key="([^"]+)"',b)[1]
  code,h,b=request('/api/punches',{'punches':[{}, {'punch_id':'test','employee_id':eid,'kind':'in','at':'2026-11-01T00:00:00'}]},js=True,bearer=key);assert code==200 and all(r['status']=='rejected' for r in json.loads(b)['results'])
  assert request('/api/punches',{'punches':'wrong'},js=True,bearer=key)[0]==400
  assert request('/api/punches',{'punches':[]},js=True,bearer='bad')[0]==401
  t=time.monotonic();code,h,b=request('/payroll/runs',{'csrf':csrf,'period_start':'2026-12-27'},admin);assert code==303,(code,b);runid=int(h['Location'].rsplit('/',1)[1]);print('Draft request seconds',round(time.monotonic()-t,2))
  code,h,b=request(h['Location'],cookie=admin);assert code==200 and 'data-run-status="draft"' in b
  code,h,b=request('/payroll/runs/'+str(runid)+'/export.csv',cookie=admin);assert code==200 and b.startswith('employee_id,full_name,location,reg_hours') and '\r\n' in b
  assert request('/payroll/runs/'+str(runid)+'/finalize',{'csrf':csrf,'version':'0'},admin)[0]==409
  assert request('/signout',{'csrf':csrf},admin)[0]==303
  assert request('/profile',cookie=admin)[0]==303
  print('HTTP checks passed')
 finally:
  with DB() as db:
   db.q('delete from sb_sessions where hash=$1 or hash=$2',(digest(admin),digest(employee)))
   if runid:db.q("delete from sb_runs where id=$1 and status='draft'",(runid,))
   if device:db.q('delete from sb_devices where id=$1',(device,))
if __name__=='__main__':run()
