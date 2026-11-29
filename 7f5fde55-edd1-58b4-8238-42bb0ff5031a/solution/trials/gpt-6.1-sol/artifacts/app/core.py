import os,datetime as dt,hashlib,hmac,secrets,json,urllib.request,urllib.parse,smtplib,time,threading
from email.message import EmailMessage
from email.utils import formataddr
from zoneinfo import ZoneInfo
from db import DB,DBError
UTC=dt.timezone.utc
E=os.environ
BASE=E['PUBLIC_BASE_URL'].rstrip('/')
def now():return dt.datetime.now(UTC)
def ttl(key):return dt.timedelta(seconds=int(E[key]))
def digest(t):return hashlib.sha256(t.encode()).hexdigest()
def norm(s):return s.strip().lower()
def account(d,email):return d.one('SELECT * FROM users WHERE lower(btrim(email,chr(32)||chr(9)||chr(10)||chr(13)||chr(11)||chr(12)))=$1 AND active ORDER BY id LIMIT 1',norm(email))
def lock(d):d.q('SELECT pg_advisory_xact_lock(8237421)')
def provider(path,data,idem=None):
 req=urllib.request.Request(E['PAYMENTS_API_URL'].rstrip('/')+path,urllib.parse.urlencode(data).encode(),{'Idempotency-Key':idem} if idem else {})
 with urllib.request.urlopen(req,timeout=2) as r:return json.load(r)
def init():
 with DB() as d:
  # Each statement is independently idempotent.
  for sql in open(os.path.join(os.path.dirname(__file__),'schema.sql')).read().split(';'):
   if sql.strip():d.q(sql)
  d.q("INSERT INTO hv_settings VALUES('offer_secret',$1) ON CONFLICT DO NOTHING",secrets.token_hex(32))
 try:provider('/v1/webhook_endpoints',{'url':BASE+'/webhooks/payments'})
 except Exception:pass
APPS='''SELECT a.*,c.clinic_id,c.user_id AS clinician_user_id,cl.name AS clinic_name,cl.timezone,u.full_name AS clinician_name,p.full_name AS patient_name,p.email AS patient_email,p.active AS patient_active,t.code,t.name AS type_name,t.duration_minutes,t.buffer_minutes FROM appointments a JOIN clinicians c ON c.id=a.clinician_id JOIN clinics cl ON cl.id=c.clinic_id JOIN users u ON u.id=c.user_id JOIN users p ON p.id=a.patient_id JOIN appointment_types t ON t.id=a.type_id '''
def enrich(a):
 a['start']=a['local_start'].replace(tzinfo=ZoneInfo(a['timezone']),fold=a['fold']).astimezone(UTC);return a
def appointment(d,id):
 a=d.one(APPS+' WHERE a.id=$1',id);return enrich(a) if a else None
def clinician(d,id):return d.one('SELECT c.*,cl.name AS clinic_name,cl.timezone,u.full_name FROM clinicians c JOIN clinics cl ON cl.id=c.clinic_id JOIN users u ON u.id=c.user_id WHERE c.id=$1',id)
def typ(d,code):return d.one('SELECT * FROM appointment_types WHERE code=$1',code)
def fee(d,t,date):return d.one('SELECT * FROM type_fees WHERE type_id=$1 AND effective_from<=$2 ORDER BY effective_from DESC LIMIT 1',t['id'],date)
def deposit(f):return (f['fee_cents']*f['deposit_bp']+5000)//10000
def money(c):return f'${c/100:,.2f}'
def local(a):return a['start'].astimezone(ZoneInfo(a['timezone']))
def description(a):return f"{a['clinic_name']} · {a['clinician_name']} · {local(a).strftime('%Y-%m-%d %H:%M %Z')}"
def queue(d,key,uid,subject,body):
 d.q('INSERT INTO hv_mail(id,user_id,subject,body) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',key,uid,subject,body)
def email(u,subject,body):
 if not u['active']:return
 msg=EmailMessage();msg['From']=E['MAIL_FROM'];msg['To']=formataddr((u['full_name'].replace('\r',' ').replace('\n',' '),norm(u['email'])));msg['Subject']=subject;msg.set_content('Hello '+u['full_name']+',\n\n'+body)
 with smtplib.SMTP(E['SMTP_HOST'],int(E['SMTP_PORT']),timeout=2) as smtp:smtp.send_message(msg)
def wall(date,minutes,tz):return (dt.datetime.combine(date,dt.time())+dt.timedelta(minutes=minutes)).replace(tzinfo=ZoneInfo(tz),fold=0).astimezone(UTC)
def minutes(s):
 h,m,*seconds=str(s).split(':');return int(h)*60+int(m)+(float(seconds[0])/60 if seconds else 0)
def merge(ranges):
 out=[]
 for a,b in sorted(ranges):
  if b<=a:continue
  if out and a<=out[-1][1]:out[-1]=(out[-1][0],max(b,out[-1][1]))
  else:out.append((a,b))
 return out
def work(d,c,date):
 if d.one('SELECT id FROM clinic_closures WHERE clinic_id=$1 AND on_date=$2',c['clinic_id'],date):return []
 v=d.one('SELECT id FROM schedule_versions WHERE clinician_id=$1 AND effective_from<=$2 ORDER BY effective_from DESC,id DESC LIMIT 1',c['id'],date)
 ranges=[];off=[]
 def add(row,target):
  a,b=minutes(row['s']),minutes(row['e'])
  if b>a:target.append((wall(date,a,c['timezone']),wall(date,b,c['timezone'])))
 if v:
  for r in d.q('SELECT start_time::text AS s,end_time::text AS e FROM schedule_windows WHERE version_id=$1 AND weekday=$2',v['id'],date.isoweekday()):add(r,ranges)
 for r in d.q('SELECT kind,start_time::text AS s,end_time::text AS e FROM schedule_exceptions WHERE clinician_id=$1 AND on_date=$2',c['id'],date):
  if r['kind']=='off' and r['s'] is None:return []
  if r['s'] is not None and r['e'] is not None:add(r,ranges if r['kind']=='extra' else off)
 ranges=merge(ranges)
 for x,y in off:
  out=[]
  for a,b in ranges:
   if x>=b or y<=a:out.append((a,b))
   else:
    if a<x:out.append((a,x))
    if y<b:out.append((y,b))
  ranges=out
 return ranges
def availability(d,c,t,date,ignore=None,at=None):
 at=at or now();tz=ZoneInfo(c['timezone']);today=at.astimezone(tz).date()
 if not c['active'] or not t['active'] or date>today+dt.timedelta(days=int(E['BOOKING_HORIZON_DAYS'])) or date<today or not fee(d,t,date):return []
 stretches=work(d,c,date)
 if not stretches:return []
 rooms=d.q('SELECT id FROM rooms WHERE clinic_id=$1 AND room_type=$2 AND active ORDER BY id',c['clinic_id'],t['room_type'])
 if not rooms:return []
 occupied=[];count=0
 longest=d.one('SELECT COALESCE(max(duration_minutes::bigint+buffer_minutes::bigint),0) AS minutes FROM appointment_types')['minutes']
 lookback=min(date.toordinal()-1,longest//1440+3)
 for a in d.q(APPS+" WHERE c.clinic_id=$1 AND a.local_start >= $2 AND a.local_start < $3 AND (a.status IN ('booked','completed','no_show','confirmed') OR (a.status IN ('held','offered') AND a.hold_until>$4))",c['clinic_id'],date-dt.timedelta(days=lookback),date+dt.timedelta(days=2),at):
  if a['id']==ignore:continue
  enrich(a);end=a['start']+dt.timedelta(minutes=a['duration_minutes']+a['buffer_minutes']);occupied.append((a,end))
  if a['clinician_id']==c['id'] and local(a).date()==date:count+=1
 if count>=c['max_per_day']:return []
 out=[];dur=dt.timedelta(minutes=t['duration_minutes']);busy=dur+dt.timedelta(minutes=t['buffer_minutes'])
 # Iterate instants, keeping both occurrences of repeated quarter hours.
 low=wall(date,0,c['timezone']);high=wall(date,1440,c['timezone']);s=low
 while s<high:
  l=s.astimezone(tz)
  if l.date()==date and l.minute%15==0 and l.second==0 and s>=at+dt.timedelta(minutes=int(E['MIN_NOTICE_MINUTES'])) and any(a<=s and s+dur<=b for a,b in stretches):
   overlaps=[a for a,end in occupied if a['start']<s+busy and s<end]
   if not any(a['clinician_id']==c['id'] for a in overlaps):
    room=next((r['id'] for r in rooms if not any(a['room_id']==r['id'] for a in overlaps)),None)
    if room:out.append({'start':s,'end':s+dur,'room_id':room})
  s+=dt.timedelta(minutes=15)
 return out
def newapp(d,patient,c,t,start,room,status='held',paid=None):
 l=start.astimezone(ZoneInfo(c['timezone']));dep=paid['deposit_cents'] if paid else deposit(fee(d,t,l.date()))
 row=d.one('INSERT INTO appointments(patient_id,clinician_id,type_id,room_id,local_start,fold,status,deposit_cents,app_created,hold_until,payment_intent) VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10) RETURNING id',patient,c['id'],t['id'],room,l.replace(tzinfo=None),l.fold,status,dep,now()+ttl('HOLD_TTL_SECONDS') if status=='held' else None,paid['payment_intent'] if paid else None)
 return appointment(d,row['id'])
def checkout(d,a):
 obj=provider('/v1/checkout/sessions',{'mode':'payment','customer_email':norm(a['patient_email']),'metadata[appointment_id]':a['id'],'success_url':BASE+f"/appointments/{a['id']}?checkout=success",'cancel_url':BASE+f"/appointments/{a['id']}?checkout=cancelled",'line_items[0][price_data][currency]':'usd','line_items[0][price_data][unit_amount]':a['deposit_cents'],'line_items[0][price_data][product_data][name]':a['type_name']+' deposit','line_items[0][quantity]':1},f"checkout-{a['id']}")
 d.q('UPDATE appointments SET checkout_id=$1,checkout_url=$2 WHERE id=$3',obj['id'],obj['url'],a['id']);return obj['url']
def offer_token(d,id):
 key=d.one("SELECT value FROM hv_settings WHERE key='offer_secret'")['value'];return hmac.new(key.encode(),str(id).encode(),hashlib.sha256).hexdigest()
def trigger(d,cid,date):
 c=clinician(d,cid)
 for entry in d.q("SELECT * FROM hv_waitlist WHERE clinician_id=$1 AND on_date=$2 AND status='waiting' ORDER BY id",cid,date):
  t=d.one('SELECT * FROM appointment_types WHERE id=$1',entry['type_id']);slots=availability(d,c,t,date)
  if not slots:continue
  s=slots[0];a=newapp(d,entry['patient_id'],c,t,s['start'],s['room_id'],'offered');expires=now()+ttl('OFFER_TTL_SECONDS');token=offer_token(d,entry['id'])
  d.q('UPDATE appointments SET hold_until=$1 WHERE id=$2',expires,a['id']);d.q("UPDATE hv_waitlist SET status='offered',appointment_id=$1,token_hash=$2,expires=$3 WHERE id=$4",a['id'],digest(token),expires,entry['id'])
  # Store a placeholder, never a raw offer token.
  queue(d,'offer-'+str(entry['id']),entry['patient_id'],'A slot opened up',description(a)+f"\nOffer expires {expires.isoformat()}.\n{{OFFER:{entry['id']}}}")
  break
def stop(d,a,status):
 d.q('UPDATE appointments SET status=$1 WHERE id=$2',status,a['id'])
 if a['checkout_id']:d.q('INSERT INTO hv_expirations VALUES($1,false) ON CONFLICT DO NOTHING',a['checkout_id'])
 trigger(d,a['clinician_id'],local(a).date())
def refund(d,a,amount,pi=None):
 if amount<=0:return
 d.q("UPDATE appointments SET refund_cents=$1,refund_status='pending' WHERE id=$2",amount,a['id'])
 d.q('INSERT INTO hv_refunds(appointment_id,payment_intent,amount,idem) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',a['id'],pi or a['payment_intent'],amount,'refund-'+str(a['id']))
def refund_amount(a,staff=False):
 seconds=(a['start']-now()).total_seconds()
 if staff or seconds>=86400:return a['deposit_cents'],'at least 24 hours notice' if not staff else 'clinic cancellation: full deposit'
 if seconds>=7200:return (a['deposit_cents']+1)//2,'2 to 24 hours notice: half the deposit'
 return 0,'less than 2 hours notice: no refund'
def expire(d):
 at=now()
 for r in d.q("SELECT id FROM appointments WHERE app_created AND status IN ('held','offered') AND hold_until<=$1 ORDER BY id",at):
  a=appointment(d,r['id'])
  if a['status']=='offered':d.q("UPDATE hv_waitlist SET status='expired' WHERE appointment_id=$1",a['id'])
  stop(d,a,'expired')
def process_event(d,event):
 if event.get('type') not in ('checkout.session.completed','refund.created'):return
 o=event.get('data',{}).get('object',{});metadata=o.get('metadata',{});aid=metadata.get('appointment_id') if isinstance(metadata,dict) else None
 if not str(aid).isdigit():return
 a=appointment(d,int(aid))
 if not a or not a['app_created']:return
 if event.get('type')=='checkout.session.completed' and o.get('payment_status')=='paid':
  if a['status']=='held' and a['hold_until']>now():
   d.q("UPDATE appointments SET status='confirmed',payment_intent=$1 WHERE id=$2",o.get('payment_intent'),a['id']);queue(d,'confirm-'+str(a['id']),a['patient_id'],'Appointment confirmed',description(a)+'\nDeposit paid: '+money(a['deposit_cents']))
  elif a['status'] in ('held','expired','released'):
   if a['status']=='held':stop(d,a,'expired')
   refund(d,a,int(o.get('amount_total',a['deposit_cents'])),o.get('payment_intent'))
 elif event.get('type')=='refund.created' and a['refund_status']=='pending':
  d.q("UPDATE appointments SET refund_status='refunded' WHERE id=$1",a['id']);queue(d,'refund-'+str(a['id']),a['patient_id'],'Refund issued',money(a['refund_cents'])+' refunded.\n'+description(a))
def work_once():
 with DB() as d:
  lock(d);expire(d)
  for ev in d.q('SELECT * FROM hv_events WHERE NOT processed ORDER BY id'):
   process_event(d,ev['payload']);d.q('UPDATE hv_events SET processed=true WHERE id=$1',ev['id'])
 with DB() as d:
  lock(d)
  for r in d.q('SELECT * FROM hv_refunds WHERE NOT accepted AND next_try<=now()'):
   try:
    provider('/v1/refunds',{'payment_intent':r['payment_intent'],'amount':r['amount'],'metadata[appointment_id]':r['appointment_id']},r['idem']);d.q('UPDATE hv_refunds SET accepted=true WHERE appointment_id=$1',r['appointment_id'])
   except Exception:d.q("UPDATE hv_refunds SET next_try=now()+interval '5 seconds' WHERE appointment_id=$1",r['appointment_id'])
  for r in d.q('SELECT * FROM hv_expirations WHERE NOT done LIMIT 20'):
   try:provider('/v1/checkout/sessions/'+r['checkout_id']+'/expire',{});d.q('UPDATE hv_expirations SET done=true WHERE checkout_id=$1',r['checkout_id'])
   except Exception:pass
 with DB() as d:
  lock(d)
  for r in d.q('SELECT * FROM hv_mail WHERE NOT sent ORDER BY id LIMIT 30'):
   u=d.one('SELECT * FROM users WHERE id=$1',r['user_id']);body=r['body']
   import re
   body=re.sub(r'\{OFFER:(\d+)\}',lambda m:BASE+'/offers/'+offer_token(d,int(m[1])),body)
   try:email(u,r['subject'],body);d.q('UPDATE hv_mail SET sent=true WHERE id=$1',r['id'])
   except Exception:pass
def worker():
 registered=False
 while True:
  try:
   if not registered:provider('/v1/webhook_endpoints',{'url':BASE+'/webhooks/payments'});registered=True
   work_once()
  except Exception:pass
  time.sleep(1)
