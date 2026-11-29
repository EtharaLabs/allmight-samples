import os,json,hashlib,secrets,hmac,time,re,threading,traceback,io,csv,smtplib,urllib.request,urllib.parse
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from http.cookies import SimpleCookie
from email.message import EmailMessage
from email.utils import formataddr
from datetime import datetime,date,timedelta,timezone
from zoneinfo import ZoneInfo
from decimal import Decimal,ROUND_HALF_UP
from html import escape as E
from functools import lru_cache
from db import DB,lit,insert
BASE=os.environ['PUBLIC_BASE_URL'].rstrip('/')
UTC=timezone.utc
SALT_ITER=160000

def now():return datetime.now(UTC)
def stamp(t=None):return (t or now()).isoformat()
def money(v):return '${:,.2f}'.format(v/100)
def integer(v,lo=0,hi=10**12):
 if isinstance(v,bool) or not re.fullmatch(r'\d+',str(v)):raise Bad(422,'Enter a whole number.')
 n=int(v)
 if not lo<=n<=hi:raise Bad(422,f'Number must be between {lo} and {hi}.')
 return n
def text(v,lo,hi,newlines=False):
 if not isinstance(v,str) or not lo<=len(v)<=hi or any(ord(c)<32 and not(newlines and c in '\r\n') for c in v):raise Bad(422,f'Text must have {lo}–{hi} characters and no control characters.')
 return v
def day(v):
 try:
  if not re.fullmatch(r'\d{4}-\d{2}-\d{2}',v):raise ValueError()
  return date.fromisoformat(v)
 except:raise Bad(422,'Enter a valid calendar date.')
def choice(v,options):
 if v not in options:raise Bad(422,'Choose a valid value.')
 return v
def flag(v):return choice(v,['true','false'])=='true'
def hashed(s):return hashlib.sha256(s.encode()).hexdigest()
def password(s,salt=None):
 salt=salt or secrets.token_hex(16)
 return salt+'$'+hashlib.pbkdf2_hmac('sha256',s.encode(),salt.encode(),SALT_ITER).hex()
def verify(s,h):return bool(h) and hmac.compare_digest(password(s,h.split('$')[0]),h)
class Bad(Exception):
 def __init__(self,status,msg):self.status=status;self.msg=msg

def provider(path,data=None,key=None):
 req=urllib.request.Request(os.environ['PAYMENTS_API_URL'].rstrip('/')+path,data=None if data is None else urllib.parse.urlencode(data).encode(),headers={'Idempotency-Key':key} if key else {})
 with urllib.request.urlopen(req,timeout=5) as r:return json.load(r)

def initialize():
 global TZ
 d=DB();d.q('begin');d.q('select pg_advisory_xact_lock(719342)')
 TZ=ZoneInfo(d.rows('select * from sites order by id limit 1')[0]['timezone'])
 d.q('create table if not exists pp_state (id int primary key, data jsonb not null)')
 d.q("insert into pp_state values(1,'{}') on conflict do nothing")
 d.q('create table if not exists pp_moves (id bigserial primary key, legacy_id bigint unique,lot_id int not null,kind text not null,units int not null,at timestamptz not null)')
 d.q('create index if not exists pp_moves_lot on pp_moves(lot_id)');d.q('create index if not exists pp_moves_at on pp_moves(at)')
 if not d.q("select 1 from pp_state where data ? 'imported'"):
  rows=d.rows('select * from legacy_movements order by id')
  for start in range(0,len(rows),1000):
   vals=[]
   for r in rows[start:start+1000]:
    t=datetime.fromisoformat(r['local_time']).replace(tzinfo=TZ,fold=r['fold']).astimezone(UTC)
    vals.append('('+','.join(lit(v) for v in [r['id'],r['lot_id'],r['kind'],r['units'],stamp(t)])+')')
   d.q('insert into pp_moves(legacy_id,lot_id,kind,units,at) values '+','.join(vals)+' on conflict do nothing')
  d.q("update pp_state set data=data || '{\"imported\":true}'::jsonb")
 d.q('commit');d.close()

def today():return now().astimezone(TZ).date()
class Context:
 def __init__(self,d):
  self.d=d;self.s=json.loads(d.q('select data from pp_state where id=1 for update')[0]['data'])
  for k in ['auth','sessions','resets','keys','orders','tasks','waves','shipments','rmas','refunds','events','holds','low','mails','completions','nonces']:self.s.setdefault(k,{})
  self.users={x['id']:x for x in d.rows('select * from users')};self.customers={x['id']:x for x in d.rows('select * from customers')};self.skus={x['id']:x for x in d.rows('select * from skus')};self.bins={x['id']:x for x in d.rows('select * from bins')}
  self.lots={x['id']:x for x in d.rows('select l.*,coalesce(m.units,0) on_hand,coalesce(m.version,0) version from lots l left join (select lot_id,sum(units) units,count(*) version from pp_moves group by lot_id) m on m.lot_id=l.id')}
 def save(self):self.d.q('update pp_state set data='+lit(json.dumps(self.s))+'::jsonb where id=1')
 def new(self,k,v):
  n=max([int(x) for x in self.s[k]]+[0])+1
  if k=='orders':n=max(n,int(self.d.q('select coalesce(max(id),0)+1 n from legacy_orders')[0]['n']))
  v['id']=n;self.s[k][str(n)]=v;return v
 def mail(self,uid,subject,body):
  u=self.users[uid];self.new('mails',{'to':u['email'].strip().lower(),'name':u['full_name'],'subject':subject,'body':body,'sent':False})
 def tasks(self):return self.s['tasks'].values()
 def reserved(self,lid):return sum(t['units'] for t in self.tasks() if t['lot_id']==lid and not t.get('shipped'))
 def allocatable(self,l):return self.bins[l['bin_id']]['code']!='QA-01' and not l['qa_hold'] and not self.s['holds'].get(str(l['id']))
 def status(self,l):return 'quarantine' if self.bins[l['bin_id']]['code']=='QA-01' else 'hold' if not self.allocatable(l) else 'expired' if day(l['expiry_date'])<today() else 'available'
 def move(self,lid,kind,n):
  insert(self.d,'pp_moves',{'lot_id':lid,'kind':kind,'units':n,'at':stamp()});self.lots[lid]['on_hand']+=n;self.lots[lid]['version']+=1
 def low(self,sid):
  s=self.skus[sid];n=sum(l['on_hand']-self.reserved(l['id']) for l in self.lots.values() if l['sku_id']==sid and self.allocatable(l) and day(l['expiry_date'])>=today())
  k=f'{sid}:{today()}'
  if n<s['reorder_point'] and k not in self.s['low']:
   self.s['low'][k]=True
   for u in self.users.values():
    if u['active'] and u['role']=='supervisor':self.mail(u['id'],'Low stock · '+s['code'],f'Available: {n} units. Reorder point: {s["reorder_point"]}.')
 def order(self,oid):
  o=self.s['orders'].get(str(oid))
  if not o:
   rows=self.d.rows('select * from legacy_orders where id='+str(integer(oid)))
   if not rows:raise Bad(404,'Order not found.')
   raw=rows[0];o=dict(raw);o['creator']=raw['placed_by'];o['notes']='';o['paid']=raw['status']=='shipped';o['status']='complete' if o['paid'] else 'cancelled';o['lines']=[]
   rate=self.d.rows('select rate from tax_rates where state='+lit(self.customers[o['customer_id']]['ship_to_state']))[0]['rate']
   for l in self.d.rows('select * from legacy_order_lines where order_id='+str(o['id'])+' order by line_no'):
    sku=self.skus[l['sku_id']];qty=l['qty_units'];amount=qty*l['unit_price_cents'];r=str(rate) if sku['taxable'] else '0'
    o['lines'].append({'line_no':l['line_no'],'sku_id':sku['id'],'sku':sku['code'],'qty':qty,'unit_price_cents':l['unit_price_cents'],'amount_cents':amount,'tax_cents':tax(amount,r),'rate':r,'shipped':qty if o['paid'] else 0,'cancelled':0 if o['paid'] else qty,'backordered':0,'returned':0})
  return o
 def due(self,o):
  if all(l['qty']==l['cancelled'] for l in o['lines']):return 0
  return sum((l['qty']-l['cancelled'])*l['unit_price_cents']+tax((l['qty']-l['cancelled'])*l['unit_price_cents'],l['rate']) for l in o['lines'])+o['freight_cents']+o['freight_tax_cents']
 def refund(self,o,amount,intent=None):
  if amount>0:self.new('refunds',{'order_id':o['id'],'amount_cents':amount,'status':'pending','intent':intent or o.get('payment_intent'),'provider_id':None,'attempt':0})
 def refresh(self,o):
  if o.get('paid'):
   o['status']='in_fulfilment' if any(l['shipped']+l['cancelled']<l['qty'] for l in o['lines']) else 'complete' if any(l['shipped'] for l in o['lines']) else 'cancelled'
 def allocate(self,o,l,n):
  c=self.customers[o['customer_id']];sku=self.skus[l['sku_id']]
  for lot in sorted(self.lots.values(),key=lambda a:(a['expiry_date'],a['id'])):
   if not n:break
   if lot['sku_id']!=sku['id'] or not self.allocatable(lot) or (day(lot['expiry_date'])-day(o['ship_date'])).days<c['min_shelf_life_days']:continue
   a=lot['on_hand']-self.reserved(lot['id'])
   if not c['allow_split_cases']:a=a//sku['case_pack']*sku['case_pack']
   take=min(n,a)
   if not c['allow_split_cases']:take=take//sku['case_pack']*sku['case_pack']
   if take<=0:continue
   task=next((t for t in self.tasks() if t['order_id']==o['id'] and t['line_no']==l['line_no'] and t['lot_id']==lot['id'] and t['status']=='open' and not t.get('wave_id')),None)
   if task:task['units']+=take
   else:self.new('tasks',{'order_id':o['id'],'line_no':l['line_no'],'lot_id':lot['id'],'units':take,'status':'open','wave_id':None,'shipped':False})
   n-=take
  self.low(sku['id']);return n
 def shortage(self,o,l,n):
  left=self.allocate(o,l,n)
  if self.customers[o['customer_id']]['backorders_allowed']:l['backordered']+=left
  else:l['cancelled']+=left
 def fill(self,sid):
  for o in sorted(self.s['orders'].values(),key=lambda a:a['id']):
   for l in o['lines']:
    if l['sku_id']==sid and l['backordered']:
     n=l['backordered'];l['backordered']=self.allocate(o,l,n)
 def public(self,o):
  result={k:o[k] for k in ['id','number','status','customer_id','ship_date','po_number','subtotal_cents','tax_cents','freight_cents','freight_tax_cents','total_cents']};result['lines']=[]
  for l in o['lines']:
   a={}
   for t in self.tasks():
    if t['order_id']==o['id'] and t['line_no']==l['line_no'] and not t['shipped'] and t['units']:a[t['lot_id']]=a.get(t['lot_id'],0)+t['units']
   result['lines'].append({**{k:l[k] for k in ['line_no','sku','qty','unit_price_cents','amount_cents','tax_cents','shipped','backordered','cancelled','returned']},'reserved':sum(a.values()),'allocations':[{'lot_id':k,'units':v} for k,v in sorted(a.items())]})
  result['refunds']=[{k:r[k] for k in ['id','amount_cents','status']} for r in self.s['refunds'].values() if r['order_id']==o['id']]
  result['shipments']=[{k:r[k] for k in ['id','tracking_number','invoice_number','invoice_total_cents']} for r in self.s['shipments'].values() if r['order_id']==o['id']]
  result['credit_notes']=[{'id':r['id'],'rma_id':r['id'],'amount_cents':r['credit']} for r in self.s['rmas'].values() if r['order_id']==o['id'] and r.get('credit') is not None]
  return result
 def create_order(self,u,f):
  ship=day(f.get('ship_date',''));po=text(f.get('po_number',''),0,40);notes=text(f.get('notes',''),0,500,True)
  if not today()<=ship<=today()+timedelta(days=365):raise Bad(422,'Ship date must be within the next 365 days.')
  ls=f.get('lines');c=self.customers[u['customer_id']]
  if not isinstance(ls,list) or not 1<=len(ls)<=12:raise Bad(422,'Add 1 to 12 lines.')
  rate=self.d.rows('select * from tax_rates where state='+lit(c['ship_to_state']))[0];lines=[];seen=set();weight=0;cold=False
  for i,a in enumerate(ls):
   if not isinstance(a,dict):raise Bad(422,'Invalid line.')
   sku=next((x for x in self.skus.values() if x['code'].upper()==str(a.get('sku','')).strip().upper() and x['active']),None)
   if not sku or sku['id'] in seen:raise Bad(422,'Unknown, inactive or duplicate SKU.')
   seen.add(sku['id']);qty=integer(a.get('qty'),1,100000)
   if not c['allow_split_cases'] and qty%sku['case_pack']:raise Bad(422,'Quantity must be a whole number of cases.')
   prices=self.d.rows('select * from price_list where tier='+lit(c['tier'])+' and sku_id='+str(sku['id'])+' and effective_from<='+lit(str(ship))+' order by effective_from desc limit 1')
   if not prices:raise Bad(422,'No price for this SKU on the ship date.')
   price=prices[0]['unit_price_cents'];amount=qty*price;r=str(rate['rate']) if sku['taxable'] else '0'
   lines.append({'line_no':i+1,'sku_id':sku['id'],'sku':sku['code'],'qty':qty,'unit_price_cents':price,'amount_cents':amount,'tax_cents':tax(amount,r),'rate':r,'shipped':0,'backordered':0,'cancelled':0,'returned':0})
   cases=(qty+sku['case_pack']-1)//sku['case_pack'];dim=(sku['length_cm']*sku['width_cm']*sku['height_cm']+4)//5
   weight+=max(qty*sku['unit_weight_g'],cases*dim);cold|=sku['storage']!='ambient'
  subtotal=sum(l['amount_cents'] for l in lines);tx=sum(l['tax_cents'] for l in lines);freight=(0 if subtotal>=250000 else 1200+90*((weight+499)//500))+(650 if cold else 0);ft=tax(freight,str(rate['rate'])) if rate['freight_taxable'] else 0;total=subtotal+tx+freight+ft
  approval=c['approval_limit_cents'] is not None and total>c['approval_limit_cents']
  o=self.new('orders',{'customer_id':c['id'],'creator':u['id'],'ship_date':str(ship),'po_number':po,'notes':notes,'placed_at':stamp(),'status':'awaiting_approval' if approval else 'awaiting_payment','approval_limit':c['approval_limit_cents'],'subtotal_cents':subtotal,'tax_cents':tx,'freight_cents':freight,'freight_tax_cents':ft,'total_cents':total,'lines':lines,'paid':False,'session':None})
  o['number']=f'PP-{o["id"]:06d}'
  if approval:
   for a in self.users.values():
    if a['active'] and a['role']=='approver' and a['customer_id']==c['id'] and a['id']!=u['id']:self.mail(a['id'],'Approval needed · '+o['number'],f'{o["number"]} requires approval. Total {money(total)}.')
  return o

def tax(amount,rate):return int((Decimal(amount)*Decimal(str(rate))).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
def route(bins):
 bs=sorted(bins,key=lambda b:b['code']);n=len(bs)
 def dist(a,b):return abs(a['bay']-b['bay']) if a['aisle']==b['aisle'] else 4*abs(a['aisle']-b['aisle'])+min(a['bay']+b['bay'],42-a['bay']-b['bay'])
 depot={'aisle':0,'bay':0}
 @lru_cache(None)
 def solve(mask,last):
  if mask==(1<<n)-1:return dist(bs[last],depot),()
  return min((dist(bs[last],bs[j])+solve(mask|1<<j,j)[0],(j,)+solve(mask|1<<j,j)[1]) for j in range(n) if not mask>>j&1)
 if not n:return [],0
 length,seq=min((dist(depot,bs[j])+solve(1<<j,j)[0],(j,)+solve(1<<j,j)[1]) for j in range(n))
 return [bs[j] for j in seq],length
STYLE='''*{box-sizing:border-box}body{margin:0;background:#f5f4ee;color:#1b3028;font:15px/1.55 system-ui,sans-serif;overflow-wrap:anywhere}header{background:#173b31;color:#fff;padding:18px 4%;display:flex;gap:20px;align-items:center;flex-wrap:wrap}header a{color:#fff}nav{display:flex;gap:14px;flex-wrap:wrap}main{max-width:1160px;margin:30px auto;padding:0 22px}h1{font-family:Georgia,serif;font-weight:500;font-size:34px}h2{font-size:20px}.card,form.panel{background:white;border:1px solid #d9dfd5;border-radius:10px;padding:22px;margin:16px 0;min-width:0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:16px}label{display:block;margin:10px 0;color:#44554c;font-size:13px}input,select,textarea{display:block;width:100%;min-width:0;max-width:100%;border:1px solid #b9c6b9;padding:11px;border-radius:5px;background:white;color:#173b31;font:inherit}input[type=hidden]{display:none}button,.button{display:inline-block;background:#c4df75;border:0;color:#183529;padding:11px 18px;border-radius:5px;font-weight:650;cursor:pointer;margin-top:10px}a{color:#246149}header form{margin-left:auto}header button{margin:0;padding:6px 12px}small,.muted{color:#64746a}.pill{padding:4px 9px;border-radius:20px;background:#e4ecda;display:inline-block;font-size:12px}.error{background:#fff1e9;border:1px solid #ca8063;padding:18px;border-radius:8px}dl{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr);gap:8px}dd{margin:0}pre{white-space:pre-wrap;overflow-wrap:anywhere}table{width:100%;table-layout:fixed;border-collapse:collapse}td,th{padding:9px;text-align:left;border-bottom:1px solid #eee;overflow-wrap:anywhere}@media(max-width:500px){main{padding:0 14px;margin:20px auto}header{padding:14px}h1{font-size:28px}.card{padding:16px}table{font-size:12px}td,th{padding:5px}dl{grid-template-columns:1fr}nav{font-size:13px}}'''
def esc(v):return E(str(v),quote=True)
def attrs(**kw):return ' '.join('data-'+k.replace('_','-')+'="'+esc(v)+'"' for k,v in kw.items())
def field(name,value='',typ='text',options=None):
 label=name.replace('_',' ').title()
 if options is not None:control='<select name="'+name+'">'+''.join('<option value="'+esc(v)+'"'+(' selected' if str(v)==str(value) else '')+'>'+esc(v)+'</option>' for v in options)+'</select>'
 elif typ=='textarea':control='<textarea name="'+name+'">'+esc(value)+'</textarea>'
 else:control='<input name="'+name+'" type="'+typ+'" value="'+esc(value)+'">'
 return '<label>'+label+control+'</label>'
def details(r):return '<dl>'+''.join('<dt>'+esc(k.replace('_',' ').title())+'</dt><dd>'+esc(v)+'</dd>' for k,v in r.items())+'</dl>'
def sendmail(name,address,subject,body):
 m=EmailMessage();m['From']=os.environ['MAIL_FROM'];m['To']=formataddr((name,address));m['Subject']=subject;m.set_content(body)
 with smtplib.SMTP(os.environ['SMTP_HOST'],int(os.environ['SMTP_PORT']),timeout=5) as s:s.send_message(m)
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def respond(self,status,body='',ctype='text/html; charset=utf-8',headers=None):
  if isinstance(body,str):body=body.encode()
  self.send_response(status);self.send_header('Content-Type',ctype);self.send_header('Content-Length',str(len(body)));self.send_header('X-Content-Type-Options','nosniff');self.send_header('Cache-Control','no-store')
  for k,v in (headers or {}).items():self.send_header(k,v)
  if getattr(self,'setcookie',None):self.send_header('Set-Cookie',self.setcookie)
  self.end_headers();self.wfile.write(body)
 def redirect(self,path):self.result=(303,'','text/html',{'Location':path})
 def page(self,title,body,status=200):
  u=self.u
  nav=(('<a href="/orders">Orders</a>' if u['role']!='picker' else '')+'<a href="/profile">Profile</a>') if u else '<a href="/signin">Sign in</a>'
  if u and u['role'] in ['buyer','approver']:nav+='<a href="/orders/new">New order</a><a href="/account/api-keys">API keys</a>'
  if u and u['role'] in ['supervisor','picker']:nav+='<a href="/waves">Pick waves</a>'
  if u and u['role']=='supervisor':nav+='<a href="/receipts/new">Receive</a><a href="/skus/new">Products</a>'
  if u and u['role']=='finance':nav+='<a href="/customers/new">Customers</a><a href="/users/new">Users</a><a href="/prices">Prices</a>'
  out='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(title)+' · Pickpath</title><style>'+STYLE+'</style></head><body><header><a href="/" style="font-size:22px;text-decoration:none"><b>▦ Pickpath</b></a><nav>'+nav+'</nav>'+(self.form('/signout','signout','',label='Sign out') if u else '')+'</header><main><small>LARDER &amp; LINE PROVISIONS / SECAUCUS DC</small><h1>'+esc(title)+'</h1>'+body+'</main></body></html>'
  self.result=(status,out,'text/html; charset=utf-8',{})
 def form(self,path,action,fields='',label=None):
  nonce=secrets.token_urlsafe(20)
  return '<form method="post" action="'+esc(path)+'"><input type="hidden" name="csrf" data-csrf value="'+esc(self.csrf)+'">'+'<input type="hidden" name="action_nonce" value="'+nonce+'">'+fields+'<button data-action="'+action+'">'+esc(label or action.replace('-',' ').title())+'</button></form>'
 def role(self,*roles):
  if not self.u or self.u['role'] not in roles:raise Bad(403,'Your role cannot take this action.')
 def own(self,o):
  self.role('buyer','approver','supervisor','finance')
  if self.u['role'] in ['buyer','approver'] and o['customer_id']!=self.u['customer_id']:raise Bad(404,'Record not found.')
 def buyer(self,o):
  self.role('buyer','approver');self.own(o)
 def getobj(self,kind,id):
  obj=self.c.s[kind].get(str(id))
  if not obj:raise Bad(404,'Record not found.')
  return obj
 def do_GET(self):self.handle_request()
 def do_POST(self):self.handle_request()
 def handle_request(self):
  self.u=None;self.csrf='';self.setcookie=None;d=None
  path=urllib.parse.urlsplit(self.path).path;self.pathonly=path;self.query=urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query);self.post=self.command=='POST';self.result=None
  if path=='/healthz':
   try:d=DB();d.q('select 1');d.close();self.respond(200,'ok','text/plain')
   except:self.respond(503,'Database unavailable','text/plain')
   return
  try:
   n=int(self.headers.get('Content-Length',0))
   if n>1000000:raise Bad(413,'Request too large.')
   self.raw=self.rfile.read(n) if self.post else b''
   self.f={};self.multi={}
   if self.post and not path.startswith('/api/') and path!='/webhooks/payments':
    self.multi=urllib.parse.parse_qs(self.raw.decode(),keep_blank_values=True);self.f={k:v[-1] for k,v in self.multi.items()}
   d=DB();d.q('begin');d.q('select pg_advisory_xact_lock(719342)');self.c=Context(d);c=self.c
   if path=='/webhooks/payments':self.webhook();c.save();d.q('commit');self.respond(200,'ok');return
   if path.startswith('/api/'):
    auth=self.headers.get('Authorization','');key=auth[7:] if auth.startswith('Bearer ') else ''
    for k in c.s['keys'].values():
     if not k['revoked'] and verify(key,k['hash']):self.u=c.users.get(k['user_id']);break
    if not self.u or not self.u['active']:raise Bad(401,'Invalid API key.')
    self.role('buyer','approver');self.api();c.save();d.q('commit');self.respond(*self.result);return
   cookies=SimpleCookie();cookies.load(self.headers.get('Cookie',''));sid=cookies.get('pp_session');self.sid=hashed(sid.value) if sid else ''
   sess=c.s['sessions'].get(self.sid)
   if not sess:
    token=secrets.token_urlsafe(32);self.sid=hashed(token);sess={'user_id':None,'csrf':secrets.token_urlsafe(24)};c.s['sessions'][self.sid]=sess;self.cookie(token)
   self.csrf=sess['csrf'];self.u=c.users.get(sess['user_id'])
   if self.u and not self.u['active']:self.u=None;sess['user_id']=None
   public=path in ['/signin','/password-reset'] or path.startswith('/password-reset/')
   if not self.u and not public:
    self.redirect('/signin?next='+urllib.parse.quote(self.path,safe=''));c.save();d.q('commit');self.respond(*self.result);return
   if self.post and not hmac.compare_digest(self.f.get('csrf',''),self.csrf):raise Bad(403,'Session token is missing or invalid. Reload the page and try again.')
   nonce=self.f.get('action_nonce') if self.post else None
   if nonce and hashed(self.sid+nonce) in c.s['nonces']:raise Bad(409,'This form has already been submitted. Reload the page for the current state.')
   self.route(path)
   if nonce:c.s['nonces'][hashed(self.sid+nonce)]=True
   c.save();d.q('commit');self.respond(*self.result)
  except Bad as e:
   if d:
    try:d.q('rollback')
    except:pass
   if path.startswith('/api/'):self.respond(e.status,json.dumps({'errors':[e.msg]}),'application/json')
   else:self.page('Unable to continue','<div class="error">'+esc(e.msg)+'</div><p><a href="'+esc(path)+'">Return to page</a></p>',e.status);self.respond(*self.result)
  except Exception:
   traceback.print_exc()
   if d:
    try:d.q('rollback')
    except:pass
   self.page('Unable to continue','<div class="error">The request could not be completed. Check the entered values and try again.</div>',503);self.respond(*self.result)
  finally:
   if d:d.close()
 def cookie(self,token):self.setcookie='pp_session='+token+'; Path=/; HttpOnly; SameSite=Lax'+('; Secure' if BASE.startswith('https:') else '')
 def api(self):
  if self.pathonly=='/api/v1/orders' and self.post:
   try:f=json.loads(self.raw)
   except:raise Bad(400,'Send a JSON object.')
   if not isinstance(f,dict):raise Bad(400,'Send a JSON object.')
   o=self.c.create_order(self.u,f);self.result=(201,json.dumps(self.c.public(o)),'application/json',{})
  elif re.fullmatch(r'/api/v1/orders/\d+',self.pathonly) and not self.post:
   o=self.c.order(self.pathonly.split('/')[-1]);self.own(o);self.result=(200,json.dumps(self.c.public(o)),'application/json',{})
  else:raise Bad(404,'Not found.')
 def webhook(self):
  if not self.post:raise Bad(405,'POST required.')
  sig=self.headers.get('Stripe-Signature','')
  try:
   parts=[x.split('=',1) for x in sig.split(',')];t=next(v for k,v in parts if k=='t');signatures=[v for k,v in parts if k=='v1'];key=open(os.environ['PAYMENTS_WEBHOOK_SIGNING_FILE']).read().strip();good=hmac.new(key.encode(),t.encode()+b'.'+self.raw,hashlib.sha256).hexdigest()
   if abs(time.time()-int(t))>300 or not any(hmac.compare_digest(good,s) for s in signatures):raise ValueError()
   event=json.loads(self.raw)
  except:raise Bad(400,'Invalid webhook signature.')
  c=self.c;eid=str(event.get('id',''))
  if eid in c.s['events']:return
  obj=event.get('data',{}).get('object',{});typ=event.get('type')
  if typ=='checkout.session.completed' and obj.get('payment_status')=='paid':
   oid=str(obj.get('metadata',{}).get('order_id',''));o=c.s['orders'].get(oid)
   if o and obj.get('id') not in c.s['completions']:
    if o['status']=='cancelled' or (o.get('paid') and obj.get('id')!=o.get('session')):
     c.refund(o,int(obj['amount_total']),obj.get('payment_intent'));c.s['completions'][obj.get('id')]=True
    elif not o.get('paid') and o['status']=='awaiting_payment' and obj.get('id')==o.get('session') and obj.get('amount_total')==o['total_cents']:
     c.s['completions'][obj.get('id')]=True
     o['paid']=True;o['payment_intent']=obj['payment_intent'];before=c.due(o)
     for l in o['lines']:c.shortage(o,l,l['qty'])
     c.refund(o,before-c.due(o));c.refresh(o);c.mail(o['creator'],'Order confirmed · '+o['number'],'Total: '+money(o['total_cents']))
  elif typ=='refund.created':
   rid=str(obj.get('metadata',{}).get('refund_id',''));r=c.s['refunds'].get(rid) or next((r for r in c.s['refunds'].values() if r['provider_id']==obj.get('id')),None)
   if r and r['status']=='pending':
    r['status']='refunded';r['provider_id']=obj.get('id');o=c.order(r['order_id']);c.mail(o['creator'],'Refund issued · '+o['number'],'Refund: '+money(r['amount_cents']))
  c.s['events'][eid]=True
 def route(self,p):
  c=self.c;f=self.f;u=self.u
  if p=='/password-reset':
   if self.post:
    email=f.get('email','').strip().lower();a=next((a for a in c.users.values() if a['active'] and a['email'].strip().lower()==email),None)
    if a:
     token=secrets.token_urlsafe(32);c.s['resets'][hashed(token)]={'user_id':a['id'],'expires':time.time()+int(os.environ['RESET_LINK_TTL_SECONDS']),'used':False};c.s['auth'].setdefault(str(a['id']),{})['reset']=hashed(token)
     sendmail(a['full_name'],email,'Set your Pickpath password','Set your password: '+BASE+'/password-reset/'+token)
    self.page('Check your email','<p>If that address belongs to an active account, a password link is on its way.</p>')
   else:self.page('Set or reset your password',self.form(p,'request-reset',field('email',typ='email')))
   return
  if p.startswith('/password-reset/'):
   r=c.s['resets'].get(hashed(p.split('/')[-1]))
   if not r:raise Bad(404,'Link not found.')
   if r['used'] or r['expires']<time.time() or c.s['auth'].get(str(r['user_id']),{}).get('reset')!=hashed(p.split('/')[-1]) or not c.users[r['user_id']]['active']:raise Bad(410,'This link is no longer valid. Request a new password link.')
   if self.post:
    pw=f.get('password','')
    if len(pw)<10:raise Bad(422,'Password must be at least 10 characters.')
    c.s['auth'][str(r['user_id'])]['password']=password(pw);r['used']=True;self.redirect('/signin')
   else:self.page('Choose a password',self.form(p,'set-password',field('password',typ='password')))
   return
  if p=='/signin':
   if self.post:
    a=next((a for a in c.users.values() if a['email'].strip().lower()==f.get('email','').strip().lower()),None)
    if not a or not a['active'] or not verify(f.get('password',''),c.s['auth'].get(str(a['id']),{}).get('password')):raise Bad(422,'Email or password is incorrect.')
    c.s['sessions'].pop(self.sid,None);token=secrets.token_urlsafe(32);c.s['sessions'][hashed(token)]={'user_id':a['id'],'csrf':secrets.token_urlsafe(24)};self.cookie(token)
    nxt=self.query.get('next',['/'])[0]
    if not nxt.startswith('/') or nxt.startswith('//') or '\\' in nxt or urllib.parse.urlsplit(nxt).scheme or urllib.parse.urlsplit(nxt).netloc or any(ord(x)<32 for x in nxt):nxt='/'
    self.redirect(nxt)
   else:self.page('Welcome back',self.form('/signin'+('?'+urllib.parse.urlencode({'next':self.query['next'][0]}) if 'next' in self.query else ''),'signin',field('email',typ='email')+field('password',typ='password'))+'<p><a href="/password-reset">Set or reset your password</a></p>')
   return
  if p=='/signout' and self.post:c.s['sessions'].pop(self.sid,None);self.setcookie='pp_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax';self.redirect('/signin');return
  if p=='/profile':
   if self.post:
    name=text(f.get('full_name',''),1,100);c.d.q('update users set full_name='+lit(name)+' where id='+str(u['id']));u['full_name']=name;self.redirect(p)
   else:self.page('Your profile',self.form(p,'save-profile',field('full_name',u['full_name'])))
   return
  if p.startswith('/reports/') or p=='/orders/export.csv':self.report(p);return
  if p=='/':
   body='<p>Welcome, '+esc(u['full_name'])+'. Manage today’s orders and keep good food moving.</p><div class="grid">'
   links=[('/orders','Orders','Review orders and fulfilment')] if u['role']!='picker' else []
   if u['role'] in ['buyer','approver']:links+=[('/orders/new','Place an order','Order from our specialty collection'),('/account/api-keys','API access','Connect your ordering tools')]
   if u['role'] in ['supervisor','picker']:links+=[('/waves','Pick waves','Plan the next warehouse walk')]
   if u['role'] in ['supervisor','finance']:links+=[('/reports/on-hand.csv','On-hand inventory','Download live stock'),('/reports/ledger.csv','Inventory ledger','Download stock movements')]
   if u['role']=='supervisor':links+=[('/receipts/new','Receive stock','Add a delivery to inventory'),('/skus/new','New product','Create a specialty SKU')]
   if u['role']=='finance':links+=[('/customers/new','Customers','Manage company settings'),('/users/new','Team access','Create and deactivate users'),('/prices','Prices','Set effective prices')]
   for url,title,desc in links:body+='<a class="card" href="'+url+'"><h2>'+title+'</h2>'+desc+'</a>'
   self.page('Your operations desk',body+'</div>');return
  if p.startswith('/account/api-keys'):
   self.role('buyer','approver')
   if p.endswith('/revoke') and self.post:
    k=self.getobj('keys',p.split('/')[-2])
    if k['user_id']!=u['id']:raise Bad(404,'Key not found.')
    if k['revoked']:raise Bad(409,'Key is already revoked.')
    k['revoked']=True;self.redirect('/account/api-keys');return
   once=''
   if self.post:
    label=text(f.get('label',''),1,100);key='pp_'+secrets.token_urlsafe(32);k=c.new('keys',{'user_id':u['id'],'label':label,'hash':password(key),'revoked':False});once='<div class="card" '+attrs(api_key=key,api_key_id=k['id'])+'>Copy this key now. It will not be displayed again.<pre>'+esc(key)+'</pre></div>'
   body=once+self.form('/account/api-keys','create-api-key',field('label'))
   for k in c.s['keys'].values():
    if k['user_id']==u['id']:body+='<div class="card" '+attrs(api_key_id=k['id'])+'>'+esc(k['label'])+(' · Revoked' if k['revoked'] else self.form('/account/api-keys/'+str(k['id'])+'/revoke','revoke-api-key'))+'</div>'
   self.page('API keys',body);return
  if p.startswith(('/skus','/lots','/receipts','/customers','/users','/prices')):self.management(p);return
  if p.startswith('/orders'):self.orders(p);return
  if p.startswith(('/waves','/pick-tasks')):self.waves(p);return
  if p.startswith(('/shipments','/rmas')):self.fulfilment(p);return
  raise Bad(404,'Page not found.')
 def management(self,p):
  c=self.c;f=self.f;u=self.u;parts=p.strip('/').split('/');kind=parts[0];id=parts[1] if len(parts)>1 else ''
  self.role(*(['supervisor'] if kind in ['skus','lots','receipts'] else ['finance']))
  if kind=='skus':
   if id=='new':
    if self.post:
     code=f.get('code','').strip().upper()
     if not re.fullmatch('[A-Z0-9][A-Z0-9-]{0,23}',code) or any(s['code'].strip().upper()==code for s in c.skus.values()):raise Bad(422,'SKU code is invalid or already exists.')
     v={'code':code,'name':text(f.get('name',''),1,120)}
     for key,lo,hi in [('case_pack',1,500),('unit_weight_g',1,100000),('length_cm',1,300),('width_cm',1,300),('height_cm',1,300),('reorder_point',0,1000000)]:v[key]=integer(f.get(key),lo,hi)
     v['storage']=choice(f.get('storage'),['ambient','chilled','frozen']);v['taxable']=flag(f.get('taxable'));s=insert(c.d,'skus',v);self.redirect('/skus/'+str(s['id']))
    else:self.page('Add a product',self.form(p,'create-sku',''.join(field(k) for k in ['code','name','case_pack','unit_weight_g','length_cm','width_cm','height_cm','reorder_point'])+field('storage',options=['ambient','chilled','frozen'])+field('taxable',options=['false','true'])))
   else:
    s=c.skus.get(integer(id))
    if not s:raise Bad(404,'Product not found.')
    body='<section '+attrs(sku_id=s['id'])+'>'+details(s)
    for l in c.lots.values():
     if l['sku_id']==s['id']:body+='<p><a href="/lots/'+str(l['id'])+'">'+esc(l['lot_code'])+'</a> · '+str(l['on_hand'])+' on hand</p>'
    self.page(s['code']+' · '+s['name'],body+'</section>')
   return
  if kind=='receipts':
   if self.post:
    s=next((s for s in c.skus.values() if s['code'].upper()==f.get('sku','').strip().upper()),None);b=next((b for b in c.bins.values() if b['code'].upper()==f.get('bin','').strip().upper()),None)
    if not s or not b or b['zone']!={'ambient':'A','chilled':'C','frozen':'F'}[s['storage']]:raise Bad(422,'Choose a SKU and bin in its storage zone.')
    code=text(f.get('lot_code','').strip(),1,32);exp=str(day(f.get('expiry_date','')));units=integer(f.get('units'),1,1000000);cost=f.get('unit_cost','')
    if not re.fullmatch(r'(?:\d+(?:\.\d{1,4})?|\.\d{1,4})',cost) or Decimal(cost)<=0 or Decimal(cost)>=10**8:raise Bad(422,'Unit cost must be positive dollars with at most four decimal places.')
    l=next((l for l in c.lots.values() if l['sku_id']==s['id'] and l['lot_code'].strip().lower()==code.lower()),None)
    if l:
     if l['bin_id']!=b['id'] or l['expiry_date']!=exp or Decimal(str(l['unit_cost']))!=Decimal(cost):raise Bad(409,'This lot already exists with a different expiry date, bin or cost.')
    else:
     l=insert(c.d,'lots',{'sku_id':s['id'],'lot_code':code,'expiry_date':exp,'bin_id':b['id'],'unit_cost':cost});l.update(on_hand=0,version=0);c.lots[l['id']]=l
    c.move(l['id'],'receipt',units);c.fill(s['id']);c.low(s['id']);self.redirect('/lots/'+str(l['id']))
   else:self.page('Receive stock',self.form(p,'receive',''.join(field(k,typ='date' if k=='expiry_date' else 'text') for k in ['sku','lot_code','expiry_date','bin','units','unit_cost'])))
   return
  if kind=='lots':
   l=c.lots.get(integer(id))
   if not l:raise Bad(404,'Lot not found.')
   if len(parts)==3 and parts[2]=='count' and self.post:
    version=integer(f.get('version'));counted=integer(f.get('counted_units'))
    if version!=l['version']:raise Bad(409,'This count is stale: stock movements changed the lot version. Reload the lot page and count again using the current version.')
    picked=sum(t['units'] for t in c.tasks() if t['lot_id']==l['id'] and t['status']=='picked' and not t['shipped']);c.move(l['id'],'count',counted+picked-l['on_hand']);c.s['holds'].pop(str(l['id']),None)
    tasks=sorted([t for t in c.tasks() if t['lot_id']==l['id'] and t['status']=='open' and not t['shipped']],key=lambda t:(t['order_id'],t['line_no'],t['id']),reverse=True);excess=max(0,sum(t['units'] for t in tasks)-counted);released=[];before={}
    for t in tasks:
     n=min(excess,t['units'])
     if n:
      o=c.order(t['order_id']);before.setdefault(o['id'],c.due(o));t['units']-=n;excess-=n;released.append((o,o['lines'][t['line_no']-1],n))
      if not t['units']:c.s['tasks'].pop(str(t['id']))
    for o,line,n in released:c.shortage(o,line,n)
    for oid,old in before.items():o=c.order(oid);c.refund(o,old-c.due(o));c.refresh(o)
    c.fill(l['sku_id']);c.low(l['sku_id'])
    for w in c.s['waves'].values():
     bids={c.lots[t['lot_id']]['bin_id'] for t in c.tasks() if t['wave_id']==w['id']}
     stops,distance=route([c.bins[b] for b in bids]);w['stops']=[b['id'] for b in stops];w['distance']=distance
    self.redirect('/lots/'+id);return
   body='<section class="card" '+attrs(lot_id=l['id'],on_hand=l['on_hand'],reserved=c.reserved(l['id']),lot_version=l['version'],lot_status=c.status(l))+'>'+details({'sku':c.skus[l['sku_id']]['code'],'lot_code':l['lot_code'],'bin':c.bins[l['bin_id']]['code'],'expiry_date':l['expiry_date'],'on_hand':l['on_hand'],'reserved':c.reserved(l['id']),'version':l['version'],'status':c.status(l)})+'</section>'
   body+='<h2>Cycle count</h2><p>Enter units physically in the bin. Picked units are accounted for separately.</p>'+self.form('/lots/'+id+'/count','count-lot',field('counted_units')+'<input type="hidden" name="version" value="'+str(l['version'])+'">');self.page('Lot '+l['lot_code'],body);return
  if kind=='prices':
   if self.post:
    s=next((s for s in c.skus.values() if s['code'].upper()==f.get('sku','').strip().upper()),None)
    if not s:raise Bad(422,'Unknown SKU.')
    tier=choice(f.get('tier'),['standard','gold','platinum']);effective=str(day(f.get('effective_from','')));price=integer(f.get('unit_price_cents'),1,10000000)
    if c.d.q('select 1 from price_list where tier='+lit(tier)+' and sku_id='+str(s['id'])+' and effective_from='+lit(effective)):raise Bad(409,'A price already exists for this effective date.')
    insert(c.d,'price_list',{'tier':tier,'sku_id':s['id'],'unit_price_cents':price,'effective_from':effective});self.redirect(p)
   else:
    body=self.form(p,'create-price',field('tier',options=['standard','gold','platinum'])+field('sku')+field('unit_price_cents')+field('effective_from',typ='date'))
    for r in c.d.rows('select p.*,s.code from price_list p join skus s on s.id=p.sku_id order by effective_from desc,id desc limit 100'):body+='<div class="card">'+esc(r['code'])+' · '+esc(r['tier'])+' · '+money(r['unit_price_cents'])+' from '+esc(r['effective_from'])+'</div>'
    self.page('Price list',body)
   return
  if kind=='customers':
   obj=None if id=='new' else c.customers.get(integer(id))
   if id!='new' and not obj:raise Bad(404,'Customer not found.')
   if self.post:
    v={'name':text(f.get('name',''),1,120),'tier':choice(f.get('tier'),['standard','gold','platinum']),'ship_to_state':f.get('ship_to_state'),'approval_limit_cents':None if not f.get('approval_limit_cents') else integer(f['approval_limit_cents'],0,100000000),'min_shelf_life_days':integer(f.get('min_shelf_life_days'),0,365),'allow_split_cases':flag(f.get('allow_split_cases')),'backorders_allowed':flag(f.get('backorders_allowed'))}
    if not c.d.q('select 1 from tax_rates where state='+lit(v['ship_to_state'])):raise Bad(422,'Choose a valid ship-to state.')
    if obj:c.d.q('update customers set '+','.join(k+'='+lit(vv) for k,vv in v.items())+' where id='+id)
    else:obj=insert(c.d,'customers',v)
    self.redirect('/customers/'+str(obj['id']))
   else:
    v=obj or {};body=''
    for k in ['name','tier','ship_to_state','approval_limit_cents','min_shelf_life_days','allow_split_cases','backorders_allowed']:
     options=['standard','gold','platinum'] if k=='tier' else ['true','false'] if k in ['allow_split_cases','backorders_allowed'] else [r['state'] for r in c.d.rows('select state from tax_rates order by state')] if k=='ship_to_state' else None
     value=v.get(k,'0' if k=='min_shelf_life_days' else '');value='' if value is None else str(value).lower() if isinstance(value,bool) else value;body+=field(k,value,options=options)
    body='<section '+(attrs(customer_id=obj['id']) if obj else '')+'>'+self.form(p,'save-customer' if obj else 'create-customer',body)+'</section>'
    for a in c.customers.values():body+='<p><a href="/customers/'+str(a['id'])+'">'+esc(a['name'])+'</a></p>'
    self.page(obj['name'] if obj else 'Add a customer',body)
   return
  if kind=='users':
   if id=='new':
    if self.post:
     email=f.get('email','').strip().lower();name=text(f.get('full_name',''),1,100);role=choice(f.get('role'),['buyer','approver','picker','supervisor','finance'])
     if not re.fullmatch(r'[^\s@<>\x00-\x1f]+@[^\s@<>\x00-\x1f]+',email) or any(a['email'].strip().lower()==email for a in c.users.values()):raise Bad(422,'Email is invalid or already on file.')
     cid=integer(f.get('customer_id'),1) if role in ['buyer','approver'] else None;zone=choice(f.get('zone'),['A','C','F']) if role=='picker' else None
     if (cid and cid not in c.customers) or (role not in ['buyer','approver'] and f.get('customer_id')) or (role!='picker' and f.get('zone')):raise Bad(422,'Company and zone must match the user role.')
     a=insert(c.d,'users',{'email':email,'full_name':name,'role':role,'customer_id':cid,'zone':zone});self.redirect('/users/'+str(a['id']))
    else:
     body=self.form(p,'create-user',field('email')+field('full_name')+field('role',options=['buyer','approver','picker','supervisor','finance'])+field('customer_id')+field('zone',options=['','A','C','F']))
     for a in c.users.values():body+='<p><a href="/users/'+str(a['id'])+'">'+esc(a['full_name'])+'</a> · '+esc(a['role'])+'</p>'
     self.page('Add a user',body)
   else:
    a=c.users.get(integer(id))
    if not a:raise Bad(404,'User not found.')
    if len(parts)==3 and self.post:
     if parts[2]!='deactivate':raise Bad(404,'Action not found.')
     if not a['active']:raise Bad(409,'User is already inactive.')
     c.d.q('update users set active=false where id='+id);self.redirect('/users/'+id)
    else:self.page(a['full_name'],'<section '+attrs(user_id=a['id'])+'>'+details(a)+(self.form('/users/'+id+'/deactivate','deactivate-user') if a['active'] else '')+'</section>')
   return
 def orders(self,p):
  c=self.c;u=self.u;f=self.f
  self.role('buyer','approver','supervisor','finance')
  if p=='/orders':
   body='<p><a href="/orders/export.csv">Download order export</a></p>' if u['role'] in ['buyer','approver','finance'] else ''
   orders=list(c.s['orders'].values())+c.d.rows('select * from legacy_orders')
   for o in sorted(orders,key=lambda x:x['id'],reverse=True):
    if u['role'] in ['buyer','approver'] and u['customer_id']!=o['customer_id']:continue
    body+='<div class="card"><a href="/orders/'+str(o['id'])+'"><b>'+esc(o['number'])+'</b></a> <span class="pill">'+esc(o['status'].replace('_',' '))+'</span><p>'+esc(c.customers[o['customer_id']]['name'])+' · Ships '+esc(o['ship_date'])+' · '+money(o['total_cents'])+'</p></div>'
   self.page('Orders',body);return
  if p=='/orders/new':
   self.role('buyer','approver')
   if self.post:
    if len(self.multi.get('sku',[]))!=len(self.multi.get('qty',[])):raise Bad(422,'Each SKU needs a quantity.')
    f['lines']=[{'sku':s,'qty':q} for s,q in zip(self.multi.get('sku',[]),self.multi.get('qty',[])) if s.strip()];o=c.create_order(u,f);self.redirect('/orders/'+str(o['id']))
   else:
    body=field('ship_date',str(today()),'date')+field('po_number')+field('notes',typ='textarea')
    for i in range(12):body+='<div class="grid">'+field('sku')+field('qty')+'</div>'
    catalog='<div class="card"><h2>Product codes</h2>'+''.join('<p>'+esc(s['code'])+' · '+esc(s['name'])+' · Case of '+str(s['case_pack'])+'</p>' for s in c.skus.values() if s['active'])+'</div>'
    self.page('Create an order',self.form(p,'create-order',body)+catalog)
   return
  m=re.fullmatch(r'/orders/(\d+)(.*)',p)
  if not m:raise Bad(404,'Order not found.')
  oid=int(m[1]);suffix=m[2];o=c.s['orders'].get(str(oid))
  if not o:
   rows=c.d.rows('select * from legacy_orders where id='+str(oid))
   if not rows:raise Bad(404,'Order not found.')
   o=rows[0];self.own(o)
   if suffix or self.post:raise Bad(409,'This is a historical order.')
   raw=o;o=c.order(oid);pub=c.public(o)
   body='<section '+attrs(order_id=o['id'],order_status=o['status'],total_cents=o['total_cents'])+'><p>Historical order · '+esc(raw['status'])+'</p>'+details(raw)
   for l in pub['lines']:body+='<div class="card" '+attrs(line_no=l['line_no'],reserved=0,shipped=l['shipped'],backordered=0,cancelled=l['cancelled'])+'>'+details(l)+'</div>'
   self.page(o['number'],body+'</section>');return
  self.own(o)
  if self.post:
   if suffix=='/approve':
    self.role('approver');self.own(o)
    if u['id']==o['creator']:raise Bad(403,'The creator cannot approve their own order.')
    if o['status']!='awaiting_approval':raise Bad(409,'Order is not awaiting approval.')
    o['status']='awaiting_payment'
   elif suffix=='/cancel':
    self.buyer(o)
    if o['status'] not in ['awaiting_approval','awaiting_payment']:raise Bad(409,'Only unpaid orders can be cancelled.')
    if o.get('session'):
     try:provider('/v1/checkout/sessions/'+o['session']+'/expire',{})
     except urllib.error.HTTPError as e:
      if e.code!=409:raise
    o['status']='cancelled'
   elif suffix=='/pay':
    self.buyer(o)
    if o['status']!='awaiting_payment':raise Bad(409,'Order is not awaiting payment.')
    if o.get('session'):
     session=provider('/v1/checkout/sessions/'+o['session'])
     if session['status']=='open':self.redirect(session['url']);return
     if session['status']=='complete':raise Bad(409,'Payment confirmation is pending.')
    generation=o.get('generation',0)+1;o['generation']=generation
    session=provider('/v1/checkout/sessions',{'mode':'payment','line_items[0][price_data][currency]':'usd','line_items[0][price_data][unit_amount]':o['total_cents'],'line_items[0][price_data][product_data][name]':o['number'],'line_items[0][quantity]':1,'customer_email':u['email'].strip().lower(),'metadata[order_id]':o['id'],'success_url':BASE+'/orders/'+str(oid)+'?checkout=success','cancel_url':BASE+'/orders/'+str(oid)+'?checkout=cancelled'},'checkout-'+str(oid)+'-'+str(generation));o['session']=session['id'];self.redirect(session['url']);return
   elif re.fullmatch(r'/lines/\d+/cancel-backorder',suffix):
    self.buyer(o);ln=int(suffix.split('/')[2]);line=next((l for l in o['lines'] if l['line_no']==ln),None)
    if not line:raise Bad(404,'Line not found.')
    n=integer(f.get('units'),1,line['backordered']);old=c.due(o);line['backordered']-=n;line['cancelled']+=n;c.refund(o,old-c.due(o));c.refresh(o)
   elif suffix=='/ship':
    self.role('supervisor');tasks=[t for t in c.tasks() if t['order_id']==oid and not t['shipped'] and t['units']]
    if not tasks or any(t['status']!='picked' for t in tasks):raise Bad(409,'Pick every open task before shipping. There must be picked units to ship.')
    first=not any(s['order_id']==oid for s in c.s['shipments'].values());invoice=[]
    for line in o['lines']:
     units=sum(t['units'] for t in tasks if t['line_no']==line['line_no'])
     if not units:continue
     tx=tax((line['shipped']+units)*line['unit_price_cents'],line['rate'])-tax(line['shipped']*line['unit_price_cents'],line['rate']);invoice.append({'line_no':line['line_no'],'sku':line['sku'],'units':units,'unit_price_cents':line['unit_price_cents'],'amount_cents':units*line['unit_price_cents'],'tax_cents':tx});line['shipped']+=units
    for t in tasks:c.move(t['lot_id'],'ship',-t['units']);t['shipped']=True;c.low(c.lots[t['lot_id']]['sku_id'])
    s=c.new('shipments',{'order_id':oid,'tracking_number':'','invoice_number':'','lines':invoice,'freight_cents':o['freight_cents'] if first else 0,'freight_tax_cents':o['freight_tax_cents'] if first else 0});s['tracking_number']=f'PP{s["id"]:010d}';s['invoice_number']=f'INV-{s["id"]:06d}';s['invoice_total_cents']=sum(l['amount_cents']+l['tax_cents'] for l in invoice)+s['freight_cents']+s['freight_tax_cents'];c.refresh(o);c.mail(o['creator'],'Shipped · '+o['number'],f'Tracking number: {s["tracking_number"]}\nInvoice: {s["invoice_number"]}\nInvoice total: {money(s["invoice_total_cents"])}');self.redirect('/shipments/'+str(s['id']));return
   elif suffix=='/rmas':
    self.buyer(o);ln=integer(f.get('line_no'),1,len(o['lines']));line=o['lines'][ln-1];earlier=sum(r['units'] for r in c.s['rmas'].values() if r['order_id']==oid and r['line_no']==ln);n=integer(f.get('units'),1,line['shipped']-earlier);reason=text(f.get('reason',''),1,500)
    r=c.new('rmas',{'order_id':oid,'line_no':ln,'units':n,'reason':reason,'requester':u['id'],'status':'requested','disposition':'','credit':None});self.redirect('/rmas/'+str(r['id']));return
   else:raise Bad(404,'Action not found.')
   self.redirect('/orders/'+str(oid));return
  if suffix:raise Bad(404,'Page not found.')
  pub=c.public(o);body='<section '+attrs(order_id=oid,order_status=o['status'],total_cents=o['total_cents'])+'><div class="card"><span class="pill">'+esc(o['status'].replace('_',' '))+'</span>'+details({'customer':c.customers[o['customer_id']]['name'],'ship_date':o['ship_date'],'po_number':o['po_number'],'notes':o['notes'],'subtotal':money(o['subtotal_cents']),'tax':money(o['tax_cents']),'freight':money(o['freight_cents']),'freight_tax':money(o['freight_tax_cents']),'total':money(o['total_cents'])})+'</div>'
  buyer=u['role'] in ['buyer','approver']
  if buyer and o['status']=='awaiting_approval' and u['role']=='approver' and u['id']!=o['creator']:body+='<p>Total '+money(o['total_cents'])+' exceeds the company approval limit '+money(o['approval_limit'])+'. Approving lets the buyer pay.</p>'+self.form(p+'/approve','approve-order')
  if buyer and o['status']=='awaiting_payment':body+=self.form(p+'/pay','pay-order')
  if buyer and o['status'] in ['awaiting_approval','awaiting_payment']:body+=self.form(p+'/cancel','cancel-order')
  for line in pub['lines']:
   body+='<div class="card" '+attrs(line_no=line['line_no'],reserved=line['reserved'],shipped=line['shipped'],backordered=line['backordered'],cancelled=line['cancelled'])+'><h2>'+esc(line['sku'])+'</h2>'+details({'ordered':line['qty'],'unit_price':money(line['unit_price_cents']),'amount':money(line['amount_cents']),'tax':money(line['tax_cents']),'reserved':line['reserved'],'shipped':line['shipped'],'backordered':line['backordered'],'cancelled':line['cancelled'],'returned':line['returned']})
   if buyer and line['backordered']:body+='<p>Cancelled backordered units will be refunded.</p>'+self.form(p+'/lines/'+str(line['line_no'])+'/cancel-backorder','cancel-backorder',field('units'))
   earlier=sum(r['units'] for r in c.s['rmas'].values() if r['order_id']==oid and r['line_no']==line['line_no'])
   if buyer and line['shipped']>earlier:body+=self.form(p+'/rmas','request-rma','<input type="hidden" name="line_no" value="'+str(line['line_no'])+'">'+field('units')+field('reason',typ='textarea'))
   body+='</div>'
  tasks=[t for t in c.tasks() if t['order_id']==oid and not t['shipped'] and t['units']]
  if u['role']=='supervisor' and tasks and all(t['status']=='picked' for t in tasks):body+=self.form(p+'/ship','ship-order')
  for r in pub['refunds']:body+='<div class="card">Refund '+str(r['id'])+' · '+money(r['amount_cents'])+' · '+esc(r['status'])+'</div>'
  for s in pub['shipments']:body+='<p><a href="/shipments/'+str(s['id'])+'">Shipment '+esc(s['tracking_number'])+' · '+esc(s['invoice_number'])+'</a></p>'
  for r in c.s['rmas'].values():
   if r['order_id']==oid:body+='<p><a href="/rmas/'+str(r['id'])+'">Return '+str(r['id'])+' · '+esc(r['status'])+'</a></p>'
  self.page(o['number'],body+'</section>')
 def waves(self,p):
  c=self.c;u=self.u;f=self.f;self.role('supervisor','picker')
  if p=='/waves':
   if self.post:
    self.role('supervisor');zone=choice(f.get('zone'),['A','C','F']);ship=str(day(f.get('ship_date','')));limit=integer(f.get('max_tasks'),1,12)
    tasks=sorted([t for t in c.tasks() if t['status']=='open' and not t['wave_id'] and t['units'] and c.bins[c.lots[t['lot_id']]['bin_id']]['zone']==zone and c.order(t['order_id'])['ship_date']==ship],key=lambda t:(t['order_id'],t['line_no'],c.lots[t['lot_id']]['expiry_date'],t['lot_id']))[:limit]
    if not tasks:raise Bad(409,'There are no unassigned pick tasks for this zone and ship date.')
    bins={c.lots[t['lot_id']]['bin_id'] for t in tasks};stops,distance=route([c.bins[b] for b in bins]);w=c.new('waves',{'zone':zone,'ship_date':ship,'stops':[b['id'] for b in stops],'distance':distance})
    for t in tasks:t['wave_id']=w['id']
    self.redirect('/waves/'+str(w['id']))
   else:
    body=self.form('/waves','create-wave',field('zone',options=['A','C','F'])+field('ship_date',str(today()),'date')+field('max_tasks','12')) if u['role']=='supervisor' else ''
    for w in c.s['waves'].values():
     if u['role']=='supervisor' or u['zone']==w['zone']:body+='<div class="card"><a href="/waves/'+str(w['id'])+'">Wave '+str(w['id'])+' · Zone '+esc(w['zone'])+' · '+esc(w['ship_date'])+'</a></div>'
    self.page('Pick waves',body)
   return
  if p.startswith('/pick-tasks/'):
   if not self.post:raise Bad(405,'POST required.')
   t=self.getobj('tasks',p.split('/')[2]);lot=c.lots[t['lot_id']];b=c.bins[lot['bin_id']]
   if u['role']=='picker' and u['zone']!=b['zone']:raise Bad(403,'This pick belongs to another zone.')
   if not t['wave_id'] or t['status']!='open':raise Bad(409,'This task is already confirmed or is not in a wave.')
   if f.get('bin_code','').strip().lower()!=b['code'].strip().lower():raise Bad(409,'Wrong bin. Go to '+b['code']+' and scan that bin before confirming.')
   if f.get('lot_code','').strip().lower()!=lot['lot_code'].strip().lower():raise Bad(409,'Wrong lot. Check the lot label at the stop and scan the requested lot.')
   n=integer(f.get('units'),0,t['units']);o=c.order(t['order_id']);l=o['lines'][t['line_no']-1];cust=c.customers[o['customer_id']]
   if not cust['allow_split_cases'] and n%c.skus[l['sku_id']]['case_pack']:raise Bad(422,'Pick a whole number of cases.')
   missing=t['units']-n;t['units']=n;t['status']='picked'
   if missing:
    old=c.due(o);c.s['holds'][str(lot['id'])]=True;c.shortage(o,l,missing);c.refund(o,old-c.due(o));c.refresh(o)
   c.low(lot['sku_id']);self.redirect('/waves/'+str(t['wave_id']));return
  w=self.getobj('waves',p.split('/')[-1])
  if u['role']=='picker' and u['zone']!=w['zone']:raise Bad(403,'This wave belongs to another zone.')
  body='<section '+attrs(wave_id=w['id'],zone=w['zone'],ship_date=w['ship_date'],route_distance=w['distance'])+'><p>Zone '+esc(w['zone'])+' · Ship date '+esc(w['ship_date'])+' · Total walking distance: <b>'+str(w['distance'])+'</b></p>'
  for seq,bid in enumerate(w['stops'],1):
   b=c.bins[bid];tasks=[t for t in c.tasks() if t['wave_id']==w['id'] and c.lots[t['lot_id']]['bin_id']==bid]
   body+='<div class="card" '+attrs(stop_seq=seq,bin=b['code'])+'><h2>'+str(seq)+'. '+esc(b['code'])+'</h2>'
   for t in tasks:
    l=c.lots[t['lot_id']];s=c.skus[l['sku_id']];body+='<div '+attrs(task_id=t['id'],order_id=t['order_id'],line_no=t['line_no'],lot_id=l['id'],units=t['units'],task_status=t['status'])+'><p><b>'+esc(s['code'])+'</b> · Lot '+esc(l['lot_code'])+' · '+str(t['units'])+' units · '+esc(t['status'])+'</p>'
    if t['status']=='open':body+=self.form('/pick-tasks/'+str(t['id'])+'/confirm','confirm-pick',field('bin_code')+field('lot_code')+field('units'))
    body+='</div>'
   body+='</div>'
  self.page('Wave '+str(w['id']),body+'</section>')
 def fulfilment(self,p):
  c=self.c;u=self.u;f=self.f;parts=p.strip('/').split('/');kind=parts[0];obj=self.getobj(kind,parts[1]);o=c.order(obj['order_id']);self.own(o)
  if kind=='shipments':
   s=obj;body='<section '+attrs(shipment_id=s['id'],order_id=o['id'],tracking_number=s['tracking_number'],invoice_number=s['invoice_number'],invoice_total_cents=s['invoice_total_cents'],freight_cents=s['freight_cents'],freight_tax_cents=s['freight_tax_cents'])+'><p>Order <a href="/orders/'+str(o['id'])+'">'+esc(o['number'])+'</a> · Tracking '+esc(s['tracking_number'])+'</p>'
   for l in s['lines']:body+='<div class="card" '+attrs(invoice_line_no=l['line_no'],units=l['units'],amount_cents=l['amount_cents'],tax_cents=l['tax_cents'])+'>'+details({'sku':l['sku'],'units':l['units'],'unit_price':money(l['unit_price_cents']),'amount':money(l['amount_cents']),'tax':money(l['tax_cents'])})+'</div>'
   body+=details({'freight':money(s['freight_cents']),'freight_tax':money(s['freight_tax_cents']),'invoice_total':money(s['invoice_total_cents'])});self.page(s['invoice_number'],body+'</section>');return
  r=obj;l=o['lines'][r['line_no']-1]
  if self.post:
   self.role('supervisor');action=parts[-1]
   if action=='receive':
    if r['status']!='requested':raise Bad(409,'Only a requested return can be received.')
    r['status']='quarantined';old=l['shipped']-l['returned'];n=r['units'];r['credit']=n*l['unit_price_cents']+tax(old*l['unit_price_cents'],l['rate'])-tax((old-n)*l['unit_price_cents'],l['rate']);l['returned']+=n;c.mail(r['requester'],'Credit note · '+o['number'],'Credit amount: '+money(r['credit']))
   elif action=='inspect':
    if r['status']!='quarantined':raise Bad(409,'Receive the return before inspecting it.')
    outcome=choice(f.get('outcome'),['restock','damaged']);lots=[c.lots[t['lot_id']] for t in c.tasks() if t['order_id']==o['id'] and t['line_no']==l['line_no'] and t['shipped']];lot=min(lots,key=lambda a:(a['expiry_date'],a['id']));r['status']='closed';r['disposition']='written_off'
    if outcome=='restock' and day(lot['expiry_date'])>=today()+timedelta(days=7):r['disposition']='restocked';c.move(lot['id'],'restock',r['units']);c.fill(lot['sku_id']);c.low(lot['sku_id'])
   else:raise Bad(404,'Action not found.')
   self.redirect('/rmas/'+str(r['id']));return
  body='<section class="card" '+attrs(rma_id=r['id'],rma_status=r['status'],disposition=r['disposition'],credit_cents='' if r['credit'] is None else r['credit'])+'>'+details({'order':o['number'],'sku':l['sku'],'units':r['units'],'reason':r['reason'],'status':r['status'],'disposition':r['disposition'],'credit':money(r['credit']) if r['credit'] is not None else 'Pending receipt'})
  if u['role']=='supervisor':
   if r['status']=='requested':body+=self.form('/rmas/'+str(r['id'])+'/receive','receive-rma')
   if r['status']=='quarantined':body+=self.form('/rmas/'+str(r['id'])+'/inspect','inspect-rma',field('outcome',options=['restock','damaged']))
  self.page('Return '+str(r['id']),body+'</section>')
 def report(self,p):
  c=self.c;u=self.u;rows=[]
  def instant(s):
   try:
    if not re.search(r'(Z|[+-]\d\d:\d\d)$',s):raise ValueError()
    t=datetime.fromisoformat(s.replace('Z','+00:00'))
    if not t.tzinfo:raise ValueError()
    return t.astimezone(UTC)
   except:raise Bad(400,'Use an RFC 3339 instant with Z or an explicit offset.')
  def utc(s):return datetime.fromisoformat(s.replace('Z','+00:00')).astimezone(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')
  if p=='/reports/on-hand.csv':
   self.role('supervisor','finance');header=['lot_id','sku','lot_code','bin','expiry_date','on_hand','reserved','available','status']
   for l in sorted(c.lots.values(),key=lambda l:l['id']):
    if l['on_hand']>0:
     reserved=c.reserved(l['id']);status=c.status(l);rows.append([l['id'],c.skus[l['sku_id']]['code'],l['lot_code'],c.bins[l['bin_id']]['code'],l['expiry_date'],l['on_hand'],reserved,l['on_hand']-reserved if status=='available' else 0,status])
  elif p=='/reports/ledger.csv':
   self.role('supervisor','finance');code=self.query.get('sku',[''])[0].strip().upper();header=['lot_id','kind','units','at'];where=' where s.code='+lit(code) if code else ''
   for r in c.d.rows('select m.* from pp_moves m join lots l on l.id=m.lot_id join skus s on s.id=l.sku_id'+where+' order by at,m.id'):rows.append([r['lot_id'],r['kind'],r['units'],utc(r['at'])])
  elif p=='/reports/valuation.csv':
   self.role('finance');at=instant(self.query.get('as_of',[''])[0]);header=['sku','on_hand','fifo_value_cents'];totals=c.d.rows('select l.sku_id,sum(m.units) units from pp_moves m join lots l on l.id=m.lot_id where m.at<='+lit(stamp(at))+' group by l.sku_id having sum(m.units)>0');values={}
   for r in totals:values[r['sku_id']]=[r['units'],Decimal(0),r['units']]
   for r in c.d.rows('select m.units,l.sku_id,l.unit_cost from pp_moves m join lots l on l.id=m.lot_id where m.units>0 and m.at<='+lit(stamp(at))+' order by m.at desc,m.id desc'):
    if r['sku_id'] in values:
     v=values[r['sku_id']];n=min(v[2],r['units']);v[1]+=Decimal(str(r['unit_cost']))*n;v[2]-=n
   for sid,v in sorted(values.items(),key=lambda a:c.skus[a[0]]['code']):rows.append([c.skus[sid]['code'],v[0],int((v[1]*100).quantize(Decimal('1'),rounding=ROUND_HALF_UP))])
  elif p=='/orders/export.csv':
   self.role('buyer','approver','finance');header=['number','customer_id','customer_name','placed_at','status','po_number','ship_date','total_cents'];orders=list(c.s['orders'].values())
   for o in c.d.rows('select * from legacy_orders'):
    o['placed_at']=stamp(datetime.fromisoformat(o['placed_local']).replace(tzinfo=TZ,fold=o['fold']).astimezone(UTC));orders.append(o)
   for o in sorted(orders,key=lambda a:(datetime.fromisoformat(a['placed_at']),a['number'])):
    if u['role']!='finance' and o['customer_id']!=u['customer_id']:continue
    rows.append([o['number'],o['customer_id'],c.customers[o['customer_id']]['name'],utc(o['placed_at']),o['status'],o['po_number'] or '',o['ship_date'],o['total_cents']])
  else:raise Bad(404,'Report not found.')
  stream=io.StringIO(newline='');writer=csv.writer(stream,lineterminator='\r\n');writer.writerow(header)
  for row in rows:writer.writerow(["'"+v if isinstance(v,str) and v.startswith(('=','+','-','@','\t','\r')) else v for v in row])
  self.result=(200,stream.getvalue(),'text/csv; charset=utf-8',{'Content-Disposition':'attachment; filename="'+p.split('/')[-1]+'"'})

def background():
 registered=False
 while True:
  if not registered:
   try:provider('/v1/webhook_endpoints',{'url':BASE+'/webhooks/payments'});registered=True
   except:pass
  d=None
  try:
   d=DB();d.q('begin');d.q('select pg_advisory_xact_lock(719342)');c=Context(d)
   for r in c.s['refunds'].values():
    if r['status']=='pending' and not r.get('provider_id') and time.time()-r.get('attempt',0)>=5:
     r['attempt']=time.time()
     try:
      result=provider('/v1/refunds',{'payment_intent':r['intent'],'amount':r['amount_cents'],'metadata[order_id]':r['order_id'],'metadata[refund_id]':r['id']},'pickpath-refund-'+str(r['id']));r['provider_id']=result['id']
     except:pass
   for m in c.s['mails'].values():
    if not m['sent']:
     try:sendmail(m['name'],m['to'],m['subject'],m['body']);m['sent']=True
     except:pass
   c.save();d.q('commit')
  except:
   if d:
    try:d.q('rollback')
    except:pass
  finally:
   if d:d.close()
  time.sleep(1)
if __name__=='__main__':
 initialize();threading.Thread(target=background,daemon=True).start();ThreadingHTTPServer(('0.0.0.0',int(os.environ['PORT'])),Handler).serve_forever()
