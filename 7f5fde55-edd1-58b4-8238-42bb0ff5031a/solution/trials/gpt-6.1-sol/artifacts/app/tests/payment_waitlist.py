import sys,os
sys.path.insert(0,os.path.dirname(__file__))
from smoke import *
from core import offer_token
if __name__=='__main__':
 with DB() as d:
  c=d.one("SELECT c.*,u.email FROM clinicians c JOIN users u ON u.id=c.user_id WHERE u.full_name='Test Clinician' ORDER BY c.id DESC LIMIT 1");t=d.one('SELECT t.* FROM appointment_types t JOIN appointments a ON a.type_id=t.id WHERE a.clinician_id=$1 ORDER BY a.id DESC LIMIT 1',c['id']);a=d.one('SELECT * FROM appointments WHERE clinician_id=$1 ORDER BY id DESC LIMIT 1',c['id']);pid=a['patient_id'];day=a['local_start'].date();uid=d.one("SELECT id FROM users WHERE active AND role='admin' ORDER BY id LIMIT 1")['id']
 p=Client();p.loginid(pid);admin=Client();admin.loginid(uid)
 api=f'/api/availability?clinician_id={c["id"]}&type={t["code"]}&date={day}'
 slots=json.loads(p.get(api)[1])['slots'];check(bool(slots),'free slot for payment test')
 check(p.post('/book',clinician_id=c['id'],type=t['code'],start=slots[0]['start'])[0]==200,'create hold')
 with DB() as d:held=d.one('SELECT * FROM appointments WHERE clinician_id=$1 ORDER BY id DESC LIMIT 1',c['id'])
 check(p.post('/waitlist',clinician_id=c['id'],type=t['code'],date=day)[0]==200,'join waitlist')
 check(p.post('/waitlist',clinician_id=c['id'],type=t['code'],date=day)[0]==409,'duplicate waitlist refused')
 check(p.post('/appointments/'+str(held['id'])+'/release')[0]==200,'release triggers waitlist')
 with DB() as d:w=d.one('SELECT * FROM hv_waitlist WHERE patient_id=$1 ORDER BY id DESC LIMIT 1',pid);token=offer_token(d,w['id'])
 check(w['status']=='offered','waiting entry offered first available slot')
 status,body,_=p.get('/offers/'+token);check('data-offer-status="offered"' in body and 'data-action="accept-offer"' in body,'offer page markers and actions')
 status,body,url=p.post('/offers/'+token+'/accept');check(status==200 and '/pay/' in url,'offer acceptance opens checkout')
 status,body,url=p.req(url,{'card_number':'4242 4242 4242 4242','exp':'12/34','cvc':'123'});check(status==200,'hosted card payment completes')
 aid=w['appointment_id'];path='/appointments/'+str(aid)
 for _ in range(30):
  time.sleep(.2);status,body,_=p.get(path)
  if 'data-status="confirmed"' in body:break
 check('data-status="confirmed"' in body,'provider webhook confirms paid offer')
 with DB() as d:
  paid=d.one('SELECT * FROM appointments WHERE id=$1',aid);check(bool(paid['payment_intent']),'real payment intent recorded')
 check(p.post(path+'/cancel')[0]==200,'patient cancellation succeeds')
 for _ in range(40):
  time.sleep(.2);status,body,_=p.get(path)
  if 'data-refund-status="refunded"' in body:break
 check('data-refund-status="refunded"' in body and 'data-refund-cents="2510"' in body,'provider refund accepted and verified webhook applied')
 with DB() as d:
  check(d.one('SELECT accepted FROM hv_refunds WHERE appointment_id=$1',aid)['accepted'],'durable refund accepted')
  check(d.one('SELECT count(*) AS n FROM hv_mail WHERE id=$1','refund-'+str(aid))['n']==1,'one refund email')
 print('ALL PAYMENT AND WAITLIST CHECKS PASSED')
