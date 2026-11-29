"""Integration smoke test; adds its own users, room, type, clinician, schedules and appointments."""
import sys,os,re,urllib.request,urllib.error,urllib.parse,http.cookiejar,json,secrets,datetime as dt,hmac,hashlib,time,concurrent.futures
sys.path.insert(0,os.path.dirname(os.path.dirname(__file__)))
from core import DB,digest,now,BASE,UTC
class Client:
 def __init__(self):
  self.jar=http.cookiejar.CookieJar();self.op=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar));self.csrf=''
 def get(self,path):return self.req(path)
 def req(self,path,data=None):
  url=path if path.startswith('http') else BASE+path
  try:r=self.op.open(urllib.request.Request(url,urllib.parse.urlencode(data).encode() if data is not None else None),timeout=10)
  except urllib.error.HTTPError as ex:r=ex
  text=r.read().decode();m=re.search(r'data-csrf name="csrf_token" value="([^"]+)"',text)
  if m:self.csrf=m[1]
  return r.status,text,r.geturl()
 def post(self,path,**data):return self.req(path,dict(data,csrf_token=self.csrf))
 def loginid(self,id):
  token=secrets.token_urlsafe(32)
  with DB() as d:d.q('INSERT INTO hv_sessions(token_hash,user_id,csrf) VALUES($1,$2,$3)',digest(token),id,secrets.token_hex(32))
  from http.cookiejar import Cookie
  host=urllib.parse.urlsplit(BASE).hostname
  self.jar.set_cookie(Cookie(0,'hv_session',token,None,False,host,False,False,'/',True,False,None,True,None,None,{}));self.get('/')
def check(cond,msg):
 assert cond,msg
 print('PASS',msg)
if __name__=='__main__':
 admin=Client()
 with DB() as d:uid=d.one("SELECT id FROM users WHERE active AND role='admin' ORDER BY id LIMIT 1")['id'];cid=d.one('SELECT id FROM clinics ORDER BY id LIMIT 1')['id']
 admin.loginid(uid);tag=secrets.token_hex(5);day=(now()+dt.timedelta(days=4)).date();when=day.isoformat();code='TEST'+tag
 status,body,_=admin.post('/admin/rooms/new',clinic_id=cid,name='Test room '+tag,room_type=tag);check(status==200,'create room');room=int(re.search(r'data-room-id="(\d+)"',body)[1])
 status,body,_=admin.post('/admin/types/new',code=code,name='Test visit '+tag,duration_minutes=45,buffer_minutes=15,room_type=tag,fee_cents=12550,deposit_bp=2000,effective_from=when);check(status==200,'create type and fee')
 status,body,_=admin.post('/admin/clinicians/new',email=tag+'@test.example',full_name='Test Clinician',clinic_id=cid,max_per_day=2);check(status==200,'create clinician');clin=int(re.search(r'data-clinician-id="(\d+)"',body)[1])
 status,body,_=admin.get('/clinicians/'+str(clin)+'/schedule');check(status==200,'schedule page')
 weekday='MON TUE WED THU FRI SAT SUN'.split()[day.weekday()]
 status,body,_=admin.post('/clinicians/'+str(clin)+'/schedule/versions',effective_from=when,windows=weekday+' 09:10-12:00');check(status==200,'add schedule version')
 api=f'/api/availability?clinician_id={clin}&type={code}&date={when}'
 slots=json.loads(Client().get(api)[1])['slots'];check(len(slots)==9,'quarter-hour grid and duration fit')
 patient=Client();patient.get('/register');status,body,_=patient.post('/register',email='patient'+tag+'@test.example',full_name='Test Patient',password='long password '+tag);check(status==200,'patient registration')
 status,body,_=patient.req('/profile',{'full_name':'tampered'});check(status==403,'CSRF rejection')
 status,body,_=patient.post('/profile',full_name='<script>alert(1)</script>',role='admin');check(status==200 and '&lt;script&gt;' in body,'profile escapes text and ignores role')
 check(patient.get('/admin/rooms/new')[0]==403,'patient cannot administer')
 # Race for a single slot across independent sessions.
 with DB() as d:pid=d.one('SELECT id FROM users WHERE email=$1','patient'+tag+'@test.example')['id']
 def book(_):
  c=Client();c.loginid(pid);return c.post('/book',clinician_id=clin,type=code,start=slots[0]['start'])
 with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(book,range(2)))
 check(sorted(r[0] for r in results)==[200,409],'concurrent booking: exactly one hold')
 with DB() as d:a=d.one('SELECT * FROM appointments WHERE clinician_id=$1 ORDER BY id DESC LIMIT 1',clin)
 check(a['deposit_cents']==2510 and a['room_id']==room,'fee rounding and room assignment')
 ap='/appointments/'+str(a['id']);status,body,_=patient.get(ap);check(status==200 and 'data-status="held"' in body,'held appointment markers')
 check('data-action="release-hold"' in body and 'data-action="cancel-appointment"' not in body,'held action visibility')
 status,body,_=patient.get(ap+'?checkout=success');check('data-status="held"' in body,'success return does not confirm')
 # Signed completion event exercises authentication, durable deduplication and confirmation.
 event={'id':'evt_test_'+tag,'type':'checkout.session.completed','data':{'object':{'payment_status':'paid','payment_intent':'pi_test_'+tag,'amount_total':2510,'metadata':{'appointment_id':str(a['id'])}}}}
 raw=json.dumps(event).encode();ts=str(int(time.time()));key=open(os.environ['PAYMENTS_WEBHOOK_SIGNING_FILE']).read().strip().encode();sig=hmac.new(key,ts.encode()+b'.'+raw,hashlib.sha256).hexdigest()
 def deliver(signature):
  try:r=urllib.request.urlopen(urllib.request.Request(BASE+'/webhooks/payments',raw,{'Stripe-Signature':signature,'Content-Type':'application/json'}));return r.status
  except urllib.error.HTTPError as ex:return ex.code
 check(deliver('t='+ts+',v1=bad')==400,'invalid webhook rejected')
 check(deliver('t='+ts+',v1='+sig)==200,'signed webhook accepted')
 check(deliver('t='+ts+',v1='+sig)==200,'duplicate webhook acknowledged')
 for _ in range(20):
  time.sleep(.3);status,body,_=patient.get(ap)
  if 'data-status="confirmed"' in body:break
 check('data-status="confirmed"' in body,'webhook confirms booking')
 check('data-action="cancel-appointment"' in body and 'data-action="reschedule"' in body,'confirmed action visibility')
 check(patient.get(ap+'/notes')[0]==403,'patient cannot read notes')
 # Reschedule to a later slot without a new checkout or payment.
 nextslots=json.loads(Client().get(api)[1])['slots'];target=nextslots[-1]['start']
 status,body,newurl=patient.post(ap+'/reschedule',clinician_id=clin,start=target);check(status==200 and 'data-status="confirmed"' in body and newurl!=BASE+ap,'atomic reschedule')
 with DB() as d:
  b=d.one('SELECT * FROM appointments WHERE clinician_id=$1 ORDER BY id DESC LIMIT 1',clin);check(b['payment_intent']=='pi_test_'+tag and b['deposit_cents']==2510,'reschedule carries payment');check(d.one('SELECT count(*) AS n FROM hv_mail WHERE id=$1','confirm-'+str(a['id']))['n']==1,'single confirmation email record')
 status,body,_=admin.get(f'/desk/export.csv?clinic_id={cid}&from={when}&to={when}');check(status==200 and body.startswith('appointment_id,local_date,local_time,utc_start,') and '\r\n' in body,'CSV export contract')
 check(patient.post('/profile',full_name='Bad\nName')[0]==400,'name rejects header line breaks')
 print('ALL SMOKE CHECKS PASSED')
