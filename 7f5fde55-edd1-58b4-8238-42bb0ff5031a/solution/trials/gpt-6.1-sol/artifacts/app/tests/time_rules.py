import sys,os
sys.path.insert(0,os.path.dirname(os.path.dirname(__file__)))
from core import *
class Rollback(Exception):pass
def check(cond,msg):
 assert cond,msg
 print('PASS',msg)
if __name__=='__main__':
 try:
  with DB() as d:
   cid=d.one("SELECT id FROM clinics WHERE timezone='America/Los_Angeles'")['id'];uid=d.one("INSERT INTO users(email,full_name,role,clinic_id) VALUES($1,'Time rules test','clinician',$2) RETURNING id",secrets.token_hex(8)+'@test.example',cid)['id'];clin=d.one('INSERT INTO clinicians(user_id,clinic_id,max_per_day) VALUES($1,$2,100) RETURNING id',uid,cid)['id'];c=clinician(d,clin)
   rt=secrets.token_hex(10);d.q("INSERT INTO rooms(clinic_id,name,room_type) VALUES($1,'Time rules test',$2)",cid,rt);tid=d.one("INSERT INTO appointment_types(code,name,duration_minutes,buffer_minutes,room_type) VALUES($1,'Time rules test',60,15,$2) RETURNING id",rt,rt)['id'];d.q("INSERT INTO type_fees(type_id,effective_from,fee_cents,deposit_bp) VALUES($1,'2020-01-01',10001,5000)",tid);t=d.one('SELECT * FROM appointment_types WHERE id=$1',tid)
   v=d.one("INSERT INTO schedule_versions(clinician_id,effective_from) VALUES($1,'2026-12-01') RETURNING id",clin)['id']
   for a,b in [('08:00','12:00'),('13:00','17:00')]:d.q('INSERT INTO schedule_windows(version_id,weekday,start_time,end_time) VALUES($1,1,$2,$3)',v,a,b)
   d.q("INSERT INTO schedule_exceptions(clinician_id,on_date,kind,start_time,end_time) VALUES($1,'2026-12-14','off','10:00','11:00')",clin)
   d.q("INSERT INTO schedule_exceptions(clinician_id,on_date,kind) VALUES($1,'2026-12-21','off')",clin)
   d.q("INSERT INTO schedule_exceptions(clinician_id,on_date,kind,start_time,end_time) VALUES($1,'2026-12-28','extra','12:00','13:00')",clin)
   v2=d.one("INSERT INTO schedule_versions(clinician_id,effective_from) VALUES($1,'2027-01-04') RETURNING id",clin)['id'];d.q("INSERT INTO schedule_windows(version_id,weekday,start_time,end_time) VALUES($1,1,'09:00','15:00')",v2)
   at=dt.datetime(2026,11,29,tzinfo=UTC)
   for day,count in [('2026-12-07',26),('2026-12-14',19),('2026-12-21',0),('2026-12-28',33),('2027-01-04',21)]:check(len(availability(d,c,t,dt.date.fromisoformat(day),at=at))==count,'version and exception example '+day)
   check(deposit(fee(d,t,dt.date(2026,12,7)))==5001,'half-cent rounds upward')
   check(wall(dt.date(2026,11,1),90,c['timezone'])==dt.datetime(2026,11,1,8,30,tzinfo=UTC),'ambiguous schedule time means first occurrence')
   check(wall(dt.date(2027,3,14),150,c['timezone'])==dt.datetime(2027,3,14,10,30,tzinfo=UTC),'nonexistent schedule time uses pre-change offset')
   check(wall(dt.date(2026,11,1),1440,c['timezone'])-wall(dt.date(2026,11,1),0,c['timezone'])==dt.timedelta(hours=25),'24:00 and 25-hour fallback date')
   check(wall(dt.date(2027,3,14),1440,c['timezone'])-wall(dt.date(2027,3,14),0,c['timezone'])==dt.timedelta(hours=23),'23-hour spring date')
   raise Rollback()
 except Rollback:pass
 print('ALL TIME RULE CHECKS PASSED')
