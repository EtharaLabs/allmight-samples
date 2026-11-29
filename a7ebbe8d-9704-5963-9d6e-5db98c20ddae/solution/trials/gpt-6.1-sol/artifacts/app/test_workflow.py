"""Full payroll workflow with disposable records, including simultaneous finalization."""
import threading,secrets,re,json,csv,io
from http.server import ThreadingHTTPServer
from concurrent.futures import ThreadPoolExecutor
import app,test_http
from db import DB
srv=ThreadingHTTPServer(('127.0.0.1',0),app.Handler);threading.Thread(target=srv.serve_forever,daemon=True).start();test_http.BASE='http://127.0.0.1:'+str(srv.server_port);req=test_http.request
sid=secrets.token_urlsafe(32);csrf=secrets.token_urlsafe(32);eid=None;device=None;runids=[];prefix='workflow-'+secrets.token_hex(6)
def post(path,fields):return req(path,dict(fields,csrf=csrf),sid)
def draft(start):
 c,h,b=post('/payroll/runs',{'period_start':start});assert c==303,(c,b);rid=int(h['Location'].rsplit('/',1)[1]);runids.append(rid);return rid
def data(rid):
 with DB() as db:return json.loads(db.q('select data from sb_runs where id=$1',(rid,))[0]['data'])
try:
 with DB() as db:db.q('insert into sb_sessions(hash,employee_id,csrf) values($1,1,$2)',(app.digest(sid),csrf))
 c,h,b=post('/admin/employees/new',{'email':prefix+'@shiftbook.example','full_name':'=Test, "Cook"','location_id':'1','manager_id':'','role':'employee','job_code':'COOK','rate_cents':'2000','effective_from':'2026-09-20'});assert c==303,(c,b);eid=int(h['Location'].rsplit('/',1)[1])
 c,h,b=post('/admin/devices',{'location_id':1,'label':prefix});device=int(re.search(r'data-device-id="(\d+)"',b)[1]);key=re.search(r'data-device-key="([^"]+)"',b)[1]
 punches=[{'punch_id':prefix+'-in','employee_id':eid,'kind':'in','at':'2026-09-21T08:00:00-07:00','job_code':'COOK'},{'punch_id':prefix+'-out','employee_id':eid,'kind':'out','at':'2026-09-21T17:00:00-07:00'}]
 c,h,b=req('/api/punches',{'punches':punches},js=True,bearer=key);assert [r['status'] for r in json.loads(b)['results']]==['accepted','accepted']
 c,h,b=req('/api/punches',{'punches':punches},js=True,bearer=key);assert [r['status'] for r in json.loads(b)['results']]==['duplicate','duplicate']
 approve='/employees/'+str(eid)+'/weeks/2026-09-20/approve';assert post(approve,{})[0]==303
 rid=draft('2026-09-20');assert data(rid)['lines'][0]['gross']==21000
 assert post('/admin/employees/'+str(eid)+'/rates',{'job_code':'COOK','rate_cents':2500,'effective_from':'2026-09-21'})[0]==303
 assert 'data-status="pending"' in req('/employees/'+str(eid)+'/timesheet?week=2026-09-20',cookie=sid)[2]
 assert post('/payroll/runs/'+str(rid)+'/finalize',{'version':1})[0]==409
 assert post(approve,{})[0]==303;assert draft('2026-09-20')==rid
 assert data(rid)['lines'][0]['gross']==26250
 with ThreadPoolExecutor(max_workers=2) as pool:codes=list(pool.map(lambda _:post('/payroll/runs/'+str(rid)+'/finalize',{'version':2})[0],range(2)))
 assert sorted(codes)==[303,409],codes
 c,h,b=req('/payroll/runs/'+str(rid)+'/export.csv',cookie=sid);rows=list(csv.reader(io.StringIO(b)));assert rows[1][1]=='\'=Test, "Cook"';assert rows[1][-1]=='26250'
 assert post('/payroll/runs',{'period_start':'2026-09-20'})[0]==409
 assert post('/admin/employees/'+str(eid)+'/rates',{'job_code':'COOK','rate_cents':3000,'effective_from':'2026-09-20'})[0]==400 # original effective date already exists
 assert post('/admin/employees/'+str(eid)+'/rates',{'job_code':'COOK','rate_cents':3000,'effective_from':'2026-09-22'})[0]==303 # no effect on Monday
 assert post('/admin/employees/'+str(eid)+'/rates',{'job_code':'COOK','rate_cents':3000,'effective_from':'2026-09-19'})[0]==303 # superseded; no effect
 with DB() as db:
  assert db.q('select count(*) AS n from sb_mail where dedup=$1',('run:'+str(rid)+':'+str(eid),))[0]['n']==1
 assert data(rid)['lines'][0]['gross']==26250
 extra=[{'punch_id':prefix+'-extra-in','employee_id':eid,'kind':'in','at':'2026-09-22T08:00:00-07:00','job_code':'COOK'},{'punch_id':prefix+'-extra-out','employee_id':eid,'kind':'out','at':'2026-09-22T12:00:00-07:00'}]
 req('/api/punches',{'punches':extra},js=True,bearer=key)
 assert post(approve,{})[0]==303
 rid2=draft('2026-10-04');adjustment=data(rid2)['lines'][0];assert adjustment['gross']==12231 and adjustment['adjustment']==12231 and adjustment['straight']==0,adjustment
 print('Payroll workflow checks passed; concurrent finalize:',codes)
finally:
 srv.shutdown()
 with DB() as db:
  for rid in set(runids):
   db.q('delete from sb_mail where dedup like $1',('run:'+str(rid)+':%',));db.q('delete from sb_runs where id=$1',(rid,))
  if eid:
   for table in ('sb_punches','sb_approvals','job_rates','sb_auth','sb_sessions','sb_resets'):db.q('delete from '+table+' where employee_id=$1',(eid,))
   db.q('delete from employees where id=$1',(eid,))
  if device:db.q('delete from sb_devices where id=$1',(device,))
  db.q('delete from sb_sessions where hash=$1',(app.digest(sid),))
