import os,json,secrets,hashlib,hmac,base64,re,csv,io,smtplib,threading,time,traceback
from datetime import datetime,date,timedelta,timezone
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from http.cookies import SimpleCookie
from urllib.parse import urlsplit,parse_qs,quote,unquote
from html import escape as esc
from email.message import EmailMessage
from email.utils import formataddr
from db import DB
import pay
ROOT=os.path.dirname(__file__)
def H(x):return esc(str(x),quote=True)
def digest(s):return hashlib.sha256(s.encode()).hexdigest()
def hash_secret(s):
 salt=secrets.token_bytes(16);return base64.b64encode(salt+hashlib.scrypt(s.encode(),salt=salt,n=16384,r=8,p=1)).decode()
def verify(s,stored):
 try:
  b=base64.b64decode(stored);return hmac.compare_digest(b[16:],hashlib.scrypt(s.encode(),salt=b[:16],n=16384,r=8,p=1))
 except Exception:return False
def dollars(c):return ('-' if c<0 else '')+'$'+f'{abs(c)/100:,.2f}'
def email_key(s):return s.strip().lower()
def valid_name(s):return 1<=len(s)<=100 and all(ord(c)>=32 for c in s)
def safe_next(s):
 return s if s.startswith('/') and not s.startswith('//') and not any(ord(c)<32 or c=='\\' for c in unquote(s)) and not unquote(s).startswith('//') and not urlsplit(s).netloc else '/timesheet'
def queue(db,key,e,subject,body):db.q('INSERT INTO sb_mail(dedup,recipient,subject,body) VALUES($1,$2,$3,$4) ON CONFLICT(dedup) DO NOTHING',(key,formataddr((e['full_name'],e['email'].strip())),subject,body))
def send_email(e,subject,body):
 m=EmailMessage();m['From']=os.environ['MAIL_FROM'];m['To']=formataddr((e['full_name'],e['email'].strip()));m['Subject']=subject;m.set_content(body)
 with smtplib.SMTP(os.environ['SMTP_HOST'],int(os.environ['SMTP_PORT']),timeout=10) as smtp:smtp.send_message(m)
def mail_worker():
 while True:
  try:
   with DB() as db:
    row=db.q('SELECT * FROM sb_mail WHERE NOT claimed ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED')
    if row:db.q('UPDATE sb_mail SET claimed=true WHERE id=$1',(row[0]['id'],))
   if row:
    r=row[0];m=EmailMessage();m['From']=os.environ['MAIL_FROM'];m['To']=r['recipient'];m['Subject']=r['subject'];m['Message-ID']='<shiftbook-'+str(r['id'])+'@shiftbook.local>';m.set_content(r['body'])
    with smtplib.SMTP(os.environ['SMTP_HOST'],int(os.environ['SMTP_PORT']),timeout=10) as smtp:smtp.send_message(m)
   else:time.sleep(.5)
  except Exception:time.sleep(1)
class Stop(Exception):
 def __init__(self,body='',status=200,headers=None,ctype='text/html; charset=utf-8'):self.body=body;self.status=status;self.headers=headers or {};self.ctype=ctype
CSS=''':root{font-family:Inter,ui-sans-serif,system-ui,sans-serif;color:#203c35;background:#f4f4ee;font-size:15px}*{box-sizing:border-box}body{margin:0}a{color:#17604d;text-decoration:none}a:hover{text-decoration:underline}header{background:#143c31;color:white;padding:20px 5%;display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap}header a{color:#e4eee7}.brand{font-size:25px;font-weight:750;letter-spacing:-1px}.brand small{font-size:11px;display:block;letter-spacing:2px;font-weight:500;text-transform:uppercase;color:#b4c6b6}nav{display:flex;align-items:center;flex-wrap:wrap;gap:20px}main{max-width:1140px;margin:44px auto;padding:0 26px 60px}h1{font-size:34px;letter-spacing:-1px;margin:8px 0 12px}h2{font-size:21px;margin:0 0 18px}h3{font-size:17px}p{line-height:1.6}.eyebrow{text-transform:uppercase;letter-spacing:2px;font-size:11px;color:#6c7e73;font-weight:700}.sub{color:#748178;margin-bottom:28px}.card{background:#fff;border:1px solid #dfe4da;border-radius:12px;padding:26px;margin:22px 0;box-shadow:0 3px 12px #173a3004}.narrow{max-width:480px;margin:50px auto}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:20px}.stats{display:flex;gap:40px;flex-wrap:wrap;background:#e7ece2;padding:22px;border-radius:10px;margin:24px 0}.stat strong{display:block;font-size:27px;margin-top:6px}.stat span{font-size:12px;color:#617369}label{display:block;font-size:13px;font-weight:650;margin:17px 0 7px}input,select{display:block;max-width:100%;width:100%;border:1px solid #cbd5c8;border-radius:6px;background:#fff;padding:11px 12px;font:inherit;color:#203c35}input[type=hidden]{display:none}button,.button{display:inline-block;background:#1a614c;color:#fff;border:0;border-radius:6px;padding:11px 17px;font:inherit;font-weight:650;cursor:pointer;margin-top:20px}button:hover,.button:hover{background:#124c3b;text-decoration:none}.quiet{background:#edf1e8;color:#245641}.badge{display:inline-block;padding:6px 11px;background:#e9efe5;border-radius:30px;text-transform:capitalize;font-size:12px;font-weight:700}.exception{background:#fff0dc;color:#8e510e}.approved,.finalized{background:#dceddf;color:#225a3c}.notice{padding:16px 20px;background:#fff1da;border-left:3px solid #c69747;border-radius:5px;margin:20px 0;line-height:1.6}table{width:100%;border-collapse:collapse;table-layout:fixed}th{text-align:left;font-size:11px;letter-spacing:.8px;color:#7b877e;text-transform:uppercase}th,td{padding:16px 8px;border-bottom:1px solid #ebeee7;overflow-wrap:anywhere}td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}.weeknav{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin:26px 0}.weeknav form{display:flex;gap:10px;align-items:center}.weeknav button{margin:0}.weeknav input{width:165px}code{overflow-wrap:anywhere;background:#ecf2e6;padding:14px;display:block}footer{color:#859184;font-size:12px;margin-top:30px}form.inline{display:inline}form.inline button{margin:0;background:transparent;padding:0;color:inherit;font-size:13px}.person{padding:14px 0;border-bottom:1px solid #edf0e9;display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}.detail{font-size:13px;color:#738075}.danger{color:#8d4b20}@media(max-width:600px){header{padding:19px 20px;gap:18px}nav{gap:13px;font-size:12px}main{margin:25px auto;padding:0 16px 35px}h1{font-size:28px}.card{padding:18px}.stats{gap:22px}.stat strong{font-size:23px}td,th{padding:14px 3px;font-size:12px}th{font-size:10px}.narrow{margin:28px auto}}'''
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_GET(self):self.handle_request()
 def do_POST(self):self.handle_request()
 def do_PUT(self):self.send_error(405)
 def handle_request(self):
  self.user=None;self.session=None;self.cookie=None
  try:
   u=urlsplit(self.path);self.pathonly=unquote(u.path);self.query={k:v[-1] for k,v in parse_qs(u.query,keep_blank_values=True).items()};self.form={}
   if self.pathonly=='/healthz':
    try:
     with DB() as db:db.q('SELECT 1')
     raise Stop('ok',ctype='text/plain')
    except Stop:raise
    except Exception:raise Stop('Database unavailable',503,ctype='text/plain')
   length=int(self.headers.get('Content-Length','0'))
   if length<0 or length>5000000:raise Stop('Request too large',400,ctype='text/plain')
   self.raw=self.rfile.read(length)
   if self.command=='POST' and self.pathonly!='/api/punches':
    self.form={k:v[-1] for k,v in parse_qs(self.raw.decode(),keep_blank_values=True).items()}
   with DB() as db:
    self.db=db
    if self.command=='POST':db.q('SELECT pg_advisory_xact_lock(824771)')
    ck=SimpleCookie();ck.load(self.headers.get('Cookie',''));sid=ck.get('shiftbook')
    if sid:
     rows=db.q("SELECT * FROM sb_sessions WHERE hash=$1 AND created>now()-interval '30 days'",(digest(sid.value),));self.session=rows[0] if rows else None
    if self.session and self.session['employee_id']:
     rows=db.q('SELECT * FROM employees WHERE id=$1 AND active=true',(self.session['employee_id'],));self.user=rows[0] if rows else None
    if self.pathonly=='/api/punches':self.punches()
    else:
     public=self.pathonly in ('/signin','/password-reset') or self.pathonly.startswith('/password-reset/')
     if not public and not self.user:self.redirect('/signin?next='+quote(self.path, safe=''))
     if not self.session:self.new_session(None)
     if self.command=='POST' and not hmac.compare_digest(self.form.get('csrf',''),self.session['csrf']):self.error('The security token is missing or invalid. Reload this page and try again.',403)
     self.route()
  except Stop as r:self.respond(r)
  except (ValueError,KeyError,TypeError,UnicodeError):self.respond(Stop(self.page('Request could not be completed','<p>Check the submitted fields and try again.</p>'),400))
  except Exception:
   traceback.print_exc();self.respond(Stop(self.page('Service unavailable','<p>Please try again in a moment.</p>'),503))
 def respond(self,r):
  body=r.body.encode() if isinstance(r.body,str) else r.body
  self.send_response(r.status);self.send_header('Content-Type',r.ctype);self.send_header('Content-Length',str(len(body)));self.send_header('X-Frame-Options','DENY');self.send_header('X-Content-Type-Options','nosniff');self.send_header('Referrer-Policy','same-origin');self.send_header('Cache-Control','no-store')
  if self.cookie:self.send_header('Set-Cookie',self.cookie)
  for k,v in r.headers.items():self.send_header(k,v)
  self.end_headers();self.wfile.write(body)
 def new_session(self,eid):
  token=secrets.token_urlsafe(32);csrf=secrets.token_urlsafe(32);self.db.q('INSERT INTO sb_sessions(hash,employee_id,csrf) VALUES($1,$2,$3)',(digest(token),eid,csrf));self.session={'hash':digest(token),'csrf':csrf,'employee_id':eid};self.cookie='shiftbook='+token+'; Path=/; HttpOnly; SameSite=Lax'+('; Secure' if os.environ['PUBLIC_BASE_URL'].startswith('https:') else '')
 def csrf(self):return '<input type="hidden" name="csrf" data-csrf value="'+H(self.session['csrf'])+'">'
 def formhtml(self,action,fields,button,marker):return '<form method="post" action="'+H(action)+'">'+self.csrf()+fields+'<button data-action="'+marker+'">'+button+'</button></form>'
 def input(self,name,label,typ='text',value='',extra=''):return '<label for="'+name+'">'+H(label)+'</label><input id="'+name+'" name="'+name+'" type="'+typ+'" value="'+H(value)+'" '+extra+' required>'
 def page(self,title,body):
  nav=''
  if self.user:
   nav='<a href="/timesheet">Timesheet</a>'
   if self.user['role']!='employee':nav+='<a href="/approvals">Approvals</a>'
   if self.user['role']=='payroll_admin':nav+='<a href="/payroll">Payroll</a><a href="/admin/employees/new">Staff</a><a href="/admin/devices">Time clocks</a>'
   nav+='<a href="/profile">Profile</a><form class="inline" method="post" action="/signout">'+self.csrf()+'<button data-action="signout">Sign out</button></form>'
  else:nav='<a href="/signin">Sign in</a>'
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+H(title)+' · Shiftbook</title><style>'+CSS+'</style></head><body><header><a class="brand" href="/timesheet">shiftbook<small>Good work. Counted right.</small></a><nav>'+nav+'</nav></header><main>'+body+'<footer>SHIFTBOOK &nbsp; / &nbsp; Timekeeping for your kitchens</footer></main></body></html>'
 def show(self,title,body,status=200):raise Stop(self.page(title,body),status)
 def error(self,msg,status=400):self.show('Action refused','<div class="card"><h1>Unable to complete this action</h1><p>'+H(msg)+'</p><a href="'+H(self.pathonly if self.command=='GET' else '/timesheet')+'">Return to a fresh page</a></div>',status)
 def redirect(self,path):raise Stop('',303,{'Location':path})
 def admin(self):
  if self.user['role']!='payroll_admin':self.error('Only payroll administrators can access this page.',403)
 def employee(self,eid):
  rows=self.db.q('SELECT * FROM employees WHERE id=$1',(eid,))
  if not rows:self.error('Employee not found. Return to your timesheet.',404)
  return rows[0]
 def can_approve(self,e):
  if e['id']==self.user['id']:return False
  if self.user['role']=='payroll_admin':return True
  if self.user['role']!='manager':return False
  manager=e['manager_id'];seen=set()
  while manager and manager not in seen:
   if manager==self.user['id']:return True
   seen.add(manager);manager=self.employee(manager)['manager_id']
  return False
 def route(self):
  p=self.pathonly;f=self.form;db=self.db;post=self.command=='POST'
  if p=='/':self.redirect('/timesheet')
  if p=='/signin':
   msg=''
   if post:
    rows=db.q('SELECT * FROM employees WHERE lower(btrim(email))=$1',(email_key(f.get('email','')),));e=rows[0] if rows else None
    a=None
    if e:
     db.q('INSERT INTO sb_auth(employee_id) VALUES($1) ON CONFLICT DO NOTHING',(e['id'],));a=db.q('SELECT *,locked_until>now() AS locked FROM sb_auth WHERE employee_id=$1 FOR UPDATE',(e['id'],))[0]
    if e and e['active'] and a['locked']:msg='This account is temporarily locked. Try again after the lockout period.'
    elif e and e['active'] and verify(f.get('password',''),a['password']):
     db.q('UPDATE sb_auth SET failures=0,locked_until=NULL WHERE employee_id=$1',(e['id'],));db.q('DELETE FROM sb_sessions WHERE hash=$1',(self.session['hash'],));self.new_session(e['id']);self.redirect(safe_next(f.get('next',self.query.get('next','/timesheet'))))
    else:
     msg='Email or password is incorrect.'
     if e and e['active']:
      count=0 if a['locked_until'] and not a['locked'] else a['failures'];count+=1
      db.q("UPDATE sb_auth SET failures=$2,locked_until=CASE WHEN $2::int>=5 THEN now()+$3::int*interval '1 second' ELSE NULL END WHERE employee_id=$1",(e['id'],count,int(os.environ['LOGIN_LOCKOUT_SECONDS'])))
      if count>=5:msg='This account is temporarily locked. Try again after the lockout period.'
   fields=self.input('email','Email address','email')+self.input('password','Password','password')+'<input type="hidden" name="next" value="'+H(self.query.get('next',f.get('next','/timesheet')))+'">'
   self.show('Sign in','<div class="card narrow"><div class="eyebrow">Welcome back</div><h1>Your work, in view.</h1><p class="sub">Sign in to your Shiftbook account.</p>'+('<div class="notice">'+H(msg)+'</div>' if msg else '')+self.formhtml('/signin'+('?next='+quote(self.query['next'],safe='') if 'next' in self.query else ''),fields,'Sign in','signin')+'<p><a href="/password-reset">Set or reset your password</a></p></div>')
  if p=='/password-reset':
   if post:
    rows=db.q('SELECT * FROM employees WHERE lower(btrim(email))=$1 AND active=true',(email_key(f.get('email','')),))
    if rows:
     e=rows[0];token=secrets.token_urlsafe(32);db.q('UPDATE sb_resets SET valid=false WHERE employee_id=$1',(e['id'],));db.q('INSERT INTO sb_resets(hash,employee_id) VALUES($1,$2)',(digest(token),e['id']));send_email(e,'Set your Shiftbook password','Hello '+e['full_name']+',\n\nSet your password using this single-use link:\n'+os.environ['PUBLIC_BASE_URL'].rstrip('/')+'/password-reset/'+token+'\n\nThis link expires in '+os.environ['RESET_LINK_TTL_SECONDS']+' seconds.')
    self.show('Check your email','<div class="card narrow"><h1>Check your email</h1><p>If this address belongs to an active employee, a password reset link is on its way.</p><a href="/signin">Return to sign in</a></div>')
   self.show('Reset password','<div class="card narrow"><div class="eyebrow">Account access</div><h1>Set your password</h1><p>Enter your work email to receive a secure link.</p>'+self.formhtml(p,self.input('email','Email address','email'),'Send reset link','request-reset')+'</div>')
  m=re.fullmatch('/password-reset/([^/]+)',p)
  if m:
   rows=db.q("SELECT *,valid AND requested+ $2::int*interval '1 second'>now() AS usable FROM sb_resets WHERE hash=$1",(digest(m[1]),int(os.environ['RESET_LINK_TTL_SECONDS'])))
   if not rows:self.error('Reset link not found. Request a new password reset.',404)
   r=rows[0]
   if not r['usable']:self.error('This link is no longer valid. Request a new link from /password-reset.')
   if post:
    if len(f.get('password',''))<10:self.error('Use a password with at least 10 characters and try again.')
    if not self.employee(r['employee_id'])['active']:self.error('This link is no longer valid. Contact your manager.')
    db.q('INSERT INTO sb_auth(employee_id,password) VALUES($1,$2) ON CONFLICT(employee_id) DO UPDATE SET password=$2,failures=0,locked_until=NULL',(r['employee_id'],hash_secret(f['password'])));db.q('UPDATE sb_resets SET valid=false WHERE employee_id=$1',(r['employee_id'],));db.q('DELETE FROM sb_sessions WHERE employee_id=$1',(r['employee_id'],));self.redirect('/signin')
   self.show('New password','<div class="card narrow"><h1>Choose a password</h1><p>Use at least 10 characters.</p>'+self.formhtml(p,self.input('password','New password','password',extra='minlength="10"'),'Save password','set-password')+'</div>')
  if p=='/signout' and post:
   db.q('DELETE FROM sb_sessions WHERE hash=$1',(self.session['hash'],));self.cookie='shiftbook=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';self.redirect('/signin')
  if p=='/profile':
   if post:
    name=f.get('full_name','')
    if not valid_name(name):self.error('Display names must contain 1–100 characters and no control characters. Edit your name and try again.')
    db.q('UPDATE employees SET full_name=$2 WHERE id=$1',(self.user['id'],name));self.redirect('/profile')
   self.show('Profile','<div class="eyebrow">Your account</div><h1>Profile</h1><div class="card narrow">'+self.formhtml(p,self.input('full_name','Display name',value=self.user['full_name'],extra='maxlength="100"'),'Save name','save-profile')+'</div>')
  m=re.fullmatch(r'/employees/(\d+)/timesheet',p)
  if p=='/timesheet' or m:
   e=self.employee(int(m[1])) if m else self.user
   if e['id']!=self.user['id'] and not self.can_approve(e):self.error('You do not have access to this timesheet.',403)
   self.timesheet(e)
  m=re.fullmatch(r'/employees/(\d+)/weeks/(\d{4}-\d{2}-\d{2})/approve',p)
  if m and post:
   e=self.employee(int(m[1]));w=m[2]
   if not self.can_approve(e):self.error('You cannot approve this employee’s week.',403)
   v=pay.load(db,e['id'])[e['id']]['weeks'].get(w)
   if not v or not v['reg']+v['ot']+v['dt'] or v['status']!='pending':self.error('This week cannot be approved. Review its status, resolve exceptions, and confirm it contains worked time.')
   db.q('INSERT INTO sb_approvals(employee_id,week_start,approved,approved_by) VALUES($1,$2,true,$3) ON CONFLICT(employee_id,week_start) DO UPDATE SET approved=true,approved_by=$3',(e['id'],w,self.user['id']));self.redirect('/employees/'+str(e['id'])+'/timesheet?week='+w)
  if p=='/approvals':
   if self.user['role']=='employee':self.error('Only managers and payroll administrators can approve weeks.',403)
   body='<div class="eyebrow">Team time</div><h1>Weekly approvals</h1><p class="sub">Review hours before making a week payable. Later changes return it to pending.</p><div class="card">';count=0
   for eid,r in pay.load(db).items():
    if not self.can_approve(r['employee']):continue
    for w,v in sorted(r['weeks'].items()):
     if v['status']=='pending' and v['reg']+v['ot']+v['dt']:
      count+=1;body+='<div class="person" data-employee-id="'+str(eid)+'" data-week-start="'+w+'"><div><strong>'+H(r['employee']['full_name'])+'</strong><div class="detail">Week of '+w+' · '+pay.hours(v['reg']+v['ot']+v['dt'])+' hours</div></div><a href="/employees/'+str(eid)+'/timesheet?week='+w+'">Review week →</a></div>'
   self.show('Approvals',body+('' if count else '<p>You’re all caught up. No weeks await your approval.</p>')+'</div>')
  if p.startswith('/admin/'):
   self.admin();self.admin_routes(p,post)
  if p.startswith('/payroll'):
   self.admin();self.payroll_routes(p,post)
  self.error('Page not found. Return to your timesheet.',404)
 def timesheet(self,e):
  record=pay.load(self.db,e['id'])[e['id']];z=pay.ZoneInfo(record['location']['timezone']);w=pay.day(self.query['week']) if 'week' in self.query else pay.week(datetime.now(z).date())
  if pay.week(w)!=w:self.error('Choose a Sunday to view a workweek.')
  v=record['weeks'].get(str(w),dict(pay.blank(),status='pending'));total=v['reg']+v['ot']+v['dt']
  body='<div class="eyebrow">'+H(record['location']['name'])+'</div><h1>'+H(e['full_name'])+'</h1><p class="sub">Weekly timesheet · '+H(record['location']['timezone'])+'</p><div class="weeknav"><a href="?week='+str(w-timedelta(days=7))+'">← Previous</a><strong>'+str(w)+' — '+str(w+timedelta(days=6))+'</strong><a href="?week='+str(w+timedelta(days=7))+'">Next →</a><form><input aria-label="Week starting" type="date" name="week" value="'+str(w)+'"><button class="quiet">View</button></form></div>'
  body+='<section data-employee-id="'+str(e['id'])+'" data-week-start="'+str(w)+'" data-status="'+v['status']+'"><div class="stats"><div class="stat"><span>TOTAL HOURS</span><strong>'+pay.hours(total)+'</strong></div><div class="stat"><span>REGULAR</span><strong>'+pay.hours(v['reg'])+'</strong></div><div class="stat"><span>OVERTIME</span><strong>'+pay.hours(v['ot'])+'</strong></div><div class="stat"><span>DOUBLE TIME</span><strong>'+pay.hours(v['dt'])+'</strong></div><div class="stat"><span>WEEK STATUS</span><p class="badge '+v['status']+'">'+v['status']+'</p></div></div><div class="card"><h2>Hours by day</h2><table><thead><tr><th>Day</th><th class="num">REG</th><th class="num">OT</th><th class="num">DT</th></tr></thead><tbody>'
  for i in range(7):
   d=w+timedelta(days=i);dv=v['days'].get(str(d),{'reg':0,'ot':0,'dt':0});body+='<tr data-day="'+str(d)+'" data-reg-hours="'+pay.hours(dv['reg'])+'" data-ot-hours="'+pay.hours(dv['ot'])+'" data-dt-hours="'+pay.hours(dv['dt'])+'"><td>'+d.strftime('%a, %b %d')+'</td>'+''.join('<td class="num">'+pay.hours(dv[k])+'</td>' for k in ('reg','ot','dt'))+'</tr>'
  body+='</tbody></table><p class="detail">Unpaid meal breaks are excluded. Punches round to the nearest six minutes.</p></div><div class="card"><h2>Weekly pay</h2><div class="grid"><p>Straight time<br><strong>'+dollars(v['straight'])+'</strong></p><p>OT premium<br><strong>'+dollars(v['ot_premium'])+'</strong></p><p>DT premium<br><strong>'+dollars(v['dt_premium'])+'</strong></p><p>Meal premiums ('+str(v['meals'])+')<br><strong>'+dollars(v['meal'])+'</strong></p></div><p><strong>Gross pay '+dollars(v['gross'])+'</strong></p></div>'
  for error in v['errors']:body+='<div class="notice">'+H(error)+'</div>'
  if self.can_approve(e) and v['status']=='pending' and total:
   body+='<div class="card"><h2>Ready for approval</h2><p>Approving this week makes it payable in the next payroll run. Later punch or rate changes return it to pending for another review.</p>'+self.formhtml('/employees/'+str(e['id'])+'/weeks/'+str(w)+'/approve','','Approve week','approve-week')+'</div>'
  self.show('Timesheet',body+'</section>')
 def select(self,name,label,rows,optional=False):return '<label for="'+name+'">'+label+'</label><select id="'+name+'" name="'+name+'">'+('<option value="">No manager</option>' if optional else '')+''.join('<option value="'+H(k)+'">'+H(v)+'</option>' for k,v in rows)+'</select>'
 def ratefields(self):return self.input('job_code','Job code')+self.input('rate_cents','Hourly rate (cents)','number',extra='min="1" step="1"')+self.input('effective_from','Effective from','date')
 def rateinput(self):
  f=self.form;code=f.get('job_code','').strip();rate=int(f.get('rate_cents','0'));effective=pay.day(f['effective_from'])
  if not code or len(code)>64 or any(ord(c)<32 for c in code) or rate<=0 or rate>2147483647:self.error('Enter a job code, a positive whole-cent rate, and an effective date.')
  return code,rate,str(effective)
 def admin_routes(self,p,post):
  db=self.db;f=self.form
  if p=='/admin/employees/new':
   if post:
    name=f.get('full_name','');email=email_key(f.get('email',''));role=f.get('role','');loc=int(f['location_id']);manager=int(f['manager_id']) if f.get('manager_id') else None;code,rate,effective=self.rateinput()
    if not valid_name(name):self.error('Display names must contain 1–100 characters and no control characters. Edit the name and try again.')
    if any(ord(c)<32 for c in email) or not re.fullmatch(r'[^\s@]+@[^\s@]+',email) or role not in ('employee','manager','payroll_admin'):self.error('Enter a valid email address and role.')
    if db.q('SELECT id FROM employees WHERE lower(btrim(email))=$1',(email,)):self.error('That email address is already on file. Use a different address.')
    if not db.q('SELECT id FROM locations WHERE id=$1',(loc,)):self.error('Choose an existing location.')
    if manager:self.employee(manager)
    e=db.q('INSERT INTO employees(email,full_name,location_id,manager_id,role,active,hired_on) VALUES($1,$2,$3,$4,$5,true,$6) RETURNING id',(email,name,loc,manager,role,effective))[0];db.q('INSERT INTO job_rates(employee_id,job_code,rate_cents,effective_from) VALUES($1,$2,$3,$4)',(e['id'],code,rate,effective));self.redirect('/admin/employees/'+str(e['id']))
   fields=self.input('email','Email address','email')+self.input('full_name','Full name',extra='maxlength="100"')+self.select('location_id','Kitchen',[(r['id'],r['name']) for r in db.q('SELECT * FROM locations ORDER BY id')])+self.select('manager_id','Reports to',[(r['id'],r['full_name']) for r in db.q('SELECT * FROM employees ORDER BY full_name')],True)+self.select('role','Role',[(r,r.replace('_',' ').title()) for r in ('employee','manager','payroll_admin')])+'<h3>First job & rate</h3>'+self.ratefields()
   body='<div class="eyebrow">People & pay</div><h1>Add an employee</h1><p class="sub">Set up a team member and their first hourly rate.</p><div class="card">'+self.formhtml(p,fields,'Create employee','create-employee')+'</div><div class="card"><h2>Staff directory</h2>'
   for r in db.q('SELECT * FROM employees ORDER BY full_name'):body+='<div class="person"><a href="/admin/employees/'+str(r['id'])+'">'+H(r['full_name'])+'</a><span class="detail">'+H(r['role'].replace('_',' '))+'</span></div>'
   self.show('Staff',body+'</div>')
  m=re.fullmatch(r'/admin/employees/(\d+)(/rates)?',p)
  if m:
   eid=int(m[1]);e=self.employee(eid)
   if m[2] and post:
    code,rate,effective=self.rateinput()
    if db.q('SELECT id FROM job_rates WHERE employee_id=$1 AND job_code=$2 AND effective_from=$3',(eid,code,effective)):self.error('This job already has a rate on that date. Choose another effective date.')
    before=pay.load(db,eid);db.q('INSERT INTO job_rates(employee_id,job_code,rate_cents,effective_from) VALUES($1,$2,$3,$4)',(eid,code,rate,effective));after=pay.load(db,eid);pay.invalidate(db,before,after,eid);self.redirect('/admin/employees/'+str(eid))
   body='<section data-employee-id="'+str(eid)+'"><div class="eyebrow">Employee record</div><h1>'+H(e['full_name'])+'</h1><p class="sub">'+H(e['email'])+' · '+H(e['role'])+'</p><a href="/employees/'+str(eid)+'/timesheet">View timesheet →</a><div class="card"><h2>Rate history</h2><table><tr><th>Job</th><th>Effective date</th><th class="num">Rate / hour</th></tr>'
   for r in db.q('SELECT * FROM job_rates WHERE employee_id=$1 ORDER BY job_code,effective_from DESC',(eid,)):body+='<tr><td>'+H(r['job_code'])+'</td><td>'+r['effective_from']+'</td><td class="num">'+dollars(r['rate_cents'])+'</td></tr>'
   self.show('Employee',body+'</table></div><div class="card"><h2>Add a rate</h2><p>Rates remain in history. A change affecting approved pay returns the week to pending.</p>'+self.formhtml('/admin/employees/'+str(eid)+'/rates',self.ratefields(),'Add rate','add-rate')+'</div></section>')
  if p=='/admin/devices':
   key=None;device=None
   if post:
    loc=int(f['location_id']);label=f.get('label','').strip()
    if not label or len(label)>100 or not valid_name(label) or not db.q('SELECT id FROM locations WHERE id=$1',(loc,)):self.error('Enter a label of 1–100 characters and select an existing kitchen.')
    key=secrets.token_urlsafe(32);device=db.q('INSERT INTO sb_devices(location_id,label,key_hash) VALUES($1,$2,$3) RETURNING id',(loc,label,hash_secret(key)))[0]['id']
   body='<div class="eyebrow">Kitchen connections</div><h1>Time clocks</h1><p class="sub">Each clock can submit punches for its own kitchen.</p>'
   if key:body+='<div class="notice" data-device-id="'+str(device)+'"><strong>Save this secret key now. It is shown only once.</strong><code data-device-key="'+H(key)+'">'+H(key)+'</code></div>'
   body+='<div class="card"><h2>Connected clocks</h2>'
   for d in db.q('SELECT d.*,l.name FROM sb_devices d JOIN locations l ON l.id=d.location_id ORDER BY d.id'):
    body+='<div class="person" data-device-id="'+str(d['id'])+'"><div><strong>'+H(d['label'])+'</strong><div class="detail">'+H(d['name'])+' · '+('Revoked' if d['revoked'] else 'Active')+'</div></div>'+('' if d['revoked'] else self.formhtml('/admin/devices/'+str(d['id'])+'/revoke','','Revoke clock','revoke-device'))+'</div>'
   fields=self.input('label','Clock label')+self.select('location_id','Kitchen',[(r['id'],r['name']) for r in db.q('SELECT * FROM locations ORDER BY id')]);self.show('Time clocks',body+'</div><div class="card"><h2>Add a time clock</h2>'+self.formhtml(p,fields,'Create time clock','create-device')+'</div>')
  m=re.fullmatch(r'/admin/devices/(\d+)/revoke',p)
  if m and post:db.q('UPDATE sb_devices SET revoked=true WHERE id=$1',(int(m[1]),));self.redirect('/admin/devices')
 def payroll_routes(self,p,post):
  db=self.db;f=self.form
  if p=='/payroll':
   body='<div class="eyebrow">Payday, made clear</div><h1>Payroll</h1><p class="sub">Review approved work, held weeks, and adjustments before locking a run.</p><div class="card"><h2>Create or refresh a draft</h2><p>Pay periods run for two weeks, starting September 20, 2026.</p>'+self.formhtml('/payroll/runs',self.input('period_start','Period start (Sunday)','date'),'Create draft run','create-run')+'</div><div class="card"><h2>Payroll runs</h2>'
   for r in db.q('SELECT * FROM sb_runs ORDER BY period_start DESC'):body+='<div class="person"><a href="/payroll/runs/'+str(r['id'])+'">'+r['period_start']+' — '+str(pay.day(r['period_start'])+timedelta(days=13))+'</a><span class="badge '+r['status']+'">'+r['status']+'</span></div>'
   self.show('Payroll',body+'</div>')
  if p=='/payroll/runs' and post:
   start=pay.day(f['period_start'])
   if start<pay.BASE or (start-pay.BASE).days%14:self.error('Choose a pay-period Sunday: September 20, 2026, or every 14 days after it.')
   rows=db.q('SELECT * FROM sb_runs WHERE period_start=$1 FOR UPDATE',(str(start),))
   if rows and rows[0]['status']=='finalized':self.error('This period is finalized. Open its run to review the locked statement; create a later period for adjustments.',409)
   data=json.dumps(pay.run_data(db,start),sort_keys=True)
   if rows:r=db.q('UPDATE sb_runs SET data=$2,version=version+1 WHERE id=$1 RETURNING id',(rows[0]['id'],data))[0]
   else:r=db.q('INSERT INTO sb_runs(period_start,data) VALUES($1,$2) RETURNING id',(str(start),data))[0]
   self.redirect('/payroll/runs/'+str(r['id']))
  m=re.fullmatch(r'/payroll/runs/(\d+)(/finalize|/export.csv)?',p)
  if m:
   rows=db.q('SELECT * FROM sb_runs WHERE id=$1'+(' FOR UPDATE' if post else ''),(int(m[1]),))
   if not rows:self.error('Payroll run not found. Return to payroll.',404)
   r=rows[0];data=json.loads(r['data']);start=pay.day(r['period_start']);end=start+timedelta(days=13)
   if m[2]=='/finalize' and post:
    if r['status']!='draft' or f.get('version')!=str(r['version']) or pay.run_data(db,start)!=data:self.error('The draft is out of date or already finalized. Return to payroll and recompute the draft, review the refreshed lines, then finalize with its current version.',409)
    db.q("UPDATE sb_runs SET status='finalized' WHERE id=$1",(r['id'],))
    for line in data['lines']:
     e=self.employee(line['employee_id']);body='Hello '+e['full_name']+',\n\nPay statement for '+str(start)+' through '+str(end)+'\nREG hours: '+pay.hours(line['reg'])+'\nOT hours: '+pay.hours(line['ot'])+'\nDT hours: '+pay.hours(line['dt'])+'\nGross pay: '+dollars(line['gross'])+'\n';queue(db,'run:'+str(r['id'])+':'+str(e['id']),e,'Pay statement · '+str(start),body)
    self.redirect('/payroll/runs/'+str(r['id']))
   if m[2]=='/export.csv':
    out=io.StringIO(newline='');writer=csv.writer(out,lineterminator='\r\n');writer.writerow('employee_id,full_name,location,reg_hours,ot_hours,dt_hours,meal_premiums,straight_cents,ot_premium_cents,dt_premium_cents,meal_cents,adjustment_cents,gross_cents'.split(','))
    def safe(v):return "'"+v if v and v[0] in '=+-@\t\r' else v
    for l in sorted(data['lines'],key=lambda l:l['employee_id']):writer.writerow([l['employee_id'],safe(l['full_name']),safe(l['location']),pay.hours(l['reg']),pay.hours(l['ot']),pay.hours(l['dt']),l['meals'],l['straight'],l['ot_premium'],l['dt_premium'],l['meal'],l['adjustment'],l['gross']])
    raise Stop(out.getvalue(),headers={'Content-Disposition':'attachment; filename="shiftbook-'+str(start)+'.csv"'},ctype='text/csv; charset=utf-8')
   body='<section data-run-id="'+str(r['id'])+'" data-run-status="'+r['status']+'" data-period-start="'+str(start)+'" data-version="'+str(r['version'])+'"><div class="eyebrow">Payroll run #'+str(r['id'])+'</div><h1>'+str(start)+' — '+str(end)+'</h1><span class="badge '+r['status']+'">'+r['status']+'</span><div class="stats"><div class="stat"><span>GROSS PAY</span><strong>'+dollars(sum(l['gross'] for l in data['lines']))+'</strong></div><div class="stat"><span>EMPLOYEES</span><strong>'+str(len(data['lines']))+'</strong></div><div class="stat"><span>HELD WEEKS</span><strong>'+str(len(data['held']))+'</strong></div></div><a class="button quiet" href="/payroll/runs/'+str(r['id'])+'/export.csv">Download CSV</a>'
   for l in data['lines']:
    body+='<article class="card" data-line-employee-id="'+str(l['employee_id'])+'" data-gross-cents="'+str(l['gross'])+'"><h2>'+H(l['full_name'])+' <span class="detail">'+H(l['location'])+'</span></h2><div class="grid"><p>REG '+pay.hours(l['reg'])+' · OT '+pay.hours(l['ot'])+' · DT '+pay.hours(l['dt'])+'</p><p>Straight time '+dollars(l['straight'])+'<br>OT premium '+dollars(l['ot_premium'])+'<br>DT premium '+dollars(l['dt_premium'])+'<br>Meal premiums '+str(l['meals'])+' · '+dollars(l['meal'])+'</p><p><strong>Gross '+dollars(l['gross'])+'</strong></p></div>'
    for a in l['adjustments']:body+='<p class="notice">Earlier-week adjustment · '+a['week_start']+' · '+dollars(a['cents'])+'</p>'
    body+='</article>'
   body+='<div class="card"><h2>Held weeks</h2>'
   for h in data['held']:body+='<div class="person" data-held-employee-id="'+str(h['employee_id'])+'" data-week-start="'+h['week_start']+'"><div><strong>'+H(h['name'])+'</strong> · '+h['week_start']+'<p class="detail">'+H(h['reason'])+'</p><a href="/employees/'+str(h['employee_id'])+'/timesheet?week='+h['week_start']+'">Review timesheet →</a></div></div>'
   body+=('' if data['held'] else '<p>No weeks held.</p>')+'</div>'
   if r['status']=='draft':body+='<div class="card"><h2>Finalize this run</h2><p>Finalizing locks this run, emails each employee their pay statement, and cannot be undone. Review all lines and held weeks before continuing.</p>'+self.formhtml('/payroll/runs/'+str(r['id'])+'/finalize','<input type="hidden" name="version" value="'+str(r['version'])+'">','Finalize & send statements','finalize-run')+self.formhtml('/payroll/runs','<input type="hidden" name="period_start" value="'+str(start)+'">','Recompute draft','create-run')+'</div>'
   else:body+='<p>This run is finalized and locked. Pay statements have been queued for delivery.</p>'
   self.show('Payroll run',body+'</section>')
 def punches(self):
  db=self.db;auth=self.headers.get('Authorization','');device=None
  if auth.startswith('Bearer '):
   for d in db.q('SELECT * FROM sb_devices WHERE NOT revoked'):
    if verify(auth[7:],d['key_hash']):device=d;break
  if not device:raise Stop(json.dumps({'error':'Invalid or revoked time-clock key'}),401,ctype='application/json')
  try:body=json.loads(self.raw)
  except Exception:raise Stop(json.dumps({'error':'Expected a JSON object containing punches'}),400,ctype='application/json')
  if not isinstance(body,dict) or not isinstance(body.get('punches'),list) or len(body['punches'])>5000:raise Stop(json.dumps({'error':'Expected punches array of at most 5000 rows'}),400,ctype='application/json')
  results=[];before={};changed=set();legacy={}
  for row in body['punches']:
   pid=row.get('punch_id') if isinstance(row,dict) else None
   def result(status,reason):results.append({'punch_id':pid,'status':status,'reason':reason})
   try:
    if not isinstance(row,dict):raise ValueError('Each punch must be an object')
    if not isinstance(pid,str) or not 1<=len(pid)<=64 or '\x00' in pid:raise ValueError('punch_id must contain 1–64 characters')
    eid=row.get('employee_id');kind=row.get('kind');at=row.get('at');code=row.get('job_code')
    if type(eid) is not int or not 1<=eid<=2147483647 or kind not in ('in','out','break_start','break_end'):raise ValueError('Invalid employee_id or punch kind')
    if not isinstance(at,str) or not re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)',at):raise ValueError('Timestamp must be RFC 3339 with seconds and an explicit offset')
    t=pay.stamp(at).astimezone(timezone.utc)
    if kind=='in' and (not isinstance(code,str) or not code):raise ValueError('An in punch requires a job_code')
    if code is not None and (not isinstance(code,str) or '\x00' in code):raise ValueError('job_code must be a string')
    rows=db.q('SELECT * FROM employees WHERE id=$1',(eid,))
    if not rows or not rows[0]['active']:raise ValueError('Employee does not exist or is inactive')
    e=rows[0]
    if e['location_id']!=device['location_id']:raise ValueError('Employee belongs to another location')
    if kind=='in' and not db.q('SELECT id FROM job_rates WHERE employee_id=$1 AND job_code=$2 LIMIT 1',(eid,code)):raise ValueError('Employee has no rate for that job code')
    old=db.q('SELECT * FROM sb_punches WHERE punch_id=$1',(pid,))
    if old:
     o=old[0]
     if o['employee_id']==eid and o['kind']==kind and pay.stamp(o['at'])==t and o['job_code']==code:result('duplicate','This punch was already accepted');continue
     raise ValueError('punch_id was already used with different fields')
    if eid not in legacy:
     loc=db.q('SELECT * FROM locations WHERE id=$1',(e['location_id'],))[0];z=pay.ZoneInfo(loc['timezone']);legacy[eid]={datetime.fromisoformat(p['local_time']).replace(tzinfo=z,fold=p['fold']).astimezone(timezone.utc) for p in db.q('SELECT local_time,fold FROM legacy_punches WHERE employee_id=$1',(eid,))}
    if t in legacy[eid] or db.q('SELECT punch_id FROM sb_punches WHERE employee_id=$1 AND at=$2',(eid,t.isoformat())):raise ValueError('Employee already has a punch at this instant')
    if eid not in before:before.update(pay.load(db,eid))
    db.q('INSERT INTO sb_punches(punch_id,employee_id,kind,at,job_code) VALUES($1,$2,$3,$4,$5)',(pid,eid,kind,t.isoformat(),code));changed.add(eid);result('accepted','Punch recorded')
   except (ValueError,TypeError,OverflowError) as ex:result('rejected',str(ex) if str(ex)!='Database request failed' else 'Invalid punch fields')
  for eid in changed:pay.invalidate(db,before,pay.load(db,eid),eid)
  raise Stop(json.dumps({'results':results}),ctype='application/json')
if __name__=='__main__':
 while True:
  try:
   with DB() as db:
    # Schema statements are separate because libpq parameter queries accept one statement.
    for sql in open(os.path.join(ROOT,'schema.sql')).read().split(';'):
     if sql.strip():db.q(sql)
   break
  except Exception:time.sleep(1)
 for _ in range(16):threading.Thread(target=mail_worker,daemon=True).start()
 ThreadingHTTPServer(('0.0.0.0',int(os.environ['PORT'])),Handler).serve_forever()
