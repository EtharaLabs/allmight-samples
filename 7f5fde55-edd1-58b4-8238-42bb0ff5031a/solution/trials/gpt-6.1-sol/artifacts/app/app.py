from core import *
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from http.cookies import SimpleCookie
from html import escape
import re,io,csv,traceback

def e(x):return escape(str(x if x is not None else ''),quote=True)
class Error(Exception):
 def __init__(self,status,msg):self.status=status;self.msg=msg

def date(s):
 if not re.fullmatch(r'\d{4}-\d{2}-\d{2}',s or ''):raise Error(400,'Enter a date as YYYY-MM-DD.')
 try:return dt.date.fromisoformat(s)
 except ValueError:raise Error(400,'Enter a valid date.')
def integer(s,minimum=1,maximum=2147483647):
 try:v=int(s)
 except (ValueError,TypeError):raise Error(400,'Enter a valid number.')
 if not minimum<=v<=maximum:raise Error(400,'Number is outside the allowed range.')
 return v
def name(s):
 if not 1<=len(s)<=200 or '\r' in s or '\n' in s:raise Error(400,'Names must be 1–200 characters, without line breaks.')
 return s
def email_value(s):
 s=norm(s)
 if not re.fullmatch(r'[^\s@<>\r\n]+@[^\s@<>\r\n]+',s):raise Error(400,'Enter a valid email address.')
 return s
def password(s):
 if len(s)<10:raise Error(400,'Use a password of at least 10 characters.')
 salt=secrets.token_hex(16);return salt+':'+hashlib.scrypt(s.encode(),salt=salt.encode(),n=16384,r=8,p=1).hex()
def matches(s,hashed):
 if not hashed:return False
 salt,h=hashed.split(':');return hmac.compare_digest(h,hashlib.scrypt(s.encode(),salt=salt.encode(),n=16384,r=8,p=1).hex())
def instant(s):
 try:
  a=dt.datetime.fromisoformat(s.replace('Z','+00:00'))
  if a.tzinfo is None:raise ValueError()
  return a.astimezone(UTC)
 except (ValueError,TypeError):raise Error(400,'Enter an ISO 8601 start time with an offset.')
def valid_next(s):return s.startswith('/') and not s.startswith('//') and not s.startswith('/\\') and not any(ord(c)<32 or ord(c)==127 for c in s)
def time_range(a,b,optional=False):
 if optional and not a and not b:return None,None
 if not re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d',a or '') or not re.fullmatch(r'(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)',b or '') or minutes(b)<=minutes(a):raise Error(400,'Provide a valid time range with its end after its start.')
 return a,b
class App:
 def __init__(self,h,d):
  self.h=h;self.d=d;self.path=urllib.parse.urlsplit(h.path).path;self.q={k:v[-1] for k,v in urllib.parse.parse_qs(urllib.parse.urlsplit(h.path).query,keep_blank_values=True).items()};self.post=h.command=='POST';self.f={};self.cookies=[];self.u=None;self.session=None
  if self.post:
   n=integer(h.headers.get('Content-Length','0'),0,100000)
   self.raw=h.rfile.read(n)
   if self.path!='/webhooks/payments':self.f={k:v[-1] for k,v in urllib.parse.parse_qs(self.raw.decode(),keep_blank_values=True).items()}
  cookie=SimpleCookie()
  try:cookie.load(h.headers.get('Cookie',''))
  except Exception:pass
  token=cookie['hv_session'].value if 'hv_session' in cookie else ''
  self.session=d.one('SELECT * FROM hv_sessions WHERE token_hash=$1',digest(token)) if token else None
  if self.session and self.session['user_id']:
   u=d.one('SELECT * FROM users WHERE id=$1 AND active',self.session['user_id'])
   if u and account(d,u['email'])['id']==u['id']:self.u=u
  if not self.session and self.path!='/webhooks/payments':self.newsession(None)
 def newsession(self,uid):
  if self.session:self.d.q('DELETE FROM hv_sessions WHERE token_hash=$1',self.session['token_hash'])
  token=secrets.token_urlsafe(32);self.session={'token_hash':digest(token),'user_id':uid,'csrf':secrets.token_urlsafe(32)}
  self.d.q('INSERT INTO hv_sessions(token_hash,user_id,csrf) VALUES($1,$2,$3)',digest(token),uid,self.session['csrf']);self.cookies.append('hv_session='+token+'; Path=/; HttpOnly; SameSite=Lax'+('; Secure' if BASE.startswith('https:') else ''))
 def field(self,n,label=None,value='',type='text',required=True):return f'<label>{e(label or n.replace("_"," ").title())}<input name="{e(n)}" type="{e(type)}" value="{e(value)}" {"required" if required else ""}></label>'
 def hidden(self,n,v):return f'<input type="hidden" name="{e(n)}" value="{e(v)}">'
 def select(self,n,label,options,value=None):return f'<label>{e(label)}<select name="{e(n)}">'+''.join(f'<option value="{e(k)}" {"selected" if str(k)==str(value) else ""}>{e(v)}</option>' for k,v in options)+'</select></label>'
 def form(self,path,action,body,label=None):return f'<form method="post" action="{e(path)}"><input type="hidden" data-csrf name="csrf_token" value="{e(self.session["csrf"])}">{body}<button data-action="{e(action)}">{e(label or action.replace("-"," ").title())}</button></form>'
 def page(self,title,body,status=200):
  nav='<a href="/book">Book a visit</a>'
  if self.u:
   nav+='<a href="/appointments">Appointments</a><a href="/waitlist">Waitlist</a><a href="/profile">Profile</a>'
   if self.u['role']=='clinician':nav+='<a href="/clinician/day">My day</a>'
   if self.u['role'] in ('front_desk','manager','admin'):nav+='<a href="/desk/day">Clinic day</a><a href="/desk/book">Book for a patient</a><a href="/desk/reminders">Reminders</a>'
   nav+=self.form('/signout','signout','', 'Sign out')
  else:nav+='<a href="/signin">Sign in</a><a href="/register">Register</a>'
  html='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+e(title)+' · Harborview Physio</title><link rel="stylesheet" href="/style.css"></head><body><header><a class="brand" href="/">H<span>⌁</span> Harborview <small>PHYSIO</small></a><nav>'+nav+'</nav></header><main><div class="eyebrow">SEATTLE & HONOLULU · CARE THAT MOVES YOU</div><h1>'+e(title)+'</h1>'+body+'</main><footer>Harborview Physio <span>Thoughtful care. A little closer.</span></footer></body></html>'
  return status,'text/html; charset=utf-8',html
 def redirect(self,url):return 303,'redirect',url
 def require(self,*roles):
  if not self.u or (roles and self.u['role'] not in roles):raise Error(403,'You do not have access to this page.')
 def scope(self,cid,manager=False):
  self.require('admin','manager' if manager else 'front_desk',*(() if manager else ('manager',)))
  if self.u['role']!='admin' and self.u['clinic_id']!=cid:raise Error(403,'This clinic is outside your access.')
 def canstaff(self,a):return self.u['role']=='admin' or self.u['role'] in ('front_desk','manager') and self.u['clinic_id']==a['clinic_id']
 def visible(self,a):
  if not a:raise Error(404,'Appointment not found.')
  if not (a['patient_id']==self.u['id'] or a['clinician_user_id']==self.u['id'] or self.canstaff(a)):raise Error(403,'You do not have access to this appointment.')
 def getc(self,id):
  c=clinician(self.d,integer(id))
  if not c:raise Error(404,'Clinician not found.')
  return c
 def gett(self,code):
  t=typ(self.d,code)
  if not t:raise Error(404,'Appointment type not found.')
  return t
 def choices(self):return self.d.q('SELECT c.id,u.full_name,cl.name FROM clinicians c JOIN users u ON c.user_id=u.id JOIN clinics cl ON cl.id=c.clinic_id WHERE c.active ORDER BY c.id')
 def cselect(self,value=None):return self.select('clinician_id','Clinician',[(c['id'],c['full_name']+' · '+c['name']) for c in self.choices()],value)
 def tselect(self,value=None):return self.select('type','Appointment type',[(t['code'],t['name']+' ('+t['code']+')') for t in self.d.q('SELECT * FROM appointment_types WHERE active ORDER BY id')],value)
 def clinicselect(self,value=None):return self.select('clinic_id','Clinic',[(c['id'],c['name']) for c in self.d.q('SELECT * FROM clinics ORDER BY id')],value or (self.u['clinic_id'] if self.u else None))
 def card(self,a,day=False):
  return f'<article class="visit" data-appointment-id="{a["id"]}" data-start="{e(local(a).isoformat())}" data-status="{e(a["status"])}" data-clinician-id="{a["clinician_id"]}"><div class="status">{e(a["status"])}</div><h3><a href="/appointments/{a["id"]}">{e(local(a).strftime("%Y-%m-%d · %H:%M %Z"))}</a></h3><p>{e(a["patient_name"] if day else a["clinician_name"])} · {e(a["type_name"])}</p><small>{e(a["clinic_name"])}</small></article>'
 def route(self):
  p=self.path;d=self.d;f=self.f;q=self.q
  public=p in ('/','/signin','/register','/password-reset','/api/availability','/book','/webhooks/payments','/style.css') or p.startswith('/password-reset/')
  if (not public or p=='/book' and self.post) and not self.u:return self.redirect('/signin?next='+urllib.parse.quote(p,safe=''))
  if self.post and p!='/webhooks/payments':
   if not hmac.compare_digest(f.get('csrf_token',''),self.session['csrf']):raise Error(403,'The form has expired. Reload the page and try again.')
   lock(d)
  if p=='/style.css':return 200,'text/css',open('style.css').read()
  if p=='/':
   body='<section class="hero"><div><h2>Make room<br>for feeling better.</h2><p>Personal physiotherapy, on your schedule. Find your clinician, choose a time, and take the next step.</p><a class="button" href="/book">Find an appointment →</a></div><div class="art"><div class="sun"></div><div class="wave one"></div><div class="wave two"></div><div class="art-caption">YOUR NEXT CHAPTER<br>STARTS WITH MOVEMENT.</div></div></section>'
   if self.u and self.u['role']=='admin':body+='<section class="panel"><h2>Practice administration</h2><p><a href="/admin/clinicians/new">Create clinician</a> · <a href="/admin/rooms/new">Create room</a> · <a href="/admin/types/new">Create appointment type</a></p>'+''.join(f'<p><a href="/admin/clinics/{c["id"]}">{e(c["name"])} closures</a></p>' for c in d.q('SELECT * FROM clinics'))+'</section>'
   if self.u and self.u['role']=='manager':body+='<section class="panel"><h2>Clinic closures</h2><a href="/admin/clinics/'+str(self.u['clinic_id'])+'">Manage closure dates</a></section>'
   if self.u and self.u['role']=='admin':body+='<section class="panel"><h2>Appointment fees</h2>'+''.join('<p><a href="/admin/types/'+urllib.parse.quote(t['code'],safe='')+'">'+e(t['name'])+' · '+e(t['code'])+'</a></p>' for t in d.q('SELECT code,name FROM appointment_types ORDER BY code'))+'</section>'
   if self.u and self.u['role'] in ('clinician','manager','admin'):
    body+='<section class="panel"><h2>Working schedules</h2>'+''.join(f'<p><a href="/clinicians/{c["id"]}/schedule">{e(c["full_name"])}</a></p>' for c in self.choices() if self.u['role']=='admin' or self.u['role']=='manager' and self.u['clinic_id']==self.getc(c['id'])['clinic_id'] or self.getc(c['id'])['user_id']==self.u['id'])+'</section>'
   return self.page('Welcome to Harborview',body)
  if p in ('/register','/signin','/password-reset'):
   message=''
   if self.post:
    addr=norm(f.get('email',''));u=account(d,addr)
    if p=='/register':
     addr=email_value(addr);full=name(f.get('full_name',''));hashed=password(f.get('password',''))
     if d.one('SELECT id FROM users WHERE lower(btrim(email,chr(32)||chr(9)||chr(10)||chr(13)||chr(11)||chr(12)))=$1',addr):raise Error(409,'An account with this email already exists.')
     u=d.one("INSERT INTO users(email,full_name,role,active) VALUES($1,$2,'patient',true) RETURNING *",addr,full);d.q('INSERT INTO hv_passwords VALUES($1,$2)',u['id'],hashed);self.newsession(u['id']);return self.redirect('/')
    if p=='/signin':
     pw=d.one('SELECT password_hash FROM hv_passwords WHERE user_id=$1',u['id']) if u else None
     if not u or not matches(f.get('password',''),pw['password_hash'] if pw else None):raise Error(400,'Email or password is incorrect.')
     self.newsession(u['id']);n=f.get('next','');return self.redirect(n if valid_next(n) else '/')
    if u:
     token=secrets.token_urlsafe(32);d.q('UPDATE hv_resets SET valid=false WHERE user_id=$1',u['id']);d.q('INSERT INTO hv_resets VALUES($1,$2,$3,true)',digest(token),u['id'],now()+ttl('RESET_LINK_TTL_SECONDS'));email(u,'Set your Harborview password',BASE+'/password-reset/'+token)
    message='<div class="notice">If an account exists for that address, a password link has been sent.</div>'
   body=self.field('email',type='email')
   if p=='/register':body+=self.field('full_name')
   if p!='/password-reset':body+=self.field('password',type='password')
   if p=='/signin':body+=self.hidden('next',q.get('next',f.get('next','')))
   action={'/register':'register','/signin':'signin','/password-reset':'request-reset'}[p]
   return self.page({'/register':'Create your account','/signin':'Welcome back','/password-reset':'Reset your password'}[p],message+'<section class="panel narrow">'+self.form(p,action,body)+('<p><a href="/password-reset">Set or reset your password</a></p>' if p=='/signin' else '')+'</section>')
  if p.startswith('/password-reset/'):
   r=d.one('SELECT * FROM hv_resets WHERE token_hash=$1',digest(p.split('/')[-1]))
   if not r:raise Error(404,'Password link not found.')
   if not r['valid'] or r['expires']<=now():return self.page('Link no longer valid','<p>This link is no longer valid. Request a new password link.</p>',400)
   if self.post:
    hashed=password(f.get('password',''));d.q('INSERT INTO hv_passwords VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET password_hash=EXCLUDED.password_hash',r['user_id'],hashed);d.q('UPDATE hv_resets SET valid=false WHERE user_id=$1',r['user_id']);d.q('DELETE FROM hv_sessions WHERE user_id=$1',r['user_id']);return self.page('Password updated','<p>Your password is set. <a href="/signin">Sign in</a> to continue.</p>')
   return self.page('Choose a new password',self.form(p,'set-password',self.field('password',type='password')))
  if p=='/signout':
   if not self.post:raise Error(400,'Use the sign out button.')
   d.q('DELETE FROM hv_sessions WHERE token_hash=$1',self.session['token_hash']);self.cookies.append('hv_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');return self.redirect('/signin')
  if p=='/profile':
   if self.post:d.q('UPDATE users SET full_name=$1 WHERE id=$2',name(f.get('full_name','')),self.u['id']);return self.redirect('/profile')
   return self.page('Your profile',self.form(p,'save-profile',self.field('full_name',value=self.u['full_name'])))
  if p=='/api/availability' or p=='/book' and not self.post:
   if p=='/book' and not all(q.get(k) for k in ('clinician_id','type','date')):
    return self.page('Find your next visit','<p class="intro">Choose a clinician and a day. All times are shown at your clinic.</p><section class="panel"><form method="get">'+self.cselect()+self.tselect()+self.field('date',type='date',value=now().date())+'<button>Find available times</button></form></section>')
   c=self.getc(q.get('clinician_id'));t=self.gett(q.get('type'));day=date(q.get('date'));slots=availability(d,c,t,day)
   if p=='/api/availability':return 200,'application/json',json.dumps({'clinician_id':c['id'],'type':t['code'],'date':str(day),'slots':[{'start':s['start'].astimezone(ZoneInfo(c['timezone'])).isoformat(),'end':s['end'].astimezone(ZoneInfo(c['timezone'])).isoformat()} for s in slots]})
   fr=fee(d,t,day);body=f'<p class="intro">{e(c["full_name"])} · {e(c["clinic_name"])}<br>{e(t["name"])} · {e(day)} · Deposit due: {money(deposit(fr)) if fr else "No fee available"}</p><div class="slots">'
   for s in slots:
    when=s['start'].astimezone(ZoneInfo(c['timezone']));body+='<article><strong>'+e(when.strftime('%H:%M %Z'))+'</strong>'
    if self.u and self.u['role']=='patient':body+=self.form('/book','book-slot',self.hidden('clinician_id',c['id'])+self.hidden('type',t['code'])+self.hidden('start',when.isoformat()),'Book this time')
    body+='</article>'
   body+='</div>'
   if not slots:body+='<section class="panel"><h2>No times available</h2><p>Try another day or <a href="/waitlist">join the waitlist</a>.</p></section>'
   return self.page('Available appointments',body)
  if p in ('/book','/desk/book'):
   desk=p=='/desk/book'
   self.require(*(('front_desk','manager','admin') if desk else ('patient',)))
   if not self.post:return self.page('Book for a patient',self.form(p,'desk-book',self.field('patient_email',type='email')+self.cselect()+self.tselect()+self.field('start','Start (ISO 8601 with offset)')))
   c=self.getc(f.get('clinician_id'));t=self.gett(f.get('type'))
   if desk:
    self.scope(c['clinic_id']);patient=account(d,f.get('patient_email',''))
    if not patient or patient['role']!='patient':raise Error(400,'This address does not have a patient account.')
   else:patient=self.u
   start=instant(f.get('start',''));slots=availability(d,c,t,start.astimezone(ZoneInfo(c['timezone'])).date());slot=next((s for s in slots if s['start']==start),None)
   if not slot:raise Error(409,'This time is no longer available. Please choose another slot.')
   a=newapp(d,patient['id'],c,t,start,slot['room_id'])
   try:url=checkout(d,a)
   except Exception:raise Error(503,'The payment service could not create a checkout. Your slot is free; please try again.')
   if desk:
    queue(d,'pay-'+str(a['id']),patient['id'],'Pay your deposit',description(a)+'\n'+url+'\nHold expires '+a['hold_until'].isoformat());return self.page('Deposit link ready',f'<section class="panel" data-appointment-id="{a["id"]}"><p>The payment link has been emailed to the patient.</p><a data-checkout-url="{e(url)}" href="{e(url)}">Pay deposit</a><p>Hold expires {e(a["hold_until"].isoformat())}</p></section>')
   return self.redirect(url)
  if p=='/appointments':
   self.require('patient');rows=[enrich(a) for a in d.q(APPS+' WHERE a.patient_id=$1 ORDER BY a.local_start DESC,a.id DESC',self.u['id'])];return self.page('Your appointments','<div class="cards">'+''.join(self.card(a) for a in rows)+'</div>' if rows else '<p>Your appointments will appear here. <a href="/book">Book a visit</a>.</p>')
  m=re.fullmatch(r'/appointments/(\d+)(?:/(release|cancel|reschedule|notes))?',p)
  if m:
   a=appointment(d,int(m[1]));self.visible(a);action=m[2];owner=a['patient_id']==self.u['id'];staff=self.canstaff(a);clin=a['clinician_user_id']==self.u['id'] and self.u['role']=='clinician'
   if action=='notes':
    if not (clin or self.u['role']=='admin'):raise Error(403,'Clinical notes are restricted to the treating clinician and administrators.')
    if self.post:
     if not clin:raise Error(403,'Only the treating clinician may add notes.')
     body=f.get('body','')
     if not 1<=len(body)<=5000:raise Error(400,'A note must have 1–5000 characters.')
     d.q('INSERT INTO clinical_notes(appointment_id,author_id,body) VALUES($1,$2,$3)',a['id'],self.u['id'],body);return self.redirect(p)
    body=''.join(f'<article class="panel" data-note-id="{n["id"]}"><small>{e(n["created_at"])}</small><p class="pre">{e(n["body"])}</p></article>' for n in d.q('SELECT * FROM clinical_notes WHERE appointment_id=$1 ORDER BY id',a['id']))
    if clin:body+=self.form(p,'add-note','<label>Clinical note<textarea name="body" maxlength="5000" required></textarea></label>')
    return self.page('Clinical notes',body)
   if self.post:
    if action in ('release','reschedule') and not owner:raise Error(403,'Only this patient may take this action.')
    if action=='cancel' and not (owner or staff):raise Error(403,'You may not cancel this appointment.')
    if not a['app_created']:raise Error(409,'Appointments from the previous system cannot be changed online.')
    if action=='release':
     if a['status']!='held':raise Error(409,'This appointment is not held.')
     if a['hold_until']<=now():raise Error(409,'This hold has expired.')
     stop(d,a,'released');return self.redirect('/appointments/'+str(a['id']))
    if action=='cancel':
     if a['status']!='confirmed' or (not staff and a['start']<=now()):raise Error(409,'This appointment cannot be cancelled now.')
     amount,why=refund_amount(a,staff);stop(d,a,'cancelled');refund(d,a,amount);queue(d,'cancel-'+str(a['id']),a['patient_id'],'Appointment cancelled',description(a)+'\nRefund: '+money(amount)+(' (pending)' if amount else ' (no refund)'));return self.redirect('/appointments/'+str(a['id']))
    if action=='reschedule':
     if a['status']!='confirmed' or a['start']-now()<dt.timedelta(hours=24):raise Error(409,'Rescheduling needs at least 24 hours notice.')
     c=self.getc(f.get('clinician_id'));start=instant(f.get('start',''))
     if c['clinic_id']!=a['clinic_id']:raise Error(409,'Choose a clinician at the same clinic.')
     t=d.one('SELECT * FROM appointment_types WHERE id=$1',a['type_id']);slots=availability(d,c,t,start.astimezone(ZoneInfo(c['timezone'])).date(),a['id']);slot=next((s for s in slots if s['start']==start),None)
     if not slot:raise Error(409,'This time is not available.')
     d.q("UPDATE appointments SET status='rescheduled' WHERE id=$1",a['id']);b=newapp(d,a['patient_id'],c,t,start,slot['room_id'],'confirmed',a);trigger(d,a['clinician_id'],local(a).date());queue(d,'move-'+str(b['id']),a['patient_id'],'Appointment rescheduled',description(b));return self.redirect('/appointments/'+str(b['id']))
    raise Error(400,'Unknown action.')
   attrs={'appointment-id':a['id'],'status':a['status'],'start':local(a).isoformat(),'clinician-id':a['clinician_id'],'type':a['code'],'room-id':a['room_id'] or '', 'deposit-cents':a['deposit_cents'],'refund-cents':a['refund_cents'],'refund-status':a['refund_status']}
   body='<section class="panel" '+ ' '.join('data-'+k+'="'+e(v)+'"' for k,v in attrs.items())+'><div class="status">'+e(a['status'])+'</div><h2>'+e(a['type_name'])+'</h2><p>'+e(description(a))+'</p><p>Patient: '+e(a['patient_name'])+'</p>'
   if a['status']=='held':
    body+='<div class="notice">Your payment is being confirmed. This slot stays held until '+e(a['hold_until'].astimezone(ZoneInfo(a['timezone'])).strftime('%Y-%m-%d %H:%M:%S %Z'))+'. Deposit due: '+money(a['deposit_cents'])+'</div>'
    if owner:body+=self.form(p+'/release','release-hold','','Give up this hold')
   if a['status']=='confirmed':
    body+='<p>Deposit paid: <strong>'+money(a['deposit_cents'])+'</strong></p>'
    if a['app_created'] and (staff or owner and a['start']>now()):
     amount,why=refund_amount(a,staff);body+='<p>Cancelling now refunds '+money(amount)+' — '+e(why)+'.</p>'+self.form(p+'/cancel','cancel-appointment','','Cancel appointment')
    if a['app_created'] and owner and a['start']-now()>=dt.timedelta(hours=24):body+='<h3>Move your visit</h3><p>Choose a start from the <a href="/book">available times</a> at this clinic.</p>'+self.form(p+'/reschedule','reschedule',self.cselect(a['clinician_id'])+self.field('start','New start (ISO 8601 with offset)'))
   if a['status']=='cancelled':body+='<p>Refund: '+money(a['refund_cents'])+' · '+e(a['refund_status'])+'</p>'
   if a['status'] in ('expired','released'):body+='<p>This slot was given up. <a href="/book">Find a new appointment</a> when you are ready.</p>'
   if clin or self.u['role']=='admin':body+=f'<p><a href="{p}/notes">Clinical notes</a></p>'
   return self.page('Appointment #'+str(a['id']),body+'</section>')
  if p=='/waitlist':
   self.require('patient')
   if self.post:
    c=self.getc(f.get('clinician_id'));t=self.gett(f.get('type'));day=date(f.get('date'));today=now().astimezone(ZoneInfo(c['timezone'])).date()
    if day<today or day>today+dt.timedelta(days=int(E['BOOKING_HORIZON_DAYS'])):raise Error(400,'Choose a date within the booking horizon.')
    if d.one("SELECT id FROM hv_waitlist WHERE patient_id=$1 AND clinician_id=$2 AND type_id=$3 AND on_date=$4 AND status='waiting'",self.u['id'],c['id'],t['id'],day):raise Error(409,'You are already waiting for this date and type.')
    d.q('INSERT INTO hv_waitlist(patient_id,clinician_id,type_id,on_date) VALUES($1,$2,$3,$4)',self.u['id'],c['id'],t['id'],day);return self.redirect(p)
   body='<p class="intro">We’ll email you when a matching time opens up. Offers reserve your place for a limited time.</p>'
   for r in d.q('SELECT w.*,t.code,t.name,u.full_name FROM hv_waitlist w JOIN appointment_types t ON t.id=w.type_id JOIN clinicians c ON c.id=w.clinician_id JOIN users u ON u.id=c.user_id WHERE w.patient_id=$1 ORDER BY w.id',self.u['id']):
    body+=f'<article class="panel" data-clinician-id="{r["clinician_id"]}" data-type="{e(r["code"])}" data-date="{r["on_date"]}" data-entry-status="{e(r["status"])}"><h3>{e(r["full_name"])} · {e(r["name"])}</h3><p>{r["on_date"]} · {e(r["status"])}</p>'
    if r['status']=='offered':body+=f'<a href="/offers/{offer_token(d,r["id"])}">View offer</a>'
    body+='</article>'
   return self.page('Your waitlist',body+'<section class="panel"><h2>Join a waitlist</h2>'+self.form(p,'join-waitlist',self.cselect()+self.tselect()+self.field('date',type='date'))+'</section>')
  m=re.fullmatch(r'/offers/([^/]+)(?:/(accept|decline))?',p)
  if m:
   w=d.one('SELECT * FROM hv_waitlist WHERE token_hash=$1',digest(m[1]))
   if not w:raise Error(404,'Offer not found.')
   if w['patient_id']!=self.u['id']:raise Error(403,'This offer belongs to another patient.')
   a=appointment(d,w['appointment_id']);status='accepted' if w['status']=='booked' else w['status']
   if status=='offered' and w['expires']<=now():status='expired'
   if self.post:
    if status!='offered':raise Error(409,'This offer is no longer available.')
    if m[2]=='decline':d.q("UPDATE hv_waitlist SET status='declined' WHERE id=$1",w['id']);stop(d,a,'released');return self.redirect('/offers/'+m[1])
    if m[2]=='accept':
     d.q("UPDATE appointments SET status='held',hold_until=$1 WHERE id=$2",now()+ttl('HOLD_TTL_SECONDS'),a['id']);d.q("UPDATE hv_waitlist SET status='booked' WHERE id=$1",w['id'])
     try:url=checkout(d,a)
     except Exception:raise Error(503,'Payment is unavailable. Please try accepting again.')
     return self.redirect(url)
    raise Error(400,'Unknown offer action.')
   body=f'<section class="panel" data-offer-status="{e(status)}" data-start="{e(local(a).isoformat())}" data-clinician-id="{a["clinician_id"]}" data-type="{e(a["code"])}"><h2>{e(a["type_name"])}</h2><p>{e(description(a))}</p><p>Offer {e(status)} · Expires {e(w["expires"].astimezone(ZoneInfo(a["timezone"])).strftime("%Y-%m-%d %H:%M:%S %Z"))}</p><p>Accepting starts a temporary hold and takes you to pay the {money(a["deposit_cents"])} deposit.</p>'
   if status=='offered':body+=self.form(p+'/accept','accept-offer','','Accept and pay deposit')+self.form(p+'/decline','decline-offer','','Decline offer')
   return self.page('A time for you',body+'</section>')
  m=re.fullmatch(r'/clinicians/(\d+)/schedule(?:/(versions|exceptions))?',p)
  if m:
   c=self.getc(m[1]);allowed=self.u['role']=='admin' or self.u['role']=='clinician' and self.u['id']==c['user_id'] or self.u['role']=='manager' and self.u['clinic_id']==c['clinic_id']
   if not allowed:raise Error(403,'You may not edit this schedule.')
   base=f'/clinicians/{c["id"]}/schedule'
   if self.post:
    if m[2]=='versions':
     day=date(f.get('effective_from'));windows=[]
     for line in f.get('windows','').splitlines():
      r=re.fullmatch(r'(MON|TUE|WED|THU|FRI|SAT|SUN) (\d{2}:\d{2})-(\d{2}:\d{2})',line.strip())
      if not r:raise Error(400,'Use one window per line: TUE 09:10-12:00.')
      a,b=time_range(r[2],r[3]);windows.append(('MON TUE WED THU FRI SAT SUN'.split().index(r[1])+1,a,b))
     v=d.one('INSERT INTO schedule_versions(clinician_id,effective_from) VALUES($1,$2) RETURNING id',c['id'],day)
     for weekday,a,b in windows:d.q('INSERT INTO schedule_windows(version_id,weekday,start_time,end_time) VALUES($1,$2,$3,$4)',v['id'],weekday,a,b)
    elif m[2]=='exceptions':
     day=date(f.get('on_date'));kind=f.get('kind')
     if kind not in ('off','extra'):raise Error(400,'Choose off or extra.')
     a,b=time_range(f.get('start_time',''),f.get('end_time',''),kind=='off');d.q('INSERT INTO schedule_exceptions(clinician_id,on_date,kind,start_time,end_time) VALUES($1,$2,$3,$4,$5)',c['id'],day,kind,a,b)
    else:raise Error(400,'Choose a schedule action.')
    return self.redirect(base)
   body='<p class="intro">'+e(c['full_name'])+' · '+e(c['clinic_name'])+' · '+e(c['timezone'])+'</p><section class="panel"><h2>Schedule versions</h2>'
   for v in d.q('SELECT * FROM schedule_versions WHERE clinician_id=$1 ORDER BY effective_from,id',c['id']):
    body+='<h3>From '+str(v['effective_from'])+'</h3>'
    ws=d.q('SELECT weekday,start_time::text AS s,end_time::text AS e FROM schedule_windows WHERE version_id=$1 ORDER BY weekday,start_time',v['id']);body+='<p>'+('<br>'.join(e('MON TUE WED THU FRI SAT SUN'.split()[r['weekday']-1]+' '+r['s']+'–'+r['e']) for r in ws) if ws else 'Off every day')+'</p>'
   body+='<h3>Add version</h3>'+self.form(base+'/versions','add-version',self.field('effective_from',type='date')+'<label>Weekly windows<textarea name="windows" placeholder="MON 09:00-17:00"></textarea></label>')+'</section><section class="panel"><h2>Date exceptions</h2>'
   for r in d.q('SELECT on_date,kind,start_time::text AS s,end_time::text AS e FROM schedule_exceptions WHERE clinician_id=$1 ORDER BY on_date,id',c['id']):body+='<p>'+e(str(r['on_date'])+' · '+r['kind']+' · '+(r['s']+'–'+r['e'] if r['s'] else 'All day'))+'</p>'
   body+=self.form(base+'/exceptions','add-exception',self.field('on_date',type='date')+self.select('kind','Kind',[('off','Off'),('extra','Extra')])+self.field('start_time',required=False)+self.field('end_time',required=False))+'</section>'
   return self.page('Working schedule',body)
  if p in ('/desk/day','/clinician/day','/desk/reminders','/desk/export.csv'):
   own=p=='/clinician/day';rem=p=='/desk/reminders';export=p.endswith('.csv');data=f if self.post else q
   if own:
    self.require('clinician');c=d.one('SELECT * FROM clinicians WHERE user_id=$1',self.u['id'])
    if not c:raise Error(403,'No clinician record is linked to this account.')
    cid=c['clinic_id'];cl=d.one('SELECT * FROM clinics WHERE id=$1',cid)
   else:
    self.require('front_desk','manager','admin');cid=integer(data.get('clinic_id') or self.u['clinic_id'] or d.one('SELECT id FROM clinics ORDER BY id LIMIT 1')['id']);self.scope(cid);cl=d.one('SELECT * FROM clinics WHERE id=$1',cid)
    if not cl:raise Error(404,'Clinic not found.')
   day=date(data.get('date')) if data.get('date') else now().astimezone(ZoneInfo(cl['timezone'])).date()
   start=day;end=day
   if export:
    start=date(q.get('from'));end=date(q.get('to'))
    if end<start or (end-start).days>=31:raise Error(400,'Export ranges must be 1–31 days.')
   rows=[enrich(a) for a in d.q(APPS+' WHERE c.clinic_id=$1 AND a.local_start >= $2 AND a.local_start < $3',cid,start,end+dt.timedelta(days=1))];rows.sort(key=lambda a:(a['start'],a['id']))
   if own:rows=[a for a in rows if a['clinician_id']==c['id']]
   if export:
    rows=[a for a in rows if (not a['app_created'] and a['status'] in ('booked','completed','no_show','cancelled')) or a['app_created'] and a['status'] in ('confirmed','cancelled','rescheduled')]
    out=io.StringIO(newline='');writer=csv.writer(out,lineterminator='\r\n');writer.writerow('appointment_id,local_date,local_time,utc_start,clinician_id,clinician_name,patient_name,patient_email,type,status,deposit_cents,refund_cents'.split(','))
    def safe(s):return "'"+s if s and s[0] in '=+-@\t\r' else s
    for a in rows:writer.writerow([a['id'],local(a).strftime('%Y-%m-%d'),local(a).strftime('%H:%M'),a['start'].strftime('%Y-%m-%dT%H:%M:%SZ'),a['clinician_id'],safe(a['clinician_name']),safe(a['patient_name']),norm(a['patient_email']),a['code'],a['status'],a['deposit_cents'],a['refund_cents']])
    return 200,'text/csv; charset=utf-8',out.getvalue()
   rows=[a for a in rows if a['status'] in ('booked','completed','no_show','confirmed')];message=''
   if rem and self.post:
    n=0
    for a in rows:
     key='reminder-'+str(a['id'])
     if a['status'] in ('booked','confirmed') and a['patient_active'] and not d.one('SELECT id FROM hv_mail WHERE id=$1',key):queue(d,key,a['patient_id'],'Appointment reminder',description(a));n+=1
    message=f'<div class="notice" data-reminders-sent="{n}">{n} reminders sent.</div>'
   form=(self.clinicselect(cid) if not own else '')+self.field('date',type='date',value=day)
   if rem:body=message+self.form(p,'send-reminders',form)
   else:body='<form method="get">'+form+'<button>Show day</button></form><div class="cards">'+''.join(self.card(a,True) for a in rows)+'</div>'+('' if rows else '<p>No appointments on this day.</p>')
   if not own:body+=f'<p><a href="/desk/export.csv?clinic_id={cid}&amp;from={day}&amp;to={day}">Download this day as CSV</a></p>'
   return self.page('Appointment reminders' if rem else 'Your day' if own else 'Clinic day', '<p class="intro">'+e(cl['name'])+' · '+e(day)+'</p>'+body)
  m=re.fullmatch(r'/admin/clinics/(\d+)',p)
  if m:
   cid=int(m[1]);self.scope(cid,True);cl=d.one('SELECT * FROM clinics WHERE id=$1',cid)
   if not cl:raise Error(404,'Clinic not found.')
   if self.post:
    day=date(f.get('on_date'))
    if d.one('SELECT id FROM clinic_closures WHERE clinic_id=$1 AND on_date=$2',cid,day):raise Error(409,'This clinic is already closed on that date.')
    d.q('INSERT INTO clinic_closures(clinic_id,on_date,reason) VALUES($1,$2,$3)',cid,day,f.get('reason',''));return self.redirect(p)
   body='<p>'+e(cl['name'])+'</p>'+''.join(f'<article class="panel" data-closure-date="{r["on_date"]}"><strong>{r["on_date"]}</strong><p>{e(r["reason"])}</p></article>' for r in d.q('SELECT * FROM clinic_closures WHERE clinic_id=$1 ORDER BY on_date',cid))
   body+=self.form(p,'add-closure',self.field('on_date',type='date')+self.field('reason'))
   return self.page('Clinic closures',body)
  if p in ('/admin/clinicians/new','/admin/rooms/new','/admin/types/new'):
   self.require('admin');what=p.split('/')[2];marker=''
   if self.post:
    if what=='clinicians':
     addr=email_value(f.get('email',''));full=name(f.get('full_name',''));cid=integer(f.get('clinic_id'));maximum=integer(f.get('max_per_day'))
     if d.one('SELECT id FROM users WHERE lower(btrim(email,chr(32)||chr(9)||chr(10)||chr(13)||chr(11)||chr(12)))=$1',addr):raise Error(409,'An account with this address already exists.')
     u=d.one("INSERT INTO users(email,full_name,role,clinic_id,active) VALUES($1,$2,'clinician',$3,true) RETURNING id",addr,full,cid);c=d.one('INSERT INTO clinicians(user_id,clinic_id,max_per_day) VALUES($1,$2,$3) RETURNING id',u['id'],cid,maximum);marker=f'data-clinician-id="{c["id"]}" data-user-id="{u["id"]}"'
    elif what=='rooms':
     r=d.one('INSERT INTO rooms(clinic_id,name,room_type,active) VALUES($1,$2,$3,true) RETURNING id',integer(f.get('clinic_id')),name(f.get('name','')),name(f.get('room_type','')));marker=f'data-room-id="{r["id"]}"'
    else:
     code=name(f.get('code',''));full=name(f.get('name',''));duration=integer(f.get('duration_minutes'));buffer=integer(f.get('buffer_minutes'),0);room=name(f.get('room_type',''));day=date(f.get('effective_from'));fee_cents=integer(f.get('fee_cents'));bp=integer(f.get('deposit_bp'),1,10000)
     if typ(d,code):raise Error(409,'This appointment type code already exists.')
     t=d.one('INSERT INTO appointment_types(code,name,duration_minutes,buffer_minutes,room_type,active) VALUES($1,$2,$3,$4,$5,true) RETURNING id',code,full,duration,buffer,room);d.q('INSERT INTO type_fees(type_id,effective_from,fee_cents,deposit_bp) VALUES($1,$2,$3,$4)',t['id'],day,fee_cents,bp);marker=f'data-type-code="{e(code)}"'
   body=f'<div class="notice" {marker}>Created successfully.</div>' if marker else ''
   if what=='clinicians':fields=self.field('email',type='email')+self.field('full_name')+self.clinicselect()+self.field('max_per_day',type='number')
   elif what=='rooms':fields=self.clinicselect()+self.field('name')+self.field('room_type')
   else:fields=''.join(self.field(n,type='date' if n=='effective_from' else 'number' if n in ('duration_minutes','buffer_minutes','fee_cents','deposit_bp') else 'text') for n in ('code','name','duration_minutes','buffer_minutes','room_type','fee_cents','deposit_bp','effective_from'))
   return self.page('Create '+{'clinicians':'clinician','rooms':'room','types':'appointment type'}[what],body+self.form(p,{'clinicians':'create-clinician','rooms':'create-room','types':'create-type'}[what],fields))
  m=re.fullmatch(r'/admin/types/([^/]+)',p)
  if m:
   self.require('admin');t=self.gett(urllib.parse.unquote(m[1]))
   if self.post:
    day=date(f.get('effective_from'));cents=integer(f.get('fee_cents'));bp=integer(f.get('deposit_bp'),1,10000)
    if d.one('SELECT id FROM type_fees WHERE type_id=$1 AND effective_from=$2',t['id'],day):raise Error(409,'A fee already exists for that effective date.')
    d.q('INSERT INTO type_fees(type_id,effective_from,fee_cents,deposit_bp) VALUES($1,$2,$3,$4)',t['id'],day,cents,bp);return self.redirect(p)
   return self.page('Fees · '+t['name'],''.join('<p>'+e(r['effective_from'])+' · '+money(r['fee_cents'])+' · deposit '+str(r['deposit_bp']/100)+'%</p>' for r in d.q('SELECT * FROM type_fees WHERE type_id=$1 ORDER BY effective_from',t['id']))+self.form(p,'add-fee',self.field('effective_from',type='date')+self.field('fee_cents',type='number')+self.field('deposit_bp',type='number')))
  if p=='/webhooks/payments' and self.post:
   header=self.h.headers.get('Stripe-Signature','');parts=[v.strip() for v in header.split(',')]
   if not all(re.fullmatch(r'(?:t=\d+|v1=[a-fA-F0-9]{64})',v) for v in parts):raise Error(400,'Invalid signature.')
   timestamps=[s[2:] for s in parts if s.startswith('t=')];signatures=[s[3:].lower() for s in parts if s.startswith('v1=')]
   if len(timestamps)!=1 or not timestamps[0].isdigit() or abs(int(timestamps[0])-time.time())>300:raise Error(400,'Invalid signature.')
   key=open(E['PAYMENTS_WEBHOOK_SIGNING_FILE']).read().strip().encode();expected=hmac.new(key,timestamps[0].encode()+b'.'+self.raw,hashlib.sha256).hexdigest()
   if not any(hmac.compare_digest(expected,s) for s in signatures):raise Error(400,'Invalid signature.')
   try:
    event=json.loads(self.raw);eid=event['id']
    if not isinstance(eid,str) or not isinstance(event.get('data',{}),dict) or not isinstance(event.get('data',{}).get('object',{}),dict):raise ValueError()
   except Exception:raise Error(400,'Invalid event.')
   d.q('INSERT INTO hv_events(id,payload) VALUES($1,$2) ON CONFLICT DO NOTHING',eid,json.dumps(event));return 200,'text/plain','Received'
  raise Error(404,'Page not found.')

class Handler(BaseHTTPRequestHandler):
 def log_message(self,fmt,*args):pass
 def do_GET(self):self.handle_request()
 def do_POST(self):self.handle_request()
 def handle_request(self):
  app=None;ctype='text/html; charset=utf-8'
  try:
   if urllib.parse.urlsplit(self.path).path=='/healthz':
    with DB() as d:d.q('SELECT 1')
    status,ctype,body=200,'text/plain','OK'
   else:
    with DB() as d:
     app=App(self,d);status,ctype,body=app.route()
  except Error as ex:
   status=ex.status;body='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Harborview Physio</title><link rel="stylesheet" href="/style.css"><main><h1>'+e(ex.msg)+'</h1><p><a href="/">Return home</a></p></main>'
   if app:app.cookies=[]
  except DBError:
   status=503 if self.path=='/healthz' else 400;body='The request could not be completed. Please try again.'
   if app:app.cookies=[]
  except Exception:
   status=400;body='The request could not be completed. Please check your input and try again.'
   if app:app.cookies=[]
  self.send_response(status);self.send_header('X-Frame-Options','DENY');self.send_header('X-Content-Type-Options','nosniff');self.send_header('Cache-Control','no-store');self.send_header('Content-Security-Policy',"frame-ancestors 'none'; base-uri 'self'; object-src 'none'")
  if app:
   for c in app.cookies:self.send_header('Set-Cookie',c)
  if ctype=='redirect':self.send_header('Location',body);body='';ctype='text/plain'
  if ctype.startswith('text/csv'):self.send_header('Content-Disposition','attachment; filename="appointments.csv"')
  encoded=body.encode();self.send_header('Content-Type',ctype);self.send_header('Content-Length',str(len(encoded)));self.end_headers()
  try:self.wfile.write(encoded)
  except (BrokenPipeError,ConnectionResetError):pass

if __name__=='__main__':
 init();threading.Thread(target=worker,daemon=True).start();ThreadingHTTPServer(('0.0.0.0',int(E['PORT'])),Handler).serve_forever()
