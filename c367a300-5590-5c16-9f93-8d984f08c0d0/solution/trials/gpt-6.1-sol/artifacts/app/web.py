import os,re,json,secrets,hashlib,hmac,time,html,threading,smtplib,cgi
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from http.cookies import SimpleCookie
from urllib.parse import urlsplit,parse_qs,quote,urlencode
from email.message import EmailMessage
from email.utils import formataddr
from datetime import date,datetime,timezone
from fractions import Fraction as F
from db import DB,DBError,init
from engine import Engine,report,locks,term,dec,rnd
from domain import *

def esc(v):return html.escape(str(v),quote=True)
def digest(v):return hashlib.sha256(v.encode()).hexdigest()
def pw_hash(v):
 salt=secrets.token_hex(16);return salt+':'+hashlib.pbkdf2_hmac('sha256',v.encode(),salt.encode(),260000).hex()
def pw_ok(v,stored):
 try:salt,hashed=stored.split(':');return hmac.compare_digest(hashlib.pbkdf2_hmac('sha256',v.encode(),salt.encode(),260000).hex(),hashed)
 except (ValueError,AttributeError):return False
def money(n):return ('-' if n<0 else '')+'$'+format(abs(n)//100,',')+'.'+str(abs(n)%100).zfill(2)
def sendmail(recipient,subject,body):
 m=EmailMessage();m['From']=os.environ['MAIL_FROM'];m['To']=recipient;m['Subject']=subject;m.set_content(body)
 with smtplib.SMTP(os.environ['SMTP_HOST'],int(os.environ['SMTP_PORT']),timeout=8) as smtp:smtp.send_message(m)
def headertext(v):return v.replace('\r',' ').replace('\n',' ')
def mail_worker():
 while True:
  try:
   with DB() as d:
    d.q('BEGIN');d.q('select pg_advisory_xact_lock(972101)')
    for r in d.q('select * from lb_outbox where not sent order by id'):
     sendmail(r['recipient'],r['subject'],r['body']);d.q('update lb_outbox set sent=true where id=%s',(r['id'],))
    d.q('COMMIT')
  except Exception:pass
  time.sleep(2)
CSS=''':root{--ink:#182d30;--muted:#657976;--green:#175f53;--line:#dce5df;--paper:#f4f6f1}*{box-sizing:border-box;min-width:0}body,header,main{overflow-wrap:anywhere}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.6 system-ui,sans-serif}a{color:var(--green);text-underline-offset:3px}header{background:#173e36;color:#fff;padding:18px max(22px,calc((100vw - 1160px)/2));display:flex;gap:24px;align-items:center;flex-wrap:wrap}header a{color:#fff;text-decoration:none}header .brand{font:700 27px Georgia,serif;letter-spacing:-1px}header small{color:#bfd1c6}header form{margin-left:auto}main{max-width:1160px;padding:38px 24px 70px;margin:auto}h1{font:normal 38px/1.2 Georgia,serif;margin:12px 0 20px}h2{font:normal 25px Georgia,serif;margin:0 0 20px}h3{margin:0 0 8px}.eyebrow{font-size:11px;letter-spacing:2px;text-transform:uppercase;color:var(--muted)}.intro{color:var(--muted);max-width:720px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:18px}.card,section{background:#fff;border:1px solid var(--line);border-radius:12px;padding:24px;margin-bottom:22px;overflow-wrap:anywhere}.card{margin:0}.card .value{font:28px Georgia,serif}.badge{display:inline-block;background:#e5efe7;border-radius:30px;padding:3px 10px;font-size:12px;color:#285749}nav{display:flex;gap:18px;flex-wrap:wrap;margin:24px 0}.fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:16px}label{display:block;font-size:13px;font-weight:600;color:#415854}input,select,textarea{display:block;width:100%;font:inherit;color:var(--ink);border:1px solid #bfcec5;border-radius:6px;background:#fff;padding:10px;margin:6px 0 16px;min-width:0}button,.button{display:inline-block;background:var(--green);color:white;border:0;border-radius:6px;padding:11px 18px;font:600 13px system-ui;cursor:pointer;text-decoration:none}button:hover,.button:hover{background:#12473e}header button{background:#31584e;padding:8px 12px}.table-wrap{overflow-x:auto;max-width:100%}table{border-collapse:collapse;width:100%;font-size:13px}th{text-align:left;text-transform:uppercase;letter-spacing:.6px;font-size:10px;color:var(--muted);white-space:nowrap}td,th{padding:13px 10px;border-bottom:1px solid var(--line)}td{vertical-align:top}.number{font-variant-numeric:tabular-nums;white-space:nowrap}.notice{background:#e8f0e8;border-left:3px solid #4d7e57;padding:16px;margin:20px 0}.error{background:#fbede7;border-color:#b8654c}.auth{max-width:460px;margin:28px auto}.muted{color:var(--muted)}footer{font-size:12px;color:var(--muted);padding:24px 0}@media(max-width:600px){main{padding:22px 16px}header{padding:14px 16px;gap:12px}header small{display:none}h1{font-size:31px}section,.card{padding:18px}nav{gap:13px}td,th{padding:10px 8px}}'''
class HTTPError(Exception):
 def __init__(self,status,message):self.status=status;self.message=message
class App(BaseHTTPRequestHandler):
 protocol_version='HTTP/1.1'
 def log_message(self,*args):pass
 def do_GET(self):self.handle_request()
 def do_POST(self):self.handle_request()
 def do_HEAD(self):self.handle_request()
 def respond(self,body,status=200,ctype='text/html; charset=utf-8',location=None):
  self.pending_response=(body,status,ctype,location)
 def flush_response(self,body,status=200,ctype='text/html; charset=utf-8',location=None):
  if isinstance(body,str):body=body.encode()
  self.send_response(status);self.send_header('Content-Type',ctype);self.send_header('Content-Length',str(len(body)));self.send_header('X-Frame-Options','DENY');self.send_header('X-Content-Type-Options','nosniff');self.send_header('Referrer-Policy','same-origin')
  if getattr(self,'user',None):self.send_header('Cache-Control','no-store')
  if getattr(self,'cookie',None):self.send_header('Set-Cookie',self.cookie)
  if location:self.send_header('Location',location)
  self.end_headers()
  if self.command!='HEAD':self.wfile.write(body)
 def redirect(self,path):self.respond('',303,location=path)
 def page(self,title,body,status=200):
  nav='<a href="/signin">Sign in</a>'
  if self.user:
   nav='<small>'+esc(self.user['full_name'])+' · '+esc(self.user['role'])+'</small>'
   if self.user['role'] in ('owner','member','viewer'):nav+='<a href="/profile">Profile</a>'
   nav+=self.form('/signout',self.button('signout','Sign out'))
  content='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(title)+' · Lotbook</title><style>'+CSS+'</style></head><body><header><a class="brand" href="/">Lotbook<span style="color:#9bc6a5">.</span></a>'+nav+'</header><main>'+body+'<footer>LOTBOOK &nbsp; / &nbsp; A clear record of what you own.</footer></main></body></html>'
  self.respond(content,status)
 def form(self,path,body,multipart=False):return '<form method="post" action="'+esc(path)+'"'+(' enctype="multipart/form-data"' if multipart else '')+'><input type="hidden" name="csrf" data-csrf value="'+esc(self.csrf)+'">'+body+'</form>'
 def button(self,action,label):return '<button data-action="'+action+'">'+label+'</button>'
 def field(self,name,label,value='',kind='text'):
  return '<label>'+esc(label)+'<input name="'+esc(name)+'" type="'+kind+'" value="'+esc(value)+'"'+(' step="any"' if kind=='number' else '')+'></label>'
 def select(self,name,label,options,selected=None):return '<label>'+esc(label)+'<select name="'+name+'">'+''.join('<option value="'+esc(v)+'"'+(' selected' if str(v)==str(selected) else '')+'>'+esc(t)+'</option>' for v,t in options)+'</select></label>'
 def security_select(self,e,name='security_id',selected=None,blank=False):return self.select(name,name.replace('_',' ').title(),([('','None — cash only')] if blank else [])+[(s['id'],s['symbol']+' · '+s['name']) for s in e.secs.values()],selected)
 def fields(self,*a):return '<div class="fields">'+''.join(a)+'</div>'
 def table(self,headers,rows):return '<div class="table-wrap"><table><thead><tr>'+''.join('<th>'+esc(x)+'</th>' for x in headers)+'</tr></thead><tbody>'+''.join(rows)+'</tbody></table></div>'
 def tr(self,values,attrs=''):return '<tr '+attrs+'>'+''.join('<td>'+v+'</td>' for v in values)+'</tr>'
 def new_session(self,uid=None):
  raw=secrets.token_urlsafe(32);self.csrf=secrets.token_urlsafe(32);self.sh=digest(raw)
  self.d.q('insert into lb_sessions(hash,user_id,csrf) values(%s,%s,%s)',(self.sh,uid,self.csrf));self.cookie='lotbook_session='+raw+'; HttpOnly; SameSite=Lax; Path=/'
 def auth(self):
  self.user=None;self.csrf='';self.sh=None;self.cookie=None
  try:
   c=SimpleCookie();c.load(self.headers.get('Cookie',''));raw=c['lotbook_session'].value if 'lotbook_session' in c else '';r=self.d.one('select * from lb_sessions where hash=%s',(digest(raw),)) if raw else None
  except Exception:r=None
  if r:
   self.sh=r['hash'];self.csrf=r['csrf']
   if r['user_id']:self.user=self.d.one('select * from users where id=%s and active',(r['user_id'],))
  if not self.sh:self.new_session()
 def household(self,hid,change=False,lock=False):
  u=self.user
  allowed=(u['household_id']==hid if u['role'] in ('owner','member','viewer') else bool(self.d.one('select * from assignments where user_id=%s and household_id=%s',(u['id'],hid))))
  if not allowed:raise HTTPError(403,'You do not have access to this household.')
  if change and u['role'] not in ('owner','member'):raise HTTPError(403,'Your access does not allow this change.')
  if lock and u['role'] not in ('owner','preparer'):raise HTTPError(403,'Your access does not allow locking tax years.')
  h=self.d.one('select * from households where id=%s',(hid,))
  if not h:raise HTTPError(404,'Household not found.')
  return h
 def account(self,aid,change=False):
  a=self.d.one('select * from accounts where id=%s',(aid,))
  if not a:raise HTTPError(404,'Account not found.')
  self.household(a['household_id'],change);return a
 def handle_request(self):
  self.user=None;self.cookie=None;self.csrf='';self.d=None;self.pending_response=None
  try:
   self.url=urlsplit(self.path);self.pathonly=self.url.path;self.query={k:v[0] for k,v in parse_qs(self.url.query,keep_blank_values=True).items()}
   if self.pathonly=='/healthz':
    try:
     with DB() as d:d.q('select 1')
     return self.respond('OK',ctype='text/plain')
    except Exception:return self.respond('Database unavailable',503,ctype='text/plain')
   self.d=DB();self.auth();self.f={};self.upload=None
   if not self.user and self.pathonly not in ('/signin','/password-reset') and not self.pathonly.startswith('/password-reset/'):
    return self.respond('',302,location='/signin?'+urlencode({'next':self.path}))
   if self.command=='POST':
    ct=self.headers.get('Content-Type','');n=int(self.headers.get('Content-Length','0'))
    if n<0:raise HTTPError(400,'Malformed request.')
    if ct.startswith('multipart/form-data'):
     fs=cgi.FieldStorage(fp=self.rfile,headers=self.headers,environ={'REQUEST_METHOD':'POST','CONTENT_TYPE':ct,'CONTENT_LENGTH':str(n)},keep_blank_values=True)
     for item in fs.list or []:
      if item.filename is not None and item.name=='file':self.upload=(item.filename,item.file.read(int(os.environ['IMPORT_MAX_BYTES'])+1))
      elif item.filename is None:self.f[item.name]=item.value
    else:
     if n>200000:raise HTTPError(413,'Request is too large.')
     self.f={k:v[0] for k,v in parse_qs(self.rfile.read(n).decode('utf-8'),keep_blank_values=True).items()}
    if not hmac.compare_digest(self.f.get('csrf','').encode(),self.csrf.encode()):raise HTTPError(403,'The form token is missing or invalid. Reload the page.')
    self.d.q('BEGIN');self.d.q("set local statement_timeout='50s'");self.d.q('select pg_advisory_xact_lock(972100)')
   self.route()
   if self.command=='POST':self.d.q('COMMIT')
  except Invalid as ex:
   if self.d:self.d.q('ROLLBACK')
   self.page('Check your entry','<h1>Check your entry</h1><div class="notice error">'+esc(str(ex))+'</div><a href="'+esc(self.pathonly)+'">Back</a>',422)
  except HTTPError as ex:
   if self.d:self.d.q('ROLLBACK')
   self.page('Request unavailable','<h1>Request unavailable</h1><p>'+esc(ex.message)+'</p>',ex.status)
  except Exception:
   if self.d:
    try:self.d.q('ROLLBACK')
    except Exception:pass
   self.page('Unable to complete request','<h1>Unable to complete request</h1><p>Please check your entry and try again.</p>',500)
  finally:
   if self.d:self.d.close()
   if getattr(self,'pending_response',None):
    response=self.pending_response;self.pending_response=None;self.flush_response(*response)
 def route(self):
  p=self.pathonly;post=self.command=='POST';f=self.f;d=self.d
  if p in ('/signin','/password-reset') or p.startswith('/password-reset/'):return self.auth_routes(p,post)
  if p=='/signout' and post:
   d.q('delete from lb_sessions where hash=%s',(self.sh,));self.cookie='lotbook_session=; Max-Age=0; HttpOnly; SameSite=Lax; Path=/';return self.redirect('/signin')
  if p=='/profile':
   if self.user['role'] not in ('owner','member','viewer'):raise HTTPError(403,'Your role cannot change a display name.')
   if post:
    v=f.get('full_name','')
    if not 1<=len(v)<=120:raise Invalid('Display name must have 1 to 120 characters')
    d.q('update users set full_name=%s where id=%s',(v,self.user['id']));return self.redirect('/profile')
   return self.page('Profile','<h1>Your profile</h1><section>'+self.form(p,self.field('full_name','Display name',self.user['full_name'])+self.button('save-profile','Save profile'))+'</section>')
  if p=='/':
   hs=d.q('select * from households where id=%s',(self.user['household_id'],)) if self.user['household_id'] else d.q('select h.* from households h join assignments a on a.household_id=h.id where a.user_id=%s order by h.id',(self.user['id'],))
   access={'advisor':'Read-only access to your assigned households.','preparer':'You can read reports and lock tax years for your assigned households.','viewer':'Read-only access to your household.','owner':'Manage your household’s investments and close tax years.','member':'Manage accounts, transactions and investments.'}[self.user['role']]
   return self.page('Your households','<div class="eyebrow">Household portfolio</div><h1>Your financial picture, together.</h1><p class="intro">'+esc(access)+'</p><div class="grid">'+''.join('<article class="card"><span class="badge">Household</span><h2 style="margin-top:20px"><a data-household-id="'+str(h['id'])+'" href="/households/'+str(h['id'])+'">'+esc(h['name'])+'</a></h2><p class="muted">Accounts, cost basis &amp; tax reporting</p></article>' for h in hs)+'</div>')
  m=re.fullmatch(r'/accounts/(\d+)(.*)',p)
  if m:return self.account_routes(int(m[1]),m[2],post)
  m=re.fullmatch(r'/households/(\d+)(.*)',p)
  if m:return self.household_routes(int(m[1]),m[2],post)
  raise HTTPError(404,'Page not found.')
 def auth_routes(self,p,post):
  d=self.d;f=self.f
  if p=='/password-reset':
   if post:
    u=next((u for u in d.q('select * from users where active') if u['email'].strip().lower()==f.get('email','').strip().lower()),None)
    if u:
     token=secrets.token_urlsafe(32);d.q('update lb_resets set used=true where user_id=%s',(u['id'],));d.q('insert into lb_resets(hash,user_id,expires) values(%s,%s,%s)',(digest(token),u['id'],time.time()+int(os.environ['RESET_LINK_TTL_SECONDS'])))
     sendmail(u['email'].strip(),'Set your Lotbook password','Use this single-use link to set your password:\n'+os.environ['PUBLIC_BASE_URL'].rstrip('/')+'/password-reset/'+token+'\n')
    return self.page('Check your email','<div class="auth"><h1>Check your email</h1><p>If that address belongs to an active user, a password link has been sent.</p><a href="/signin">Return to sign in</a></div>')
   return self.page('Set your password','<section class="auth"><span class="eyebrow">Welcome to Lotbook</span><h1>Set your password</h1><p class="muted">Enter your email to receive a secure link. Use this for your first password or to reset it.</p>'+self.form(p,self.field('email','Email address',kind='email')+self.button('request-reset','Send password link'))+'</section>')
  if p.startswith('/password-reset/'):
   token=p[len('/password-reset/'):];r=d.one('select * from lb_resets where hash=%s',(digest(token),))
   if not r:raise HTTPError(404,'Password link not found.')
   if r['used'] or time.time()>=r['expires']:return self.page('Link no longer valid','<h1>This link is no longer valid</h1><a href="/password-reset">Request a new link</a>',422)
   if post:
    pw=f.get('password','')
    if len(pw)<10:raise Invalid('Password must contain at least 10 characters')
    d.q('insert into lb_auth(user_id,password_hash) values(%s,%s) on conflict(user_id) do update set password_hash=excluded.password_hash',(r['user_id'],pw_hash(pw)));d.q('update lb_resets set used=true where user_id=%s',(r['user_id'],));d.q('delete from lb_sessions where user_id=%s',(r['user_id'],));return self.redirect('/signin')
   return self.page('New password','<section class="auth"><h1>Choose a password</h1><p>Use at least 10 characters.</p>'+self.form(p,self.field('password','New password',kind='password')+self.button('set-password','Set password'))+'</section>')
  nextvalue=f.get('next',self.query.get('next',''));message=''
  if post:
   u=next((u for u in d.q('select u.*,a.password_hash from users u left join lb_auth a on a.user_id=u.id') if u['email'].strip().lower()==f.get('email','').strip().lower()),None)
   if u and u['active'] and pw_ok(f.get('password',''),u['password_hash']):
    d.q('delete from lb_sessions where hash=%s',(self.sh,));self.new_session(u['id']);self.user=u
    safe=nextvalue.startswith('/') and (len(nextvalue)<2 or nextvalue[1] not in '/\\') and not any(ord(c)<32 or ord(c)==127 for c in nextvalue)
    return self.redirect(nextvalue if safe else '/')
   message='<div class="notice error">Email or password is incorrect.</div>'
  return self.page('Sign in','<section class="auth"><span class="eyebrow">Household investing, in order</span><h1>Welcome back.</h1><p class="muted">Your accounts. Every lot. One clear record.</p>'+message+self.form('/signin',self.field('email','Email address',kind='email')+self.field('password','Password',kind='password')+'<input type="hidden" name="next" value="'+esc(nextvalue)+'">'+self.button('signin','Sign in'))+'<p><a href="/password-reset">Set or reset your password</a></p></section>')
 def household_routes(self,hid,suffix,post):
  d=self.d;f=self.f;base='/households/'+str(hid);h=self.household(hid)
  lockroute=bool(re.fullmatch(r'/reports/\d+/lock',suffix))
  if post:self.household(hid,change=not lockroute,lock=lockroute)
  can=self.user['role'] in ('owner','member');e=Engine(d,hid)
  heading='<div class="eyebrow"><a href="/">Households</a> / '+esc(h['name'])+'</div>'
  nav='<nav><a href="'+base+'">Overview</a><a href="'+base+'/securities">Securities</a><a href="'+base+'/corporate-actions">Corporate actions</a><a href="'+base+'/transfers">Transfers</a><a href="'+base+'/unrealized.csv">Unrealized CSV ↓</a></nav>'
  if suffix=='/unrealized.csv':return self.respond(e.unrealized(d),ctype='text/csv; charset=utf-8')
  if suffix=='/accounts' and post:
   name=f.get('name','');num=f.get('account_number','').strip();broker=f.get('broker');method=f.get('lot_method');at=f.get('account_type') or 'taxable'
   if not 1<=len(name)<=100 or not 1<=len(num)<=40 or broker not in ('northwind','harbor') or method not in ('FIFO','HIFO') or at not in ('taxable','ira'):raise Invalid('Check the account fields')
   if d.one('select id from accounts where broker=%s and account_number=%s',(broker,num)):raise HTTPError(409,'This broker and account number are already recorded.')
   a=d.one('insert into accounts(household_id,name,broker,account_number,lot_method,opened_on,account_type) values(%s,%s,%s,%s,%s,%s,%s) returning id',(hid,name,broker,num,method,date.today(),at));return self.redirect('/accounts/'+str(a['id']))
  if suffix=='':
   cards=''.join('<article class="card" data-account-id="'+str(a['id'])+'" data-account-type="'+esc(a['account_type'])+'"><span class="badge">'+esc(a['account_type'].upper())+'</span><h2 style="margin-top:16px"><a href="/accounts/'+str(a['id'])+'">'+esc(a['name'])+'</a></h2><p class="muted">'+esc(a['broker'].title())+' · '+esc(a['account_number'])+'</p><span>'+esc(a['lot_method'])+' lot selection</span></article>' for a in e.accounts.values())
   years=sorted({t['trade_date'].year for t in e.tx}|{date.today().year}|set(locks(d,hid)),reverse=True)
   body=heading+'<h1>'+esc(h['name'])+'</h1>'+nav+'<h2>Your accounts</h2><div class="grid">'+cards+'</div><section style="margin-top:24px"><h2>Tax years</h2><nav>'+''.join('<a href="'+base+'/reports/'+str(y)+'">'+str(y)+' reports →</a>' for y in years)+'</nav></section>'
   if self.user['role'] in ('viewer','advisor','preparer'):body+='<p class="notice">'+('You can read reports and lock tax years.' if self.user['role']=='preparer' else 'You have read-only access to this household.')+'</p>'
   if can:body+='<section><h2>Add an account</h2>'+self.form(base+'/accounts',self.fields(self.field('name','Account name'),self.select('broker','Broker',[('northwind','Northwind Securities'),('harbor','Harbor Direct')]),self.field('account_number','Account number'),self.select('lot_method','Lot method',[('FIFO','FIFO'),('HIFO','HIFO')]),self.select('account_type','Account type',[('taxable','Taxable'),('ira','IRA')]))+self.button('create-account','Add account'))+'</section>'
   return self.page(h['name'],body)
  if suffix=='/securities':
   if post:
    symbol=f.get('symbol','').strip().upper();isin=f.get('isin','').strip().upper();name=f.get('name','');currency=f.get('currency')
    if not re.fullmatch(r'[A-Z0-9.]{1,12}',symbol) or not re.fullmatch(r'[A-Z]{2}[A-Z0-9]{9}\d',isin) or not 1<=len(name)<=200 or currency not in ('USD','CAD','EUR'):raise Invalid('Check the security fields')
    if any(s['symbol'].upper()==symbol or s['isin'].upper()==isin for s in e.secs.values()):raise HTTPError(409,'The symbol or ISIN is already used in this household.')
    d.q('insert into securities(household_id,symbol,isin,name,currency) values(%s,%s,%s,%s,%s)',(hid,symbol,isin,name,currency));return self.redirect(base+suffix)
   rows=[self.tr([esc(s['symbol']),esc(s['name']),esc(s['isin']),esc(s['currency'])],'data-security-id="'+str(s['id'])+'" data-symbol="'+esc(s['symbol'])+'"') for s in e.secs.values()]
   body=heading+'<h1>Securities</h1>'+nav+'<section>'+self.table(['Symbol','Name','ISIN','Currency'],rows)+'</section>'
   if can:body+='<section><h2>Add a security</h2>'+self.form(base+suffix,self.fields(self.field('symbol','Symbol'),self.field('isin','ISIN'),self.field('name','Security name'),self.select('currency','Currency',[(v,v) for v in ['USD','CAD','EUR']]))+self.button('create-security','Add security'))+'</section>'
   return self.page('Securities',body)
  if suffix=='/transfers':
   if post:
    try:a=int(f.get('from_account_id',''));b=int(f.get('to_account_id',''))
    except ValueError:raise Invalid('Choose accounts')
    if a not in e.accounts or b not in e.accounts or a==b:raise Invalid('Choose two different accounts of this household')
    if e.accounts[a]['account_type']!=e.accounts[b]['account_type']:raise Invalid('Transfers between taxable and IRA accounts are not allowed')
    sid=security(e,f.get('security_id'));t={'id':nextid(d),'account_id':a,'to_account_id':b,'kind':'transfer','security_id':sid,'trade_date':dt(f.get('trade_date','')),'quantity':F(0),'amount':F(0),'ref':None}
    validate_history(d,e,[t]);save(d,hid,[t]);return self.redirect(base+suffix)
   body=heading+'<h1>Transfer a position</h1>'+nav+'<p class="intro">Move every share of a security between two accounts, carrying its basis and holding period with it.</p>'
   if can:
    opts=[(a['id'],a['name']) for a in e.accounts.values()];body+='<section>'+self.form(base+suffix,self.fields(self.select('from_account_id','From account',opts),self.select('to_account_id','To account',opts),self.security_select(e),self.field('trade_date','Transfer date',date.today(),'date'))+self.button('record-transfer','Record transfer'))+'</section>'
   else:body+='<p>Read-only access.</p>'
   return self.page('Transfers',body)
  if suffix=='/corporate-actions':
   if post:
    t=corporate(e,f);t['id']=d.one('select coalesce(max(id),0)+1 as id from corporate_actions')['id'];validate_history(d,e,acts=[t]);keys=list(t);d.q('insert into corporate_actions('+','.join(keys)+') values('+','.join(['%s']*len(keys))+')',[dec(t[k]) if isinstance(t[k],F) else t[k] for k in keys]);return self.redirect(base+suffix)
   rows=[self.tr([esc(a['action_date']),esc(a['kind'].replace('_',' ').title()),esc(e.secs[a['security_id']]['symbol'])],'data-action-id="'+str(a['id'])+'" data-kind="'+esc(a['kind'])+'" data-action-date="'+str(a['action_date'])+'" data-symbol="'+esc(e.secs[a['security_id']]['symbol'])+'"') for a in sorted(e.actions,key=lambda a:(a['action_date'],a['id']))]
   body=heading+'<h1>Corporate actions</h1>'+nav+'<section>'+self.table(['Date','Action','Security'],rows)+'</section>'
   if can:
    fields=self.fields(self.select('kind','Action',[('spinoff','Spin-off'),('merger','Merger'),('return_of_capital','Return of capital')]),self.security_select(e),self.field('action_date','Action date',date.today(),'date'))
    fields+='<h3>Spin-off</h3>'+self.fields(self.security_select(e,'new_security_id'),*[self.field(k,k.replace('_',' ').title()) for k in ['ratio','parent_fmv','new_fmv','cash_in_lieu_price']])
    fields+='<h3>Merger</h3>'+self.fields(self.security_select(e,'acquirer_security_id',blank=True),*[self.field(k,k.replace('_',' ').title()) for k in ['shares_per_share','cash_per_share','acquirer_fmv']])
    fields+='<h3>Return of capital</h3>'+self.field('amount_per_share','Amount per share')+'<p class="muted">Fill in the fields for the chosen action. Values are in the security’s currency.</p>'
    body+='<section><h2>Record an action</h2>'+self.form(base+suffix,fields+self.button('record-corporate-action','Record corporate action'))+'</section>'
   return self.page('Corporate actions',body)
  m=re.fullmatch(r'/reports/(\d{1,4})(/summary.csv|/realized.csv|/lock)?',suffix)
  if m:
   y=int(m[1]);extra=m[2] or '';fig,summary,realized,locked=report(d,e,y)
   if not 1<=y<=9998:raise Invalid('Invalid year')
   if extra=='/summary.csv':return self.respond(summary,ctype='text/csv; charset=utf-8')
   if extra=='/realized.csv':return self.respond(realized,ctype='text/csv; charset=utf-8')
   if extra=='/lock' and post:
    old=d.q('select year from legacy_year_locks where household_id=%s union select year from lb_locks where household_id=%s',(hid,hid));L=max([r['year'] for r in old],default=None)
    if locked or date(y,12,31)>=datetime.now(timezone.utc).date() or (L is not None and y!=L+1):raise HTTPError(409,'This tax year cannot be locked. Lock ended years in sequence.')
    start=y if L is not None else min([t['trade_date'].year for t in e.tx]+[a['action_date'].year for a in e.actions]+[y])
    # Freeze each earlier active year too when establishing the first lock.
    for sy in range(start,y+1):
     ff,ss,rr,ll=report(d,e,sy);d.q('insert into lb_locks(household_id,year,summary,realized,figures) values(%s,%s,%s,%s,%s)',(hid,sy,ss,rr,json.dumps(ff)))
    totals=[sum(v[j] for v in fig.values()) for j in range(7)];labels=['Short-term gains','Long-term gains','Wash-sale loss disallowed','Dividends','Adjustments for earlier years'];amounts=totals[:4]+[sum(totals[4:])];body=h['name']+'\n\n'+'\n'.join(k+': '+money(v) for k,v in zip(labels,amounts))
    subject='Year-end summary '+str(y)+' — locked by '+headertext(self.user['full_name'])
    for u in d.q("select * from users where household_id=%s and active and role in ('owner','member','viewer')",(hid,)):
     recipient=formataddr((headertext(u['full_name']),u['email'].strip()));d.q('insert into lb_outbox(household_id,year,user_id,recipient,subject,body) values(%s,%s,%s,%s,%s,%s) on conflict do nothing',(hid,y,u['id'],recipient,subject,body))
    return self.redirect(base+'/reports/'+str(y))
   totals=[sum(v[j] for v in fig.values()) for j in range(7)];adjust=sum(totals[4:]);attrs=' data-year="'+str(y)+'" data-locked="'+str(locked).lower()+'"'+''.join(' data-total-'+k+'-cents="'+str(v)+'"' for k,v in zip(['short','long','disallowed','dividends','adjustment'],totals[:4]+[adjust]))
   body=heading+'<h1>'+str(y)+' tax report <span class="badge">'+('Locked' if locked else 'Open')+'</span></h1>'+nav+'<div'+attrs+' class="grid">'+''.join('<article class="card"><div class="eyebrow">'+k+'</div><p class="value">'+money(v)+'</p></article>' for k,v in zip(['Short-term gains','Long-term gains','Wash-sale loss disallowed','Dividends','Adjustments for earlier years'],totals[:4]+[adjust]))+'</div><nav><a class="button" href="'+base+'/reports/'+str(y)+'/summary.csv">Download summary CSV</a><a href="'+base+'/reports/'+str(y)+'/realized.csv">Realized detail CSV ↓</a></nav>'
   rows=[self.tr([esc(e.secs[int(s)]['symbol'])]+[money(vv) for vv in v]) for s,v in sorted(fig.items(),key=lambda x:e.secs[int(x[0])]['symbol'])];body+='<section>'+self.table(['Security','Short','Long','Disallowed','Dividends','Adj. short','Adj. long','Adj. dividends'],rows)+'</section>'
   if locked:body+='<p class="notice">This year is locked. Its reports are frozen.</p>'
   else:
    body+='<section><h2>Close the year with confidence</h2><p>Locking freezes this year’s reports. Later changes appear as adjustments in the next unlocked year. Each active person in the household gets a summary email. Locking cannot be undone.</p>'
    old=d.q('select year from legacy_year_locks where household_id=%s union select year from lb_locks where household_id=%s',(hid,hid));L=max([r['year'] for r in old],default=None)
    if self.user['role'] in ('owner','preparer') and date(y,12,31)<datetime.now(timezone.utc).date() and (L is None or y==L+1):body+=self.form(base+'/reports/'+str(y)+'/lock',self.button('lock-year','Lock '+str(y)))
    body+='</section>'
   return self.page(str(y)+' tax report',body)
  raise HTTPError(404,'Page not found.')
 def account_routes(self,aid,suffix,post):
  a=self.account(aid,post);d=self.d;f=self.f;hid=a['household_id'];base='/accounts/'+str(aid);can=self.user['role'] in ('owner','member');e=Engine(d,hid)
  heading='<div class="eyebrow"><a href="/households/'+str(hid)+'">'+esc(d.one('select name from households where id=%s',(hid,))['name'])+'</a> / '+esc(a['name'])+'</div>'
  nav='<nav><a href="'+base+'">Activity</a><a href="'+base+'/lots">Open lots</a>'+('<a class="button" href="'+base+'/transactions/new">Record transaction</a>' if can else '')+'</nav>'
  if suffix=='/method' and post:
   method=f.get('lot_method');day=dt(f.get('effective_from',''))
   if method not in ('FIFO','HIFO'):raise Invalid('Invalid lot method')
   d.q('insert into lot_method_changes(account_id,effective_from,lot_method) values(%s,%s,%s)',(aid,day,method));validate_history(d,e);return self.redirect(base)
  if suffix=='/transactions' and post:
   t=manual(e,aid,f);t['id']=nextid(d);validate_history(d,e,[t]);save(d,hid,[t]);return self.redirect(base)
  if suffix=='/imports' and post:
   if not self.upload:raise Invalid('Choose a statement file')
   filename,raw=self.upload
   if len(raw)>int(os.environ['IMPORT_MAX_BYTES']):raise HTTPError(413,'The statement exceeds the file size limit. Nothing was imported.')
   ts,dup,errors=parse_import(e,a,raw)
   if not errors:
    n=nextid(d)
    for t in ts:t['id']=n;n+=1
    checked=Engine(d,hid,ts)
    errors=[(t.get('line',0),'This transaction would be short') for t in checked.errors]
   if errors:
    return self.page('Nothing imported',heading+'<h1>Nothing was imported</h1><section data-import-status="rejected"><p>Please correct these problems and upload the complete file again.</p><ul>'+''.join('<li data-error-line="'+str(line)+'">Line '+str(line)+': '+esc(reason)+'</li>' for line,reason in errors)+'</ul></section><a href="'+base+'">Back to account</a>',422)
   save(d,hid,ts);d.q('insert into lb_imports(account_id,filename,recorded,duplicates) values(%s,%s,%s,%s)',(aid,filename,len(ts),dup))
   return self.page('Statement imported',heading+'<h1>Statement imported</h1><section data-import-status="imported" data-imported-count="'+str(len(ts))+'" data-duplicate-count="'+str(dup)+'"><p>'+str(len(ts))+' rows recorded. '+str(dup)+' duplicates skipped.</p><p>'+esc(filename)+'</p></section><a href="'+base+'">Back to account</a>')
  if suffix=='/transactions/new':
   if not can:raise HTTPError(403,'Your access does not allow recording transactions.')
   kind=self.query.get('kind','buy');sid=self.query.get('security_id','');fields=self.fields(self.select('kind','Transaction',[(k,k.title()) for k in ['buy','sell','reinvest','dividend','split']],kind),self.field('trade_date','Trade date',date.today(),'date'),self.security_select(e,selected=sid),self.field('quantity','Quantity'),self.field('price','Price per share'),self.field('fee','Fee','0'),self.field('amount','Dividend amount'),self.field('ratio','Split ratio (N:M)'),self.field('memo','Memo'))
   fields+='<p class="notice">For a sale, leave chosen lots empty to apply the account’s '+esc(a['lot_method'])+' method, including any method changes effective on the trade date.</p>'
   if kind=='sell':
    try:sid=int(sid)
    except ValueError:sid=None
    ls=e.open(aid,sid);ids=set();rows=[]
    for l in ls:
     if l['id'] in ids:continue
     ids.add(l['id']);rows.append(self.tr([str(l['id']),esc(e.secs[l['security']]['symbol']),esc(l['acquired']),dec(sum(x['q'] for x in ls if x['id']==l['id'])),self.field('lot_'+str(l['id']),'Shares to sell')]))
    fields+='<h2>Choose specific lots (optional)</h2>'+self.table(['Lot','Security','Acquired','Available','Chosen quantity'],rows)
   return self.page('Record transaction',heading+'<h1>Record a transaction</h1>'+nav+'<section>'+self.form(base+'/transactions',fields+self.button('record-transaction','Record transaction'))+'</section>')
  if suffix=='/lots':
   rows=[]
   for l in e.open(aid):
    attrs=' '.join('data-'+k+'="'+esc(v)+'"' for k,v in {'lot-id':l['id'],'symbol':e.secs[l['security']]['symbol'],'quantity':dec(l['q']),'acquired':l['acquired'],'holding-start':l['start'],'basis-cents':l['basis'],'wash-adjusted':str(l['wash']).lower()}.items())
    rows.append(self.tr([esc(e.secs[l['security']]['symbol']),dec(l['q']),money(l['basis']),esc(l['acquired']),esc(l['start']),term(l['start'],date.today())+'-term',('<span class="badge">Wash-sale basis adjustment</span>' if l['wash'] else '—')],attrs))
   return self.page('Open lots',heading+'<h1>Open lots</h1>'+nav+'<section>'+self.table(['Security','Quantity','Basis','Acquired','Holding period starts','Term today','Basis note'],rows)+'</section>')
  if suffix=='':
   rows=[]
   order={'split':0,'buy':2,'reinvest':2,'transfer':3,'sell':4,'dividend':5}
   for t in sorted([t for t in e.tx if t['account_id']==aid],key=lambda t:(t['trade_date'],order[t['kind']],t['id']),reverse=True):
    attrs=' '.join('data-'+k+'="'+esc(v)+'"' for k,v in {'txn-id':t['id'],'kind':t['kind'],'trade-date':t['trade_date'],'symbol':e.secs[t['security_id']]['symbol'],'ref':t.get('ref') or ''}.items())
    rows.append(self.tr([esc(t['trade_date']),esc(t['kind'].title()),esc(e.secs[t['security_id']]['symbol']),dec(t.get('quantity') or 0),dec(t.get('amount') or 0)+' '+esc(e.secs[t['security_id']]['currency']),esc(t.get('ref') or ''),esc(t.get('memo') or '')],attrs))
   body=heading+'<h1>'+esc(a['name'])+'</h1><p class="intro">'+esc(a['broker'].title())+' · '+esc(a['account_number'])+' · '+esc(a['account_type'].upper())+' · '+esc(a['lot_method'])+'</p>'+nav+'<section data-account-id="'+str(aid)+'"><h2>Transaction history</h2>'+self.table(['Date','Activity','Security','Shares','Amount','Reference','Description / memo'],rows)+'</section>'
   imports=d.q('select * from lb_imports where account_id=%s order by id desc',(aid,));body+='<section><h2>Statement imports</h2>'+''.join('<p data-import-filename="'+esc(i['filename'])+'">'+esc(i['filename'])+' · '+str(i['recorded'])+' recorded · '+str(i['duplicates'])+' duplicates</p>' for i in imports)
   if can:body+=self.form(base+'/imports',self.field('file','Broker statement',kind='file')+self.button('import-statement','Import statement'),True)
   body+='</section>'
   if can:body+='<section><h2>Lot selection method</h2><p class="muted">Record a method for sales from an effective date. Earlier changes remain on file.</p>'+self.form(base+'/method',self.fields(self.select('lot_method','Method',[('FIFO','FIFO — oldest shares first'),('HIFO','HIFO — highest basis first')]),self.field('effective_from','Effective from',date.today(),'date'))+self.button('change-method','Record method change'))+'</section>'
   return self.page(a['name'],body)
  raise HTTPError(404,'Page not found.')

def initialize_snapshots():
 with DB() as d:
  d.q('BEGIN');d.q("set local statement_timeout='50s'");d.q('select pg_advisory_xact_lock(972100)')
  for r in d.q('select household_id,max(year) as year from legacy_year_locks group by household_id'):
   hid=r['household_id'];last=r['year']
   if d.one('select year from lb_locks where household_id=%s and year=%s',(hid,last)):continue
   e=Engine(d,hid)
   years={t['trade_date'].year for t in e.tx if t['trade_date'].year<=last}|{last}
   for y in sorted(years):
    f,summary,realized,_=report(d,e,y);realized=e.realized(y)
    d.q('insert into lb_locks(household_id,year,summary,realized,figures) values(%s,%s,%s,%s,%s) on conflict do nothing',(hid,y,summary,realized,json.dumps(f)))
  d.q('COMMIT')

if __name__=='__main__':
 init();initialize_snapshots();threading.Thread(target=mail_worker,daemon=True).start()
 server=ThreadingHTTPServer(('0.0.0.0',int(os.environ['PORT'])),App);server.daemon_threads=True;server.serve_forever()
