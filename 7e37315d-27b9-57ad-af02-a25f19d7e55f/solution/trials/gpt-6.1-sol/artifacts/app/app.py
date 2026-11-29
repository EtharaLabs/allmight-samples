import os,json,time,secrets,hashlib,hmac,re,threading,html,urllib.request,urllib.parse,smtplib,io,csv,traceback,base64
from email.message import EmailMessage
from email.utils import formataddr
from datetime import datetime,timezone,timedelta
from zoneinfo import ZoneInfo
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from http.cookies import SimpleCookie
from db import DB,literal
E=os.environ;BASE=E['PUBLIC_BASE_URL'].rstrip('/');LOCK=threading.RLock();UTC=timezone.utc
SECRET=E['TICKET_SIGNING_KEY'].encode()
def now():return int(time.time())
def iso(t):return datetime.fromtimestamp(t,UTC).strftime('%Y-%m-%dT%H:%M:%SZ') if t is not None else ''
def norm(x):return x.strip().lower()
def digest(x):return hashlib.sha256(x.encode()).hexdigest()
def salted(x):
 s=secrets.token_hex(16);return s+':'+hashlib.scrypt(x.encode(),salt=s.encode(),n=16384,r=8,p=1).hex()
def check(x,v):
 try:
  s,h=v.split(':');return hmac.compare_digest(h,hashlib.scrypt(x.encode(),salt=s.encode(),n=16384,r=8,p=1).hex())
 except:return False
def esc(x):return html.escape(str(x),quote=True)
def attrs(**kw):return ' '.join('data-'+k.replace('_','-')+'="'+esc(v)+'"' for k,v in kw.items())
def name(x,maxi=100):
 if not 1<=len(x)<=maxi or any(ord(c)<32 for c in x):raise ValueError('Enter 1 to '+str(maxi)+' characters without control characters.')
 return x
def email(x):
 x=norm(x)
 if not re.fullmatch(r'[^\s@<>\x00-\x1f]+@[^\s@<>\x00-\x1f]+',x):raise ValueError('Enter a valid email address.')
 return x
def integer(x,lo=0,hi=10**9):
 v=int(x)
 if not lo<=v<=hi:raise ValueError('Number is outside the allowed range.')
 return v
def local(t,z):return datetime.fromtimestamp(t,ZoneInfo(z)).strftime('%b %d, %Y · %I:%M %p %Z')
def wall(x,z,fold=0):
 d=datetime.fromisoformat(str(x));d=d.replace(tzinfo=None);a=d.replace(tzinfo=ZoneInfo(z),fold=fold);t=int(a.timestamp())
 if datetime.fromtimestamp(t,ZoneInfo(z)).replace(tzinfo=None)!=d:raise ValueError('This local time does not exist because the clocks change. Choose another time.')
 return t
def money(v):return '${:,.2f}'.format(v/100)
def api(path,data=None,key=None):
 req=urllib.request.Request(E['PAYMENTS_API_URL'].rstrip('/')+path,data=urllib.parse.urlencode(data).encode() if data is not None else None,headers={'Idempotency-Key':key} if key else {})
 with urllib.request.urlopen(req,timeout=3) as r:return json.load(r)
def nid(s):s['seq']+=1;return str(s['seq'])
def cryptbody(text,nonce):
 data=text if isinstance(text,bytes) else text.encode();stream=b''
 for i in range((len(data)+31)//32):stream+=hmac.new(SECRET,b'outbox'+nonce+i.to_bytes(8,'big'),hashlib.sha256).digest()
 return bytes(a^b for a,b in zip(data,stream))
def seal(text):
 nonce=secrets.token_bytes(16);return base64.b64encode(nonce+cryptbody(text,nonce)).decode()
def unseal(text):
 data=base64.b64decode(text);return cryptbody(data[16:],data[:16]).decode()
def mail(s,key,to,nm,sub,body):
 if key not in s['mail']:s['mail'][key]={'to':norm(to),'name':nm,'subject':sub,'body_encrypted':seal(body),'sent':False}
def tokenlink(s,kind,uid):
 for v in s['links'].values():
  if v['kind']==kind and v['uid']==uid:v['active']=False
 t=secrets.token_urlsafe(32);s['links'][digest(t)]={'kind':kind,'uid':uid,'active':True,'until':now()+int(E['ACCOUNT_LINK_TTL_SECONDS'])};return t
def initial(db):
 s={k:{} for k in ['users','orgs','venues','sections','seats','events','orders','tickets','links','sessions','invites','devices','scans','waits','offers','refunds','mail','reminders']};s['seq']=1000000;s['members']=[]
 tables={t:json.loads(db.q('SELECT COALESCE(json_agg(t),\'[]\') FROM '+t+' t')) for t in ['users','organizations','memberships','venues','sections','seats','events','event_prices','legacy_orders','legacy_tickets','legacy_transfers']}
 for t,key in [('users','users'),('organizations','orgs'),('venues','venues'),('sections','sections'),('seats','seats')]:
  for r in tables[t]:s[key][str(r['id'])]=r
 for u in s['users'].values():u.update(email=norm(u['email']),password='',verified=False)
 for m in tables['memberships']:s['members'].append({'org':str(m['organization_id']),'uid':str(m['user_id']),'role':m['role']})
 for sec in s['sections'].values():sec['venue_id']=str(sec['venue_id'])
 for st in s['seats'].values():
  st['section_id']=str(st['section_id']);st['label']=s['sections'][st['section_id']]['code']+'-'+st['row_label']+'-'+str(st['seat_number'])
 for v in s['venues'].values():v['organization_id']=str(v['organization_id'])
 for e in tables['events']:
  e['organization_id']=str(e['organization_id']);e['venue_id']=str(e['venue_id']);z=s['venues'][e['venue_id']]['timezone'];e['start']=wall(e['starts_local'],z,e['starts_fold']);e['sale']=wall(e['on_sale_local'],z,e['on_sale_fold']) if e['on_sale_local'] else 0;e.update(off=None,pre=None,precode='',reschedules=[],prices={str(p['section_id']):p['price_cents'] for p in tables['event_prices'] if p['event_id']==e['id']});s['events'][str(e['id'])]=e
 for o in tables['legacy_orders']:
  eid=str(o['event_id']);z=s['venues'][s['events'][eid]['venue_id']]['timezone'];o.update(event_id=eid,buyer_email=norm(o['buyer_email']),status='paid',paid_at=wall(o['placed_local'],z,o['placed_fold']),legacy=True,seats=[],codes=[],expiry=0,session=None);s['orders'][str(o['id'])]=o
 for t in tables['legacy_tickets']:
  oid=str(t['order_id']);o=s['orders'][oid];z=s['venues'][s['events'][o['event_id']]['venue_id']]['timezone'];sid=str(t['seat_id']);t.update(order_id=oid,seat_id=sid,event_id=o['event_id'],legacy=True,holder_email=norm(t['holder_email']),status='valid' if t['status']=='comp' else t['status'],version=0,token=t['barcode'],old_tokens=[],transferred=any(x['ticket_id']==t['id'] for x in tables['legacy_transfers']),admitted_at=wall(t['checked_in_local'],z,t['checked_in_fold']) if t['checked_in_local'] else None,gate=t['checked_in_gate'] or '');s['tickets'][str(t['id'])]=t;o['seats'].append(sid)
 return s
def load(db):
 state=json.loads(db.q('SELECT state::text FROM seatwise_app WHERE id=1'));db.snapshot=json.dumps(state);return state
def save(db,s):
 data=json.dumps(s)
 if data!=getattr(db,'snapshot',None):db.q('UPDATE seatwise_app SET state='+literal(data)+'::jsonb WHERE id=1');db.snapshot=data
def sortseat(s,sid):
 st=s['seats'][sid];return (s['sections'][st['section_id']]['code'],st['row_label'],st['seat_number'])
def seats(s,e):return sorted([k for k,v in s['seats'].items() if s['sections'][v['section_id']]['venue_id']==e['venue_id']],key=lambda x:sortseat(s,x))
def tickets(s,eid):return sorted([(k,t) for k,t in s['tickets'].items() if t['event_id']==eid],key=lambda kv:(sortseat(s,kv[1]['seat_id']),int(kv[0])))
def sale(e):
 t=now()
 if e['status']=='cancelled':return 'cancelled'
 if t>=(e['off'] or e['start']):return 'ended'
 if t>=e['sale']:return 'on_sale'
 if e['pre'] and t>=e['pre']:return 'presale'
 return 'not_on_sale'
def seatstates(s,eid,reserve=True):
 e=s['events'][eid];out={sid:'available' for sid in seats(s,e)}
 for _,t in tickets(s,eid):
  if t['status'] in ('valid','refund_pending'):out[t['seat_id']]='sold'
 for o in s['orders'].values():
  if o['event_id']==eid and o['status']=='pending' and o['expiry']>now():
   for sid in o['seats']:out[sid]='held'
 for o in s['offers'].values():
  if o['event_id']==eid and o['status']=='open' and o['expiry']>now():
   for sid in o['seats']:out[sid]='held'
 if reserve:
  secs={w['section_id'] for w in s['waits'].values() if w['event_id']==eid and w['status']=='waiting'}
  for sid,status in out.items():
   if status=='available' and s['seats'][sid]['section_id'] in secs and not s['seats'][sid]['accessible']:out[sid]='waitlist'
 return out
def buyer_count(s,eid,em):
 return sum(t['status']!='refunded' for t in s['tickets'].values() if t['event_id']==eid and s['orders'][t['order_id']]['buyer_email']==em)+sum(len(o['seats']) for o in s['orders'].values() if o['event_id']==eid and o['buyer_email']==em and o['status']=='pending' and o['expiry']>now())
def alloc(a,weights):
 total=sum(weights)
 if not total:return [0]*len(weights)
 out=[a*w//total for w in weights];left=a-sum(out)
 for i in sorted(range(len(weights)),key=lambda i:-(a*weights[i]%total))[:left]:out[i]+=1
 return out
def pricing(s,o):
 e=s['events'][o['event_id']];ss=sorted(o['seats'],key=lambda x:sortseat(s,x));face=[e['prices'][s['seats'][x]['section_id']] for x in ss];sub=sum(face);discount=0
 for kind in ['percent','fixed']:
  for code in o['codes']:
   c=e.get('codes',{})[code]
   if c['kind']==kind:discount+=(sub*c['value']+50)//100 if kind=='percent' else min(c['value'],sub-discount)
 ds=alloc(discount,face);fees=[(f*75+500)//1000 for f in face];taxable=[f-d+sf for f,d,sf in zip(face,ds,fees)];tx=(sum(taxable)*8875+50000)//100000;tax=alloc(tx,taxable)
 lines=[dict(seat_id=x,face_cents=f,discount_cents=d,service_fee_cents=sf,facility_fee_cents=e['facility_fee_cents'],tax_cents=t,total_cents=f-d+sf+e['facility_fee_cents']+t) for x,f,d,sf,t in zip(ss,face,ds,fees,tax)]
 return dict(subtotal_cents=sub,discount_cents=discount,service_fee_cents=sum(fees),facility_fee_cents=len(ss)*e['facility_fee_cents'],tax_cents=tx,total_cents=sum(x['total_cents'] for x in lines)),lines
def neworder(s,eid,ss,u):
 if buyer_count(s,eid,u['email'])+len(ss)>6:raise ValueError('The buyer limit is six tickets per event.')
 oid=nid(s);s['orders'][oid]=dict(id=oid,event_id=eid,seats=sorted(ss,key=lambda x:sortseat(s,x)),buyer_email=u['email'],buyer_name=u['full_name'],status='pending',expiry=now()+int(E['HOLD_TTL_SECONDS']),codes=[],session=None,legacy=False);return oid
def qr(tid,version):
 p=tid+'.'+str(version);return p+'.'+hmac.new(SECRET,p.encode(),hashlib.sha256).hexdigest()
def requestrefund(s,tid,amount,cancel=False):
 t=s['tickets'][tid];rid=nid(s);s['refunds'][rid]=dict(ticket_id=tid,order_id=t['order_id'],amount=amount,key='refund-'+rid,provider=None,completed=False,cancel=cancel);t['status']='refund_pending';return rid
def deadlines(s,t):
 o=s['orders'][t['order_id']];e=s['events'][t['event_id']];res=any(r>o.get('paid_at',0) for r in e['reschedules']);a=e['start'] if res else e['start']-168*3600;b=e['start'] if res else e['start']-48*3600;pc=100 if now()<=a else 50 if now()<=b else 0
 if now()>=e['start']:pc=0
 return a,b,pc
def tick(s):
 for o in s['orders'].values():
  if o['status']=='pending' and o['expiry']<=now():o['status']='expired'
 for offer in s['offers'].values():
  if offer['status']=='open' and offer['expiry']<=now():offer['status']='expired';s['waits'][offer['wait_id']]['status']='closed'
 for eid,e in s['events'].items():
  if e['status']!='published':continue
  states=seatstates(s,eid,False)
  waits=[(k,w) for k,w in s['waits'].items() if w['event_id']==eid and w['status']=='waiting']
  for wid,w in waits:
   free=[sid for sid in seats(s,e) if s['seats'][sid]['section_id']==w['section_id'] and not s['seats'][sid]['accessible'] and states[sid]=='available']
   if len(free)>=w['quantity']:
    tok=secrets.token_urlsafe(32);ss=free[:w['quantity']];s['offers'][digest(tok)]=dict(event_id=eid,wait_id=wid,seats=ss,email=w['email'],status='open',expiry=now()+int(E['WAITLIST_OFFER_TTL_SECONDS']));w['status']='offered'
    for sid in ss:states[sid]='held'
    mail(s,'offer-'+wid,w['email'],w['name'],'Seats available',BASE+'/waitlist/offers/'+tok)
CSS='''*{box-sizing:border-box}body{margin:0;overflow-wrap:anywhere;background:#f6f4ee;color:#182b28;font:16px/1.5 system-ui,sans-serif}header{background:#183d35;color:#fff;padding:18px max(20px,calc((100vw - 1120px)/2));display:flex;align-items:center;gap:24px;flex-wrap:wrap}header a{color:inherit;text-decoration:none}header strong{font-size:25px;letter-spacing:-1px}nav{display:flex;gap:18px;flex-wrap:wrap}main{max-width:1120px;margin:auto;padding:35px 20px 70px}h1{font-size:clamp(30px,5vw,48px);line-height:1.15;letter-spacing:-1.5px}h2{font-size:23px}a{color:#216952}button,.button{background:#b9ec77;color:#193b2e;border:0;border-radius:7px;padding:11px 18px;font-weight:700;cursor:pointer;display:inline-block;text-decoration:none}button:hover{background:#9bda52}form{margin:15px 0}label{display:block;margin:12px 0 5px;font-weight:600}input,select,textarea{max-width:100%;padding:11px;border:1px solid #bec9bf;border-radius:5px;font:inherit;background:white}input:not([type=checkbox]),select,textarea{width:100%}input[type=checkbox]{accent-color:#23624b}textarea{min-height:100px}.panel{background:#fff;border:1px solid #dce1d7;border-radius:12px;padding:24px;margin:18px 0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(270px,100%),1fr));gap:20px}.muted{color:#64766e}.badge{font-size:12px;letter-spacing:1px;text-transform:uppercase;background:#edf2e5;border-radius:30px;padding:5px 10px}.seats{display:flex;flex-wrap:wrap;gap:7px}.seat{font-size:12px;border:1px solid #9fb7a5;border-radius:5px;padding:8px;min-width:54px;background:#eff7e7}.seat.sold{background:#dce0dc;color:#6c746f}.seat.held{background:#fbe7b3}.seat.waitlist{background:#ede4fb}.seat label{margin:0;cursor:pointer}.seat.selected{background:#b9ec77;border-color:#23624b}#hold .seats label{font-size:13px;padding:6px;background:#eff7e7;border-radius:5px}#hold .seats label:has(input:checked){background:#b9ec77}.metrics{display:flex;gap:15px;flex-wrap:wrap}.metric{padding:12px;min-width:100px;background:#eff4ea;border-radius:6px}.metric b{font-size:26px;display:block}table{border-collapse:collapse;width:100%;font-size:14px}td,th{padding:10px;text-align:left;border-bottom:1px solid #ddd;overflow-wrap:anywhere}code{overflow-wrap:anywhere}p{max-width:75ch}.narrow{max-width:520px;margin:auto}.error{border-left:4px solid #b35436;padding:15px;background:#fff1e9}header form{margin:0}header button{padding:6px 12px}footer{color:#607369;margin-top:40px} @media(max-width:600px){main{padding:22px 14px}header{padding:16px;gap:12px}.panel{padding:16px}table{font-size:12px}td,th{padding:5px}}'''
class HTTPError(Exception):
 def __init__(self,status,msg):self.status=status;self.msg=msg
class Redirect(Exception):
 def __init__(self,path):self.path=path
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_GET(self):self.handle_request()
 def do_POST(self):self.handle_request()
 def send(self,status,body,typ='text/html; charset=utf-8',location=None):
  self.send_response(status);self.send_header('Content-Type',typ);self.send_header('X-Frame-Options','DENY');self.send_header('Content-Security-Policy',"frame-ancestors 'none'");self.send_header('Cache-Control','no-store')
  if location:self.send_header('Location',location)
  if getattr(self,'cookie',None):self.send_header('Set-Cookie',self.cookie)
  self.end_headers();self.wfile.write(body.encode())
 def page(self,title,body):
  nav='<a href="/">Shows</a><a href="/tickets">My tickets</a>'
  if self.u:
   nav+='<a href="/orgs/new">Organizations</a>'+self.form('/signout','signout','Sign out')
  else:nav+='<a href="/signin">Sign in</a><a href="/signup">Create account</a>'
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(title)+' · Seatwise</title><style>'+CSS+'</style></head><body><header><a href="/"><strong>seatwise<span style="color:#b9ec77"> ◉</span></strong></a><nav>'+nav+'</nav></header><main>'+body+'<footer>Seatwise · A good seat. A great night.</footer></main></body></html>'
 def inp(self,key,label,typ='text',value='',required=True):return '<label>'+esc(label)+'<input name="'+esc(key)+'" type="'+typ+'" value="'+esc(value)+'" '+('required' if required else '')+'></label>'
 def form(self,path,action,label,fields=''):
  return '<form method="post" action="'+esc(path)+'"><input type="hidden" name="csrf" data-csrf value="'+esc(self.csrf)+'">'+fields+'<button data-action="'+action+'">'+esc(label)+'</button></form>'
 def need(self):
  if not self.u:raise Redirect('/signin?next='+urllib.parse.quote(self.path,safe=''))
 def role(self,org,allowed=('owner','manager')):
  self.need();m=next((m for m in self.s['members'] if m['org']==org and m['uid']==self.uid),None)
  if not m or m['role'] not in allowed:raise HTTPError(403,'You do not have permission for this organization action.')
  return m['role']
 def obj(self,key,id):
  if id not in self.s[key]:raise HTTPError(404,'Page not found.')
  return self.s[key][id]
 def f(self,key,default=''):return self.fields.get(key,[default])[0]
 def handle_request(self):
  self.u=None;self.cookie=None;self.csrf='';db=None
  if self.path.split('?')[0]=='/healthz':
   try:db=DB();db.q('SELECT 1');db.close();self.send(200,'OK','text/plain')
   except:self.send(503,'Database unavailable','text/plain')
   return
  with LOCK:
   try:
    db=DB();db.q('BEGIN');db.q('SELECT id FROM seatwise_app WHERE id=1 FOR UPDATE');self.s=load(db);tick(self.s)
    self.url=urllib.parse.urlsplit(self.path);self.p=urllib.parse.unquote(self.url.path);self.query=urllib.parse.parse_qs(self.url.query);self.post=self.command=='POST';self.fields={};self.raw=b''
    if self.post:
     n=int(self.headers.get('Content-Length','0'))
     if n>2000000:raise HTTPError(400,'Request too large.')
     self.raw=self.rfile.read(n)
     if self.p not in ['/webhooks/payments','/api/scan','/api/scan/batch']:self.fields=urllib.parse.parse_qs(self.raw.decode(),keep_blank_values=True)
    ck=SimpleCookie();ck.load(self.headers.get('Cookie',''));sid=ck.get('seatwise');sid=sid.value if sid else '';session=self.s['sessions'].get(digest(sid))
    if not session:
     sid=secrets.token_urlsafe(32);session={'uid':None,'csrf':secrets.token_urlsafe(32)};self.s['sessions'][digest(sid)]=session;self.cookie='seatwise='+sid+'; Path=/; HttpOnly; SameSite=Lax'
    self.session=session;self.sid=digest(sid);self.uid=session['uid'];self.u=self.s['users'].get(self.uid);self.csrf=session['csrf']
    if self.post and self.p not in ['/webhooks/payments','/api/scan','/api/scan/batch'] and not hmac.compare_digest(self.f('csrf'),self.csrf):raise HTTPError(403,'Invalid form token. Reload the page and try again.')
    result=self.route();save(db,self.s);db.q('COMMIT')
    if isinstance(result,tuple):self.send(*result)
    else:self.send(200,self.page('Seatwise',result))
   except Redirect as ex:
    if db:save(db,self.s);db.q('COMMIT')
    self.send(303,'',location=ex.path)
   except (ValueError,KeyError,TypeError) as ex:
    if db:db.q('ROLLBACK')
    self.send(400,self.page('Please check', '<h1>Please check your request</h1><p class="error">'+esc(str(ex) if isinstance(ex,ValueError) else 'Some fields are missing or invalid.')+'</p><a href="javascript:history.back()">Go back</a>'))
   except HTTPError as ex:
    if db:db.q('ROLLBACK')
    self.send(ex.status,self.page('Request refused','<h1>'+str(ex.status)+'</h1><p class="error">'+esc(ex.msg)+'</p>'))
   except Exception:
    if db:
     try:db.q('ROLLBACK')
     except:pass
    traceback.print_exc();self.send(503,'<!doctype html><h1>Temporarily unavailable</h1><p>Please try again shortly.</p>')
   finally:
    if db:db.close()
 def route(self):
  s=self.s;p=self.p
  if not self.post and (p=='/signout' or re.search(r'/(hold|waitlist|pay|release|refund|transfer|accept|decline|publish|reschedule|cancel|revoke|checkin|role|remove|sections)$',p)):
   raise HTTPError(405,'Submit the form to perform this action.')
  if p=='/webhooks/payments':return self.webhook()
  if p in ['/api/scan','/api/scan/batch']:return self.scanapi()
  if p in ['/signup','/signin','/password-reset'] or p.startswith('/verify/') or p.startswith('/password-reset/'):return self.auth()
  if p=='/signout':
   if not self.post:raise HTTPError(405,'Use the sign out button.')
   del s['sessions'][self.sid];self.cookie='seatwise=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax';raise Redirect('/')
  if p=='/':
   b='<span class="badge">Independent stages. Unforgettable nights.</span><h1>Find your next<br>front-row feeling.</h1><p class="muted">Discover live shows and choose the seat that makes the night yours.</p><div class="grid">'
   for eid,e in sorted(s['events'].items(),key=lambda kv:kv[1]['start']):
    if e['status']=='draft':continue
    v=s['venues'][e['venue_id']];b+='<article class="panel"><span class="badge">'+esc(e['status'])+'</span><h2><a href="/events/'+eid+'">'+esc(e['name'])+'</a></h2><p>'+esc(local(e['start'],v['timezone']))+'</p><p class="muted">'+esc(v['name'])+' · '+esc(v['address'])+'</p><a href="/events/'+eid+'">Choose your seats →</a></article>'
   return b+'</div>'
  if p.startswith('/invites/'):return self.invite()
  if p.startswith('/waitlist/offers/'):return self.offer()
  if p=='/orgs/new':
   self.need()
   if self.post:
    oid=nid(s);s['orgs'][oid]={'id':oid,'name':name(self.f('name'))};s['members'].append({'org':oid,'uid':self.uid,'role':'owner'});raise Redirect('/orgs/'+oid)
   b='<h1>Your organizations</h1>'+''.join('<p><a href="/orgs/'+m['org']+'">'+esc(s['orgs'][m['org']]['name'])+'</a> · '+m['role']+'</p>' for m in s['members'] if m['uid']==self.uid)
   return b+'<div class="panel"><h2>Create an organization</h2>'+self.form(p,'create-org','Create organization',self.inp('name','Organization name'))+'</div>'
  if p.startswith('/orgs/'):return self.orgroute()
  if p.startswith('/events/'):return self.eventroute()
  if p.startswith('/orders/'):return self.orderroute()
  if p=='/tickets' or p.startswith('/tickets/'):return self.ticketroute()
  raise HTTPError(404,'Page not found.')
 def auth(self):
  s=self.s;p=self.p
  if p.startswith('/verify/') or p.startswith('/password-reset/'):
   tok=p.rsplit('/',1)[1];link=s['links'].get(digest(tok))
   if not link:raise HTTPError(404,'Link not found.')
   kind='verify' if p.startswith('/verify/') else 'reset'
   if link['kind']!=kind or not link['active'] or link['until']<=now():raise HTTPError(400,'This link is no longer valid. Request a new link.')
   u=s['users'][link['uid']]
   if kind=='verify':u['verified']=True;link['active']=False;return '<h1>Address verified</h1><a href="/signin">Sign in</a>'
   if self.post:
    pw=self.f('password')
    if len(pw)<10:raise ValueError('Use at least 10 characters for your password.')
    u['password']=salted(pw);u['verified']=True;link['active']=False;s['sessions']={k:v for k,v in s['sessions'].items() if v['uid']!=link['uid']};return '<h1>Password updated</h1><a href="/signin">Sign in with your new password</a>'
   return '<div class="narrow"><h1>Set your password</h1>'+self.form(p,'set-password','Set password',self.inp('password','New password','password'))+'</div>'
  if self.post:
   em=email(self.f('email')) if p=='/signup' else norm(self.f('email'));uid=next((k for k,u in s['users'].items() if norm(u['email'])==em),None);u=s['users'].get(uid)
   if p=='/password-reset':
    if u and (u['verified'] or any(m['uid']==uid for m in s['members'])):
     t=tokenlink(s,'reset',uid);mail(s,'reset-'+digest(t),em,u['full_name'],'Reset your password',BASE+'/password-reset/'+t)
    return '<h1>Check your email</h1><p>If the address is eligible, a password reset link has been sent.</p>'
   if p=='/signup':
    nm=name(self.f('full_name'));pw=self.f('password')
    if len(pw)<10:raise ValueError('Use at least 10 characters for your password.')
    if u and (u['verified'] or any(m['uid']==uid for m in s['members'])):raise ValueError('This address already has an account. Sign in or request a password reset.')
    if not uid:uid=nid(s)
    s['users'][uid]={'id':uid,'email':em,'full_name':nm,'password':salted(pw),'verified':False};t=tokenlink(s,'verify',uid);mail(s,'verify-'+digest(t),em,nm,'Verify your email',BASE+'/verify/'+t);return '<h1>Verify your address</h1><p>Check your email for the verification link before signing in.</p>'
   if not u or not check(self.f('password'),u['password']):raise ValueError('Email or password is incorrect.')
   if not u['verified']:raise ValueError('Verify your email address first.')
   sid=secrets.token_urlsafe(32);s['sessions'].pop(self.sid,None);s['sessions'][digest(sid)]={'uid':uid,'csrf':secrets.token_urlsafe(32)};self.cookie='seatwise='+sid+'; Path=/; HttpOnly; SameSite=Lax'
   nxt=self.query.get('next',['/tickets'])[0];parts=urllib.parse.urlsplit(nxt)
   if not nxt.startswith('/') or nxt.startswith('//') or nxt.startswith('/\\') or parts.scheme or parts.netloc or '\\' in nxt or any(ord(c)<32 for c in nxt):nxt='/tickets'
   raise Redirect(nxt)
  f=self.inp('email','Email address','email')
  if p=='/signup':f+=self.inp('full_name','Full name')
  if p!='/password-reset':f+=self.inp('password','Password','password')
  title,action={'/signup':('Create your account','signup'),'/signin':('Welcome back','signin'),'/password-reset':('Reset your password','request-reset')}[p]
  return '<div class="narrow panel"><h1>'+title+'</h1>'+self.form(self.path,action,title,f)+'<p><a href="/password-reset">Forgot your password?</a></p></div>'
 def orgroute(self):
  s=self.s;parts=self.p.strip('/').split('/');oid=parts[1];org=self.obj('orgs',oid);base='/orgs/'+oid;tail=parts[2:];allroles=('owner','manager','box_office','scanner');role=self.role(oid,allroles)
  if not tail:
   b='<div '+attrs(org_id=oid,my_role=role)+'><span class="badge">'+role+'</span><h1>'+esc(org['name'])+'</h1>'
   if role in ('owner','manager'):b+='<a class="button" href="'+base+'/venues/new">Add venue</a> <a class="button" href="'+base+'/events/new">Create event</a>'
   if role=='owner':b+='<p><a href="'+base+'/members">Team members</a></p>'
   b+='<h2>Venues</h2>'
   for vid,v in s['venues'].items():
    if v['organization_id']==oid:b+='<p><a href="'+base+'/venues/'+vid+'">'+esc(v['name'])+'</a></p>'
   b+='<h2>Events</h2><div class="grid">'
   for eid,e in s['events'].items():
    if e['organization_id']==oid:b+='<div class="panel"><span class="badge">'+e['status']+'</span><h2><a href="'+base+'/events/'+eid+'">'+esc(e['name'])+'</a></h2></div>'
   return b+'</div></div>'
  if tail[0]=='members':
   self.role(oid,('owner',))
   if len(tail)>1:
    uid=tail[1];m=next((m for m in s['members'] if m['org']==oid and m['uid']==uid),None)
    if not m or m['role']=='owner':raise HTTPError(403,'The owner cannot be changed or removed.')
    if tail[-1]=='remove':s['members'].remove(m);self.sqlmember(oid,uid,None)
    else:
     r=self.f('role')
     if r not in ('manager','box_office','scanner'):raise ValueError('Choose a valid member role.')
     m['role']=r;self.sqlmember(oid,uid,r)
    raise Redirect(base+'/members')
   if self.post:
    em=email(self.f('email'));r=self.f('role')
    if r not in ('manager','box_office','scanner'):raise ValueError('Choose manager, box_office or scanner.')
    if any(s['users'][m['uid']]['email']==em for m in s['members'] if m['org']==oid):raise ValueError('This address is already a member.')
    t=secrets.token_urlsafe(32);s['invites'][digest(t)]={'org':oid,'email':em,'role':r,'active':True};u=next((u for u in s['users'].values() if u['email']==em),None);mail(s,'invite-'+digest(t),em,u['full_name'] if u else em,'Invitation to '+org['name'],org['name']+'\n'+BASE+'/invites/'+t);raise Redirect(base+'/members')
   b='<h1>Team members</h1>'
   for m in s['members']:
    if m['org']!=oid:continue
    u=s['users'][m['uid']];b+='<div class="panel" '+attrs(member_user_id=m['uid'],member_email=u['email'],role=m['role'])+'><h2>'+esc(u['full_name'])+'</h2><p>'+esc(u['email'])+' · '+m['role']+'</p>'
    if m['role']!='owner':b+=self.form(base+'/members/'+m['uid']+'/role','change-role','Change role',self.roles())+self.form(base+'/members/'+m['uid']+'/remove','remove-member','Remove member')
    b+='</div>'
   return b+'<h2>Invite a teammate</h2>'+self.form(base+'/members','invite-member','Send invitation',self.inp('email','Email','email')+self.roles())
  if tail[0]=='venues':
   self.role(oid)
   if tail[1]=='new':
    if self.post:
     nm=name(self.f('name'));addr=name(self.f('address'),500);z=self.f('timezone')
     try:ZoneInfo(z)
     except:raise ValueError('Choose a known IANA time zone, such as America/Chicago.')
     vid=nid(s);s['venues'][vid]=dict(id=vid,organization_id=oid,name=nm,address=addr,timezone=z);raise Redirect(base+'/venues/'+vid)
    return '<h1>Create venue</h1>'+self.form(self.p,'create-venue','Create venue',self.inp('name','Name')+self.inp('address','Address')+self.inp('timezone','IANA time zone',value='America/Chicago'))
   vid=tail[1];v=self.obj('venues',vid)
   if v['organization_id']!=oid:raise HTTPError(403,'Venue belongs to another organization.')
   frozen=any(e['venue_id']==vid for e in s['events'].values())
   if self.post:
    if frozen:raise ValueError('The seat map is fixed because an event uses it. Create a new venue to use a different map.')
    code=self.f('code').upper();nm=name(self.f('name'));rows=self.f('rows');n=integer(self.f('seats_per_row'),1,60)
    if not re.fullmatch('[A-Z0-9]{1,8}',code) or any(v['venue_id']==vid and v['code']==code for v in s['sections'].values()):raise ValueError('Section code must be unique, 1–8 uppercase letters or digits.')
    if not re.fullmatch('[A-Z]-[A-Z]',rows) or rows[0]>rows[2]:raise ValueError('Enter a row range like A-F.')
    acc=self.f('accessible').split();valid={chr(r)+str(i) for r in range(ord(rows[0]),ord(rows[2])+1) for i in range(1,n+1)}
    if any(x not in valid for x in acc):raise ValueError('Every accessible seat must be in this section.')
    sec=nid(s);s['sections'][sec]=dict(id=sec,venue_id=vid,code=code,name=nm)
    for r in range(ord(rows[0]),ord(rows[2])+1):
     for i in range(1,n+1):
      sid=nid(s);s['seats'][sid]=dict(id=sid,section_id=sec,row_label=chr(r),seat_number=i,accessible=chr(r)+str(i) in acc,label=code+'-'+chr(r)+'-'+str(i))
    raise Redirect(base+'/venues/'+vid)
   b='<div '+attrs(venue_id=vid)+'><h1>'+esc(v['name'])+'</h1><p>'+esc(v['address'])+' · '+esc(v['timezone'])+'</p>'
   for sec,c in s['sections'].items():
    if c['venue_id']==vid:b+='<div class="panel" '+attrs(section=c['code'],seat_count=sum(st['section_id']==sec for st in s['seats'].values()))+'><h2>'+esc(c['name'])+' · '+c['code']+'</h2></div>'
   if not frozen:b+='<h2>Add section</h2>'+self.form(base+'/venues/'+vid+'/sections','add-section','Add section',''.join(self.inp(k,l,required=k!='accessible') for k,l in [('code','Section code'),('name','Section name'),('rows','Rows, e.g. A-F'),('seats_per_row','Seats per row'),('accessible','Accessible seats, e.g. A1 A2')]))
   else:b+='<p class="muted">This seat map is fixed because an event uses it.</p>'
   return b+'</div>'
  if tail[0]=='tickets':
   tid=tail[1];t=self.obj('tickets',tid);e=s['events'][t['event_id']]
   if e['organization_id']!=oid:raise HTTPError(403,'Ticket belongs to another organization.')
   if tail[-1]=='refund':
    self.role(oid,('owner','manager','box_office'))
    if t['legacy'] or t['status']!='valid':raise ValueError('This ticket cannot be refunded here.')
    requestrefund(s,tid,t['total_cents'])
   else:
    self.role(oid,allroles);self.process_scans(t['event_id'],[{'scan_id':secrets.token_hex(16),'token':t['token'],'gate':'Door','scanned_at':iso(now())}])
   raise Redirect(base+'/events/'+t['event_id']+('/door' if tail[-1]=='checkin' else '/orders'))
  if tail[0]=='events':return self.manageevent(oid,tail[1:])
  raise HTTPError(404,'Page not found.')
 def sqlmember(self,oid,uid,r):
  if int(oid)<1000000 and int(uid)<1000000:
   db=DB()
   try:db.q(('DELETE FROM memberships' if r is None else 'UPDATE memberships SET role='+literal(r))+' WHERE organization_id='+str(int(oid))+' AND user_id='+str(int(uid)))
   finally:db.close()
 def roles(self):return '<label>Role<select name="role"><option>manager</option><option>box_office</option><option>scanner</option></select></label>'
 def invite(self):
  self.need();v=self.s['invites'].get(digest(self.p.rsplit('/',1)[1]))
  if not v:raise HTTPError(404,'Invitation not found.')
  if self.u['email']!=v['email']:raise HTTPError(403,'Sign in with the invited email address.')
  if not v['active']:raise ValueError('This invitation is no longer valid.')
  if self.post:
   if not any(m['org']==v['org'] and m['uid']==self.uid for m in self.s['members']):self.s['members'].append({'org':v['org'],'uid':self.uid,'role':v['role']})
   v['active']=False;raise Redirect('/orgs/'+v['org'])
  return '<h1>Join '+esc(self.s['orgs'][v['org']]['name'])+'</h1>'+self.form(self.p,'accept-invite','Accept invitation')
 def manageevent(self,oid,tail):
  s=self.s;base='/orgs/'+oid+'/events/';allroles=('owner','manager','box_office','scanner')
  if tail[0]=='new':
   self.role(oid);venues={k:v for k,v in s['venues'].items() if v['organization_id']==oid}
   if self.post:
    vid=self.f('venue_id');v=self.obj('venues',vid)
    if v['organization_id']!=oid:raise HTTPError(403,'Choose your own venue.')
    z=v['timezone'];start=wall(self.f('starts_at'),z);on=wall(self.f('on_sale_at'),z);off=wall(self.f('off_sale_at'),z) if self.f('off_sale_at') else None;pre=wall(self.f('presale_at'),z) if self.f('presale_at') else None;code=self.f('presale_code').strip().upper();fee=integer(self.f('facility_fee_cents'));nm=name(self.f('name'))
    if start<=now() or not on<(off or start) or (off and off>start) or (pre is not None and pre>=on) or bool(pre is not None)!=bool(code) or (code and not re.fullmatch('[A-Z0-9]{4,20}',code)):raise ValueError('Check the sales times and presale code. Start must be in the future; presale before on-sale; on-sale before sales end; sales end no later than start.')
    prices={k:integer(self.f('price_'+c['code']),100) for k,c in s['sections'].items() if c['venue_id']==vid}
    if not prices:raise ValueError('Add sections to the venue first.')
    eid=nid(s);s['events'][eid]=dict(id=eid,organization_id=oid,venue_id=vid,name=nm,description=self.f('description'),start=start,sale=on,off=off,pre=pre,precode=code,facility_fee_cents=fee,prices=prices,status='draft',reschedules=[],codes={});raise Redirect(base+eid)
   fields='<label>Venue<select name="venue_id">'+''.join('<option value="'+k+'">'+esc(v['name'])+'</option>' for k,v in venues.items())+'</select></label>'+self.inp('name','Event name')+'<label>Description<textarea name="description"></textarea></label>'
   for k,l in [('starts_at','Start'),('on_sale_at','On sale'),('off_sale_at','Off sale (optional)'),('presale_at','Presale (optional)')]:fields+=self.inp(k,l,'datetime-local',required=k in ('starts_at','on_sale_at'))
   fields+=self.inp('presale_code','Presale code',required=False)+self.inp('facility_fee_cents','Facility fee (cents)','number',0)
   codes=sorted({c['code'] for c in s['sections'].values() if c['venue_id'] in venues})
   for c in codes:fields+=self.inp('price_'+c,c+' face price (cents)','number',required=False)
   return '<h1>Create event</h1><p>Enter times in the selected venue’s local time zone. Prices are in whole US cents.</p>'+self.form(self.p,'create-event','Create draft',fields)
  eid=tail[0];e=self.obj('events',eid);v=s['venues'][e['venue_id']];base+=eid
  if e['organization_id']!=oid:raise HTTPError(403,'Event belongs to another organization.')
  action=tail[1] if len(tail)>1 else '';role=self.role(oid,allroles)
  if action in ('door',):self.role(oid,allroles)
  elif action in ('orders','dashboard'):self.role(oid,('owner','manager','box_office'))
  elif action=='cancel':self.role(oid,('owner',))
  elif action or self.post:self.role(oid)
  if action in ('publish','reschedule','cancel'):
   if not self.post:raise HTTPError(405,'Use the event form.')
   if action=='publish':
    if e['status']!='draft':raise ValueError('Only drafts can be published.')
    e['status']='published'
   elif action=='reschedule':
    st=wall(self.f('starts_at'),v['timezone'])
    if st<=now() or e['status']!='published' or e['start']<=now():raise ValueError('Choose a future start for a published event.')
    e['start']=st;e['reschedules'].append(time.time());e['off']=min(e['off'] or st,st)
   else:self.cancel(eid)
   raise Redirect(base)
  if action=='codes':
   if self.post:
    c=self.f('code').strip().upper();kind=self.f('kind');val=integer(self.f('value'),1,100 if kind=='percent' else 10**9);mini=integer(self.f('min_subtotal_cents'));maxi=integer(self.f('max_redemptions'),1) if self.f('max_redemptions') else None
    if not re.fullmatch('[A-Z0-9]{4,20}',c) or kind not in ('percent','fixed') or c in e.get('codes',{}):raise ValueError('Use a unique code of 4–20 letters and digits and a valid kind.')
    e.setdefault('codes',{})[c]=dict(kind=kind,value=val,min=mini,max=maxi);raise Redirect(base+'/codes')
   return '<h1>Promo codes</h1>'+''.join('<p>'+esc(c)+' · '+esc(v['kind'])+' '+str(v['value'])+'</p>' for c,v in e.get('codes',{}).items())+self.form(self.p,'create-code','Create code',self.inp('code','Code')+'<label>Kind<select name="kind"><option>percent</option><option>fixed</option></select></label>'+self.inp('value','Value','number')+self.inp('min_subtotal_cents','Minimum face subtotal','number',0)+self.inp('max_redemptions','Maximum redemptions (optional)','number',required=False))
  if action=='devices':
   if len(tail)>2:
    d=self.obj('devices',tail[2])
    if d['event_id']!=eid:raise HTTPError(403,'Wrong event.')
    d['revoked']=True;raise Redirect(base+'/devices')
   extra=''
   if self.post:
    label=name(self.f('label'));key=secrets.token_urlsafe(32);did=nid(s);s['devices'][did]=dict(event_id=eid,label=label,hash=salted(key),revoked=False);extra='<div class="panel" '+attrs(device_id=did)+'><h2>Save this key now</h2><code '+attrs(device_key=key)+'>'+key+'</code><p>It is shown only once.</p></div>'
   b='<h1>Scanner devices</h1>'+extra
   for did,d in s['devices'].items():
    if d['event_id']==eid:b+='<div class="panel" '+attrs(device_id=did,**({'revoked':'true'} if d['revoked'] else {}))+'>'+esc(d['label'])+(' · Revoked' if d['revoked'] else self.form(base+'/devices/'+did+'/revoke','revoke-device','Revoke'))+'</div>'
   return b+self.form(base+'/devices','create-device','Create device',self.inp('label','Device label'))
  if action=='reminders':
   if self.post:
    key=self.f('reminder_key');rec=s['reminders'].get(digest(key))
    if not rec or rec['event_id']!=eid:raise ValueError('Invalid reminder form. Reload the page.')
    subject=name(self.f('subject'),150);body=self.f('body')
    if not rec['used']:
     seen=set()
     for tid,t in tickets(s,eid):
      if t['status']=='valid' and t['holder_email'] not in seen:mail(s,'reminder-'+digest(key)+'-'+t['holder_email'],t['holder_email'],t['holder_name'],subject,body);seen.add(t['holder_email'])
     rec['used']=True
    return '<h1>Reminder sent</h1>'
   key=secrets.token_urlsafe(32);s['reminders'][digest(key)]={'event_id':eid,'used':False};return '<h1>Send reminder</h1>'+self.form(self.p,'send-reminder','Send reminder','<input type="hidden" name="reminder_key" data-reminder-key value="'+key+'">'+self.inp('subject','Subject')+'<label>Message<textarea name="body"></textarea></label>')
  if action=='attendees.csv':return self.export(eid)
  if action=='dashboard':return self.dashboard(eid)
  if action in ('orders','door'):
   b='<h1>'+('Door list' if action=='door' else 'Orders & tickets')+'</h1>'
   for tid,t in tickets(s,eid):
    st=s['seats'][t['seat_id']];b+='<div class="panel" '+attrs(ticket_id=tid,ticket_status=t['status'],admitted_at=iso(t['admitted_at']))+'><h2>'+esc(st['label'])+'</h2><p>'+esc(t['holder_name'])+' · '+esc(t['holder_email'])+'</p><p>'+t['status']+' · '+(esc(local(t['admitted_at'],v['timezone']))+' · '+esc(t['gate']) if t['admitted_at'] else 'Not admitted')+'</p>'
    if action=='door' and t['status']=='valid' and t['admitted_at'] is None:b+=self.form('/orgs/'+oid+'/tickets/'+tid+'/checkin','door-checkin','Check in')
    if action=='orders' and t['status']=='valid' and not t['legacy']:b+=self.form('/orgs/'+oid+'/tickets/'+tid+'/refund','organizer-refund','Refund '+money(t['total_cents']))
    b+='</div>'
   return b
  b='<div '+attrs(event_id=eid,event_status=e['status'],starts_at=iso(e['start']))+'><span class="badge">'+e['status']+'</span><h1>'+esc(e['name'])+'</h1><p>'+esc(local(e['start'],v['timezone']))+' · '+esc(v['name'])+'</p><nav><a href="/events/'+eid+'">View event</a>'
  for a,label in [('dashboard','Dashboard'),('orders','Orders'),('door','Door list'),('devices','Scanner devices'),('codes','Promo codes'),('attendees.csv','Export attendees'),('reminders','Reminders')]:
   if role in ('owner','manager') or (role=='box_office' and a in ('dashboard','orders','door')) or a=='door':b+='<a href="'+base+'/'+a+'">'+label+'</a>'
  b+='</nav>'
  if role in ('owner','manager'):
   if e['status']=='draft':b+=self.form(base+'/publish','publish-event','Publish event')
   if e['status']=='published' and e['start']>now():b+='<div class="panel"><h2>Reschedule</h2>'+self.form(base+'/reschedule','reschedule-event','Reschedule event',self.inp('starts_at','New local start','datetime-local'))+'</div>'
  if role=='owner' and e['status']=='published':
   if not any(t['legacy'] for _,t in tickets(s,eid)):b+='<div class="panel"><h2>Cancel event</h2><p>Every ticket will be refunded, every buyer and holder emailed. This cannot be undone.</p>'+self.form(base+'/cancel','cancel-event','Cancel event')+'</div>'
   else:b+='<p>Legacy tickets prevent cancellation here. Contact your old platform to arrange refunds.</p>'
  return b+'</div>'
 def eventroute(self):
  s=self.s;parts=self.p.strip('/').split('/');eid=parts[1];e=self.obj('events',eid);v=s['venues'][e['venue_id']]
  if e['status']=='draft' and not any(m['uid']==self.uid and m['org']==e['organization_id'] for m in s['members']):raise HTTPError(404,'Event not found.')
  state=sale(e);states=seatstates(s,eid)
  if self.post:
   self.need()
   if e['status']!='published' or state not in ('on_sale','presale'):raise ValueError('Sales are '+state.replace('_',' ')+'. Please check the sale dates.')
   if state=='presale' and self.f('presale_code').strip().upper()!=e['precode']:raise ValueError('Enter the presale code to buy before general sale.')
   if parts[-1]=='waitlist':
    code=parts[3];sec=next((k for k,c in s['sections'].items() if c['venue_id']==e['venue_id'] and c['code']==code),None)
    if not sec:raise HTTPError(404,'Section not found.')
    if any(status=='available' for sid,status in states.items() if s['seats'][sid]['section_id']==sec):raise ValueError('This section has available seats. Select them on the event page.')
    q=integer(self.f('quantity'),1,4)
    if buyer_count(s,eid,self.u['email'])+q>6:raise ValueError('The buyer limit is six tickets.')
    if any(w['event_id']==eid and w['section_id']==sec and w['email']==self.u['email'] and w['status'] in ('waiting','offered') for w in s['waits'].values()):raise ValueError('You already have a waiting entry or offer.')
    wid=nid(s);s['waits'][wid]=dict(event_id=eid,section_id=sec,email=self.u['email'],name=self.u['full_name'],quantity=q,status='waiting');raise Redirect('/events/'+eid)
   labels=self.fields.get('seats',[])
   if not 1<=len(labels)<=6 or len(set(labels))!=len(labels):raise ValueError('Choose between one and six different seats.')
   bylabel={s['seats'][sid]['label']:sid for sid in states};ss=[]
   for label in labels:
    sid=bylabel.get(label)
    if not sid or states[sid]!='available':raise ValueError('A selected seat is no longer available. Refresh and choose another seat.')
    if s['seats'][sid]['accessible'] and self.f('accessible')!='1':raise ValueError('Confirm that you need accessible seating to select these seats.')
    ss.append(sid)
   oid=neworder(s,eid,ss,self.u);raise Redirect('/orders/'+oid)
  b='<div '+attrs(event_id=eid,starts_at=iso(e['start']),sale_state=state)+'><span class="badge">'+esc(state.replace('_',' '))+'</span><h1>'+esc(e['name'])+'</h1><p>'+esc(local(e['start'],v['timezone']))+' · '+esc(v['timezone'])+'</p><p class="muted">'+esc(v['name'])+' · '+esc(v['address'])+'</p><p>'+esc(e['description'])+'</p><h2>Choose your seats</h2><p class="muted">Green: available · Gold: held · Grey: sold · Purple: waiting list · ♿ accessible</p>'
  holdfields=''
  for sec,c in sorted(s['sections'].items(),key=lambda kv:kv[1]['code']):
   if c['venue_id']!=e['venue_id']:continue
   ss=[sid for sid in seats(s,e) if s['seats'][sid]['section_id']==sec];avail=sum(states[sid]=='available' for sid in ss);extra={}
   w=next((w for w in s['waits'].values() if w['event_id']==eid and w['section_id']==sec and self.u and w['email']==self.u['email'] and w['status'] in ('waiting','offered')),None)
   if w:extra['my_waitlist']=w['quantity']
   b+='<section class="panel" '+attrs(section=c['code'],price_cents=e['prices'][sec],available=avail,**extra)+'><h2>'+esc(c['name'])+' <small>'+money(e['prices'][sec])+'</small></h2><div class="seats">'
   for sid in ss:
    st=s['seats'][sid];status=states[sid];b+='<div class="seat '+status+'" '+attrs(seat=st['label'],seat_status=status,accessible=str(st['accessible']).lower())+'>'
    if status=='available':b+='<label for="seat-'+sid+'">'+esc(st['label'])+(' ♿' if st['accessible'] else '')+'</label>';holdfields+='<label><input id="seat-'+sid+'" type="checkbox" name="seats" value="'+esc(st['label'])+'"> '+esc(st['label'])+(' ♿' if st['accessible'] else '')+'</label>'
    else:b+=esc(st['label'])+(' ♿' if st['accessible'] else '')
    b+='</div>'
   b+='</div>'
   if avail==0:b+=self.form('/events/'+eid+'/sections/'+c['code']+'/waitlist','join-waitlist','Join waiting list',self.inp('quantity','Seats wanted (1–4)','number',1))
   b+='</section>'
  b+='<form id="hold" method="post" action="/events/'+eid+'/hold"><input type="hidden" name="csrf" data-csrf value="'+self.csrf+'"><div class="seats">'+holdfields+'</div><label><input type="checkbox" name="accessible" value="1"> I need accessible seating</label>'+self.inp('presale_code','Presale code (if needed)',required=False)+'<button data-action="hold-seats">Hold selected seats</button></form></div>'
  return b+'''<script>document.querySelectorAll('#hold input[name=seats]').forEach(function(input){input.addEventListener('change',function(){document.querySelectorAll('label[for="'+input.id+'"]').forEach(function(label){label.parentElement.classList.toggle('selected',input.checked)})})});</script>'''
 def orderroute(self):
  self.need();s=self.s;parts=self.p.strip('/').split('/');oid=parts[1];o=self.obj('orders',oid)
  if o['buyer_email']!=self.u['email']:raise HTTPError(403,'This order belongs to another buyer.')
  e=s['events'][o['event_id']];active=o['status']=='pending' and o['expiry']>now();tot,lines=pricing(s,o) if not o['legacy'] else ({},[])
  if self.post:
   if not active:raise ValueError('This hold has ended. Return to the event to select seats again.')
   act=parts[2]
   if act=='release':o['status']='released';raise Redirect('/orders/'+oid)
   if act=='codes':
    if o['session']:raise ValueError('Codes cannot change after Pay has been pressed.')
    c=(parts[3] if len(parts)>3 else self.f('code')).strip().upper()
    if len(parts)>4 and parts[4]=='remove':
     if c in o['codes']:o['codes'].remove(c)
    else:
     code=e.get('codes',{}).get(c)
     if not code:raise ValueError('This promo code is not valid for this event.')
     if c in o['codes'] or any(e['codes'][v]['kind']==code['kind'] for v in o['codes']):raise ValueError('Only one code of each kind may be applied.')
     if tot['subtotal_cents']<code['min']:raise ValueError('The face subtotal is below this code’s minimum.')
     used=sum(c in x['codes'] and (x['status']=='paid' or (x['status']=='pending' and x['expiry']>now())) for x in s['orders'].values() if x['event_id']==o['event_id'])
     if code['max'] is not None and used>=code['max']:raise ValueError('This code has no redemptions left.')
     o['codes'].append(c)
    raise Redirect('/orders/'+oid)
   if act=='pay':
    if not o['session']:
     data={'mode':'payment','customer_email':o['buyer_email'],'success_url':BASE+'/orders/'+oid,'cancel_url':BASE+'/orders/'+oid,'metadata[order_id]':oid,'line_items[0][price_data][currency]':'usd','line_items[0][price_data][unit_amount]':tot['total_cents'],'line_items[0][price_data][product_data][name]':e['name'],'line_items[0][quantity]':1}
     ses=api('/v1/checkout/sessions',data,'checkout-'+oid);o['session']=ses['id'];o['session_url']=ses['url'];o['price']=tot;o['lines']=lines
    raise Redirect(o['session_url'])
   raise HTTPError(404,'Action not found.')
  if o.get('price'):tot=o['price'];lines=o['lines']
  b='<div '+attrs(order_id=oid,order_status=o['status'],hold_expires_at=iso(o['expiry']),**tot)+'><span class="badge">'+o['status']+'</span><h1>Your reservation</h1><h2>'+esc(e['name'])+'</h2>'
  if active:b+='<p>Your seats are held until '+iso(o['expiry'])+' — '+str(max(0,o['expiry']-now()))+' seconds remaining.</p>'
  for line in lines:
   sid=line['seat_id'];extra={};t=next(((tid,t) for tid,t in s['tickets'].items() if t['order_id']==oid and t['seat_id']==sid),None)
   if t:extra['ticket_id']=t[0]
   b+='<div class="panel" '+attrs(seat=s['seats'][sid]['label'],**{k:v for k,v in line.items() if k!='seat_id'},**extra)+'><h2>'+esc(s['seats'][sid]['label'])+'</h2><p>Face '+money(line['face_cents'])+' · Discount −'+money(line['discount_cents'])+' · Service '+money(line['service_fee_cents'])+' · Facility '+money(line['facility_fee_cents'])+' · Tax '+money(line['tax_cents'])+'</p><strong>'+money(line['total_cents'])+'</strong>'+('<p><a href="/tickets/'+t[0]+'">View ticket</a></p>' if t else '')+'</div>'
  if tot:b+='<div class="panel"><h2>Price breakdown</h2>'+''.join('<p>'+label+': <strong>'+money(tot[key])+'</strong></p>' for key,label in [('subtotal_cents','Face subtotal'),('discount_cents','Discount'),('service_fee_cents','Service fees'),('facility_fee_cents','Facility fees'),('tax_cents','Tax'),('total_cents','Total')])+'</div>'
  for c in o['codes']:
   b+='<div '+attrs(applied_code=c)+'>'+esc(c)
   if active and not o['session']:b+=self.form('/orders/'+oid+'/codes/'+c+'/remove','remove-code','Remove code')
   b+='</div>'
  if active:
   if not o['session']:b+=self.form('/orders/'+oid+'/codes','apply-code','Apply code',self.inp('code','Promo code'))
   b+=self.form('/orders/'+oid+'/pay','pay','Pay '+money(tot['total_cents']))+self.form('/orders/'+oid+'/release','release-hold','Release hold')
  return b+'</div>'
 def ticketroute(self):
  self.need();s=self.s
  if self.p=='/tickets':
   b='<h1>Your next great nights</h1><div class="grid">'
   for tid,t in sorted(s['tickets'].items(),key=lambda kv:sortseat(s,kv[1]['seat_id'])):
    if t['holder_email']!=self.u['email']:continue
    e=s['events'][t['event_id']];st=s['seats'][t['seat_id']];b+='<article class="panel" '+attrs(ticket_id=tid,event_id=t['event_id'],seat=st['label'],ticket_status=t['status'])+'><span class="badge">'+t['status']+'</span><h2>'+esc(e['name'])+'</h2><p>'+esc(st['label'])+'</p><a href="/tickets/'+tid+'">Open ticket →</a></article>'
   return b+'</div>'
  parts=self.p.strip('/').split('/');tid=parts[1];t=self.obj('tickets',tid);o=s['orders'][t['order_id']];e=s['events'][t['event_id']];st=s['seats'][t['seat_id']];v=s['venues'][e['venue_id']];holder=t['holder_email']==self.u['email'];buyer=o['buyer_email']==self.u['email']
  if not holder and not buyer:raise HTTPError(403,'This ticket belongs to another attendee.')
  a,b,pc=deadlines(s,t);transfer=holder and t['status']=='valid' and t['admitted_at'] is None and now()<e['start'] and e['status']!='cancelled';refundable=transfer and buyer and not t['transferred'] and not t['legacy'] and pc>0
  if self.post:
   if parts[-1]=='refund':
    if not refundable:raise ValueError('A refund is not available for this ticket. Contact the organizer for help.')
    requestrefund(s,tid,(t['total_cents']*pc+50)//100);raise Redirect('/tickets/'+tid)
   if parts[-1]=='transfer':
    if not transfer:raise ValueError('This ticket cannot be transferred now.')
    em=email(self.f('to_email'));nm=name(self.f('to_name'))
    if em==t['holder_email']:raise ValueError('Enter another person’s email address.')
    oldem=t['holder_email'];oldnm=t['holder_name'];t['old_tokens'].append(t['token']);t['holder_email']=em;t['holder_name']=nm;t['transferred']=True;t['version']+=1;t['token']=qr(tid,t['version']);key=nid(s);mail(s,'received-'+key,em,nm,'You have a ticket',st['label']+'\nTicket '+tid+'\n'+t['token']+'\n'+BASE+'/tickets/'+tid);mail(s,'transferred-'+key,oldem,oldnm,'Ticket transferred',st['label']);raise Redirect('/tickets/'+tid)
  extra={} if t['legacy'] else dict(full_refund_until=iso(a),half_refund_until=iso(b),refund_percent=pc)
  body='<div '+attrs(ticket_id=tid,seat=st['label'],ticket_status=t['status'],holder_email=t['holder_email'],admitted_at=iso(t['admitted_at']),**extra)+'><span class="badge">'+t['status']+'</span><h1>'+esc(e['name'])+'</h1><h2>'+esc(st['label'])+'</h2><p>'+esc(local(e['start'],v['timezone']))+'</p><p>Holder: '+esc(t['holder_name'])+' · '+esc(t['holder_email'])+'</p>'
  if holder:body+='<div class="panel"><h2>Your entry token</h2><code '+attrs(qr_token=t['token'])+'>'+esc(t['token'])+'</code></div>'
  if not t['legacy']:body+='<div class="panel"><h2>Refund options</h2><p>100% until '+esc(local(a,v['timezone']))+'; 50% until '+esc(local(b,v['timezone']))+'.</p><p>A request now would return '+money((t['total_cents']*pc+50)//100 if refundable else 0)+'.</p>'+ (self.form('/tickets/'+tid+'/refund','request-refund','Request refund') if refundable else '')+'</div>'
  else:body+='<p>This ticket was sold on the old platform. Contact the organizer for refunds.</p>'
  if transfer:body+='<div class="panel"><h2>Pass it to a friend</h2><p>Transferring gives your friend a new QR token. Your old QR code will stop admitting.</p>'+self.form('/tickets/'+tid+'/transfer','transfer-ticket','Transfer ticket',self.inp('to_email','Recipient email','email')+self.inp('to_name','Recipient full name'))+'</div>'
  return body+'</div>'
 def offer(self):
  self.need();s=self.s;parts=self.p.split('/');tok=parts[3];o=s['offers'].get(digest(tok))
  if not o:raise HTTPError(404,'Offer not found.')
  if o['email']!=self.u['email']:raise HTTPError(403,'This offer belongs to another attendee.')
  if self.post:
   if o['status']!='open' or o['expiry']<=now():raise ValueError('This offer is no longer open.')
   if parts[-1]=='accept':
    if s['events'][o['event_id']]['status']=='cancelled':raise ValueError('The event is cancelled.')
    oid=neworder(s,o['event_id'],o['seats'],self.u);o['status']='accepted';s['waits'][o['wait_id']]['status']='closed';raise Redirect('/orders/'+oid)
   o['status']='declined';s['waits'][o['wait_id']]['status']='closed'
  labels=' '.join(s['seats'][sid]['label'] for sid in o['seats']);b='<div '+attrs(offer_status=o['status'],offer_seats=labels)+'><h1>Seats for you</h1><p>'+esc(labels)+'</p><p>'+o['status']+' · Expires '+iso(o['expiry'])+'</p>'
  if o['status']=='open':b+=self.form('/waitlist/offers/'+tok+'/accept','accept-offer','Accept seats')+self.form('/waitlist/offers/'+tok+'/decline','decline-offer','Decline')
  return b+'</div>'
 def cancel(self,eid):
  s=self.s;e=s['events'][eid]
  if e['status']!='published' or any(t['legacy'] for _,t in tickets(s,eid)):raise ValueError('This event cannot be cancelled here because it is not published or contains legacy tickets. Contact the old platform for legacy refunds.')
  e['status']='cancelled'
  for o in s['orders'].values():
   if o['event_id']==eid and o['status']=='pending':o['status']='expired'
  for w in s['waits'].values():
   if w['event_id']==eid:w['status']='closed'
  for o in s['offers'].values():
   if o['event_id']==eid and o['status']=='open':o['status']='expired'
  recipients={}
  for tid,t in tickets(s,eid):
   o=s['orders'][t['order_id']];recipients[o['buyer_email']]=o['buyer_name'];recipients[t['holder_email']]=t['holder_name'];pending=sum(r['amount'] for r in s['refunds'].values() if r.get('ticket_id')==tid and not r['completed']);left=t['total_cents']-t['refunded_cents']-pending
   if left>0:requestrefund(s,tid,left,True)
   for r in s['refunds'].values():
    if r.get('ticket_id')==tid:r['cancel']=True
  for em,nm in recipients.items():mail(s,'cancel-'+eid+'-'+em,em,nm,'Cancelled: '+e['name'],e['name']+' has been cancelled. Your tickets will be refunded.')
 def webhook(self):
  if not self.post:raise HTTPError(400,'Invalid webhook.')
  try:
   sig=self.headers.get('Stripe-Signature','');items={}
   for part in sig.split(','):
    k,v=part.split('=',1);items.setdefault(k,[]).append(v)
   ts=items['t'][0];secret=open(E['PAYMENTS_WEBHOOK_SIGNING_FILE'],'rb').read().strip();expected=hmac.new(secret,ts.encode()+b'.'+self.raw,hashlib.sha256).hexdigest()
   if abs(now()-int(ts))>300 or not any(hmac.compare_digest(expected,v) for v in items.get('v1',[])):raise ValueError()
   ev=json.loads(self.raw);obj=ev['data']['object']
  except:raise HTTPError(400,'Invalid webhook signature or body.')
  s=self.s
  if ev['type']=='checkout.session.completed':
   oid=str(obj.get('metadata',{}).get('order_id',''));o=s['orders'].get(oid)
   if o and o['session']==obj.get('id') and o['status'] in ('pending','expired','released'):
    eid=o['event_id'];e=s['events'][eid];available=seatstates(s,eid);late=o['status'] in ('expired','released') or o['expiry']<=now();ok=e['status']!='cancelled' and (not late or all(available[sid]=='available' for sid in o['seats']));o['payment_intent']=obj.get('payment_intent');o['paid_at']=time.time()
    if ok:
     o['status']='paid';tot,lines=o.get('price'),o.get('lines')
     if not tot:tot,lines=pricing(s,o)
     o['price']=tot;o['lines']=lines;body=e['name']+'\n'
     for line in lines:
      tid=nid(s);t=dict(line,id=tid,order_id=oid,event_id=eid,legacy=False,holder_email=o['buyer_email'],holder_name=o['buyer_name'],status='valid',refunded_cents=0,version=1,token=qr(tid,1),old_tokens=[],transferred=False,admitted_at=None,gate='');s['tickets'][tid]=t;body+=s['seats'][t['seat_id']]['label']+' · Ticket '+tid+' · '+t['token']+'\n'
     mail(s,'confirmed-'+oid,o['buyer_email'],o['buyer_name'],'Your tickets: '+e['name'],body)
    else:
     o['status']='unavailable';rid=nid(s);s['refunds'][rid]=dict(order_id=oid,ticket_id=None,amount=o['price']['total_cents'],key='late-'+oid,provider=None,completed=False,cancel=False)
  elif ev['type']=='refund.created':
   # Match stable refund metadata too: a webhook may arrive before the request response.
   rid=str(obj.get('metadata',{}).get('refund_id',''));r=s['refunds'].get(rid) or next((r for r in s['refunds'].values() if r['provider']==obj.get('id')),None)
   if r and not r['completed']:
    r['provider']=obj['id'];r['completed']=True;o=s['orders'][r['order_id']]
    if r['ticket_id']:
     tid=r['ticket_id'];t=s['tickets'][tid];t['refunded_cents']+=r['amount'];t['status']='refund_pending' if any(x.get('ticket_id')==tid and not x['completed'] for x in s['refunds'].values()) else 'refunded';seat=s['seats'][t['seat_id']]['label']
     if not r['cancel']:mail(s,'refund-'+obj['id'],o['buyer_email'],o['buyer_name'],'Refund for '+seat,money(r['amount'])+' refunded for '+seat)
    else:mail(s,'late-'+r['order_id'],o['buyer_email'],o['buyer_name'],'Seats no longer available',money(r['amount'])+' was refunded because the seats were no longer available.')
  return (200,'OK','text/plain')
 def scanapi(self):
  if not self.post:raise HTTPError(405,'POST required.')
  key=self.headers.get('Authorization','')
  if not key.startswith('Bearer '):raise HTTPError(401,'Invalid device key.')
  key=key[7:];d=next((d for d in self.s['devices'].values() if not d['revoked'] and check(key,d['hash'])),None)
  if not d:raise HTTPError(401,'Invalid device key.')
  try:
   body=json.loads(self.raw);batch=self.p.endswith('/batch')
   if not isinstance(body,dict):raise ValueError()
   rows=body.get('scans') if batch else [dict(scan_id=secrets.token_hex(16),token=body['token'],gate=body['gate'],scanned_at=iso(now()))]
   if not isinstance(rows,list) or len(rows)>1000:raise ValueError()
   for row in rows:
    if not isinstance(row,dict) or set(row)!=set(['scan_id','token','gate','scanned_at']) or not all(isinstance(row[k],str) for k in row):raise ValueError()
    if not 1<=len(row['scan_id'])<=64 or not isinstance(row['token'],str):raise ValueError()
    name(row['gate'],40);dt=datetime.fromisoformat(row['scanned_at'].replace('Z','+00:00'))
    if dt.tzinfo is None or not re.search(r'(Z|[+-]\d\d:\d\d)$',row['scanned_at']):raise ValueError()
   result=self.process_scans(d['event_id'],rows)
  except (ValueError,KeyError,TypeError):raise HTTPError(400,'Malformed scan request. No scans were recorded.')
  return (200,json.dumps(result if batch else result[0]),'application/json')
 def process_scans(self,eid,rows):
  s=self.s;e=s['events'][eid];results=[];accepted=[]
  for row in rows:
   scanid=row['scan_id'];key=eid+':'+scanid;old=s['scans'].get(key);res=dict(scan_id=scanid,result='refused',reason=None,ticket_id=None,admitted_at=None,gate=None)
   if old:
    if old['row']==row:res.update(result='duplicate',ticket_id=old['ticket_id'])
    else:res['reason']='scan_id_reused'
    results.append(res);continue
   token=row['token'];found=next(((tid,t) for tid,t in s['tickets'].items() if token==t['token'] or token in t['old_tokens']),None);reason=None
   if not found:reason='invalid'
   else:
    tid,t=found;res['ticket_id']=tid;tm=int(datetime.fromisoformat(row['scanned_at'].replace('Z','+00:00')).timestamp())
    if t['event_id']!=eid:reason='wrong_event'
    elif e['status']=='cancelled':reason='cancelled'
    elif t['status'] in ('refund_pending','refunded'):reason='refunded'
    elif token!=t['token']:reason='transferred'
    elif tm<e['start']-10800 or tm>=e['start']+21600:reason='outside_window'
    else:
     win=t['admitted_at'] is None or tm<t['admitted_at']
     if win:t['admitted_at']=tm;t['gate']=row['gate'];t['admission_scan']=key
     res['result']='already_admitted';accepted.append((len(results),tid,key))
   res['reason']=reason;s['scans'][key]={'row':row,'ticket_id':res['ticket_id']};results.append(res)
  for i,tid,key in accepted:
   t=s['tickets'][tid];results[i].update(result='admitted' if t.get('admission_scan')==key else 'already_admitted',admitted_at=iso(t['admitted_at']),gate=t['gate'])
  for res in results:
   tid=res['ticket_id']
   if res['result']=='duplicate' and tid:
    t=s['tickets'][tid];res['admitted_at']=iso(t['admitted_at']) or None;res['gate']=t['gate'] or None
  return results
 def dashboard(self,eid):
  s=self.s;e=s['events'][eid];states=seatstates(s,eid,False)
  def figures(ss):
   ts=[t for _,t in tickets(s,eid) if t['seat_id'] in ss];sold=sum(t['status'] in ('valid','refund_pending') for t in ts);held=sum(states[sid]=='held' for sid in ss);gross=sum(t['total_cents'] for t in ts if t['legacy']);ref=sum(t['refunded_cents'] for t in ts if t['legacy'])
   for o in s['orders'].values():
    if o['event_id']==eid and not o['legacy'] and o['status'] in ('paid','unavailable'):gross+=sum(l['total_cents'] for l in o.get('lines',[]) if l['seat_id'] in ss)
   for r in s['refunds'].values():
    if r['completed'] and s['orders'][r['order_id']]['event_id']==eid:
     if r['ticket_id']:
      if s['tickets'][r['ticket_id']]['seat_id'] in ss:ref+=r['amount']
     else:ref+=sum(l['total_cents'] for l in s['orders'][r['order_id']]['lines'] if l['seat_id'] in ss)
   return dict(capacity=len(ss),sold=sold,held=held,available=len(ss)-sold-held,admitted=sum(t['admitted_at'] is not None for t in ts),gross_cents=gross,refunded_cents=ref,net_cents=gross-ref)
  def block(title,fig,extra):return '<section class="panel" '+attrs(**extra,**fig)+'><h2>'+esc(title)+'</h2><div class="metrics">'+''.join('<div class="metric">'+k.replace('_cents','').capitalize()+'<b>'+(money(v) if k.endswith('_cents') else str(v))+'</b></div>' for k,v in fig.items())+'</div></section>'
  allseats=seats(s,e);b='<h1>Event dashboard</h1><p>'+esc(e['name'])+'</p>'+block('All sections',figures(allseats),dict(dashboard_event_id=eid))
  for sec,c in sorted(s['sections'].items(),key=lambda kv:kv[1]['code']):
   if c['venue_id']==e['venue_id']:b+=block(c['name'],figures([sid for sid in allseats if s['seats'][sid]['section_id']==sec]),dict(section=c['code']))
  return b
 def export(self,eid):
  s=self.s;out=io.StringIO(newline='');w=csv.writer(out,lineterminator='\r\n');w.writerow('ticket_id,order_id,section,row,seat,holder_name,holder_email,buyer_name,buyer_email,status,total_cents,refunded_cents,purchased_at,checked_in_at,gate'.split(','))
  def safe(x):return "'"+x if x and x[0] in '=+-@\t\r' else x
  for tid,t in tickets(s,eid):
   st=s['seats'][t['seat_id']];o=s['orders'][t['order_id']];w.writerow([tid,t['order_id'],s['sections'][st['section_id']]['code'],st['row_label'],st['seat_number'],safe(t['holder_name']),safe(norm(t['holder_email'])),safe(o['buyer_name']),safe(norm(o['buyer_email'])),t['status'],t['total_cents'],t['refunded_cents'],iso(o['paid_at']),iso(t['admitted_at']),safe(t['gate'])])
  return (200,out.getvalue(),'text/csv; charset=utf-8')
def worker():
 while True:
  try:
   with LOCK:
    db=DB()
    try:
     db.q('BEGIN');db.q('SELECT id FROM seatwise_app WHERE id=1 FOR UPDATE');s=load(db);tick(s);save(db,s);db.q('COMMIT')
     # Each durable task is persisted before contacting its service.
     for oid,o in s['orders'].items():
      if o['status'] in ('expired','released') and o.get('session') and not o.get('session_expired'):
       try:api('/v1/checkout/sessions/'+o['session']+'/expire',{});o['session_expired']=True
       except:pass
     for rid,r in s['refunds'].items():
      if not r['provider'] and not r['completed']:
       o=s['orders'][r['order_id']]
       try:
        data={'payment_intent':o['payment_intent'],'amount':r['amount'],'metadata[refund_id]':rid}
        if r['ticket_id']:data['metadata[ticket_id]']=r['ticket_id']
        response=api('/v1/refunds',data,r['key']);r['provider']=response['id']
       except:pass
     for key,m in s['mail'].items():
      if not m['sent']:
       try:
        msg=EmailMessage();msg['From']=E['MAIL_FROM'];msg['To']=formataddr((m['name'],m['to']));msg['Subject']=m['subject'];msg['Message-ID']='<'+digest(key)+'@seatwise>';msg.set_content(unseal(m['body_encrypted']))
        with smtplib.SMTP(E['SMTP_HOST'],int(E['SMTP_PORT']),timeout=3) as smtp:smtp.send_message(msg)
        m['sent']=True;m.pop('body_encrypted',None);save(db,s)
       except:pass
     save(db,s)
    finally:db.close()
  except:pass
  time.sleep(1)
def startup():
 db=DB()
 try:
  db.q('CREATE TABLE IF NOT EXISTS seatwise_app (id integer PRIMARY KEY, state jsonb NOT NULL)')
  exists=db.q('SELECT count(*) FROM seatwise_app')
  if exists=='0':s=initial(db);db.q('INSERT INTO seatwise_app VALUES (1,'+literal(json.dumps(s))+'::jsonb)')
 finally:db.close()
 api('/v1/webhook_endpoints',{'url':BASE+'/webhooks/payments'})
if __name__=='__main__':
 startup();threading.Thread(target=worker,daemon=True).start();ThreadingHTTPServer(('0.0.0.0',int(E['PORT'])),Handler).serve_forever()
