import sys,os
sys.path.insert(0,os.path.dirname(__file__))
from smoke import *
from core import offer_token
if __name__=='__main__':
 with DB() as d:
  a=d.one("SELECT a.* FROM appointments a JOIN clinicians c ON c.id=a.clinician_id JOIN users u ON u.id=c.user_id WHERE u.full_name='Test Clinician' AND a.status='confirmed' ORDER BY a.id DESC LIMIT 1");t=d.one('SELECT code FROM appointment_types WHERE id=$1',a['type_id']);day=a['local_start'].date();cid=a['clinician_id'];pid=a['patient_id']
 p=Client();p.loginid(pid);api=f'/api/availability?clinician_id={cid}&type={t["code"]}&date={day}';slots=json.loads(p.get(api)[1])['slots'];check(bool(slots),'slot for expiry test')
 check(p.post('/book',clinician_id=cid,type=t['code'],start=slots[0]['start'])[0]==200,'held appointment for expiry')
 with DB() as d:h=d.one('SELECT * FROM appointments WHERE clinician_id=$1 ORDER BY id DESC LIMIT 1',cid)
 check(p.post('/waitlist',clinician_id=cid,type=t['code'],date=day)[0]==200,'first waiting patient')
 p2=Client();p2.get('/register');tag=secrets.token_hex(5);p2.post('/register',email=tag+'@test.example',full_name='Expiry Second Patient',password='expiry password '+tag);check(p2.post('/waitlist',clinician_id=cid,type=t['code'],date=day)[0]==200,'second waiting patient')
 with DB() as d:d.q('UPDATE appointments SET hold_until=$1 WHERE id=$2',now()-dt.timedelta(seconds=1),h['id'])
 for _ in range(30):
  time.sleep(.2)
  with DB() as d:w=d.one("SELECT * FROM hv_waitlist WHERE patient_id=$1 AND clinician_id=$2 ORDER BY id DESC LIMIT 1",pid,cid)
  if w['status']=='offered':break
 check(w['status']=='offered','hold expiry offers first waiting patient')
 with DB() as d:
  check(d.one('SELECT status FROM appointments WHERE id=$1',h['id'])['status']=='expired','hold status expired');d.q('UPDATE appointments SET hold_until=$1 WHERE id=$2',now()-dt.timedelta(seconds=1),w['appointment_id']);d.q('UPDATE hv_waitlist SET expires=$1 WHERE id=$2',now()-dt.timedelta(seconds=1),w['id'])
 for _ in range(30):
  time.sleep(.2)
  with DB() as d:w2=d.one('SELECT * FROM hv_waitlist WHERE clinician_id=$1 ORDER BY id DESC LIMIT 1',cid)
  if w2['status']=='offered':break
 check(w2['status']=='offered','offer expiry hands off to next waiting patient')
 with DB() as d:token=offer_token(d,w2['id']);oldtoken=offer_token(d,w['id'])
 check(p.get('/offers/'+oldtoken)[1].find('data-offer-status="expired"')>=0,'expired offer marker')
 check(p.post('/offers/'+oldtoken+'/accept')[0]==409,'expired offer cannot be accepted')
 p2.get('/offers/'+token);check(p2.post('/offers/'+token+'/decline')[0]==200,'offer can be declined')
 check('data-offer-status="declined"' in p2.get('/offers/'+token)[1],'declined offer marker')
 check(len(json.loads(p.get(api)[1])['slots'])>0,'decline frees slot')
 print('ALL EXPIRY CHECKS PASSED')
