import re,csv,io,json
from datetime import date,datetime
from fractions import Fraction as F
from engine import Engine,rnd,dec
class Invalid(Exception):pass
def number(v,places,positive=False):
 v=str(v).strip()
 if not re.fullmatch(r'\d+(?:\.\d{1,'+str(places)+r'})?',v):raise Invalid('Malformed number')
 n=F(v)
 if n<0 or (positive and n==0):raise Invalid('Number must be positive' if positive else 'Number must not be negative')
 return n
def dt(v):
 if not re.fullmatch(r'\d{4}-\d{2}-\d{2}',v):raise Invalid('Invalid date')
 try:return date.fromisoformat(v)
 except ValueError:raise Invalid('Invalid date')
def ratio(v):
 if not re.fullmatch(r'[1-9]\d*:[1-9]\d*',v):raise Invalid('Invalid split ratio')
 a,b=map(int,v.split(':'));x=b
 while x%2==0:x//=2
 while x%5==0:x//=5
 if (a!=1 and b!=1) or x!=1:raise Invalid('Invalid split ratio')
 return a,b
def security(e,s):
 try:s=int(s)
 except (ValueError,TypeError):raise Invalid('Invalid security')
 if s not in e.secs:raise Invalid('Security does not belong to this household')
 return s
def manual(e,aid,f):
 k=f.get('kind');s=security(e,f.get('security_id'));t={'kind':k,'account_id':aid,'security_id':s,'trade_date':dt(f.get('trade_date','')),'quantity':F(0),'amount':F(0),'memo':f.get('memo',''),'ref':None}
 if len(t['memo'])>500:raise Invalid('Memo is too long')
 if k in ('buy','sell','reinvest'):
  q=number(f.get('quantity',''),8,True);p=number(f.get('price',''),6);fee=number(f.get('fee') or '0',2);a=F(rnd((q*p+(-fee if k=='sell' else fee))*100),100)
  if a<=0:raise Invalid('Amount must be positive')
  t.update(quantity=q,amount=a)
  if k=='sell':
   spec={}
   for key,v in f.items():
    if key.startswith('lot_') and v.strip():
     n=number(v,8)
     if n:
      try:i=int(key[4:])
      except ValueError:raise Invalid('Invalid lot')
      if not any(x['id']==i and x['security']==s and x['account']==aid for x in e.lots):raise Invalid('Invalid lot for this account and security')
      spec[str(i)]=dec(n)
   if spec:t['specific']=spec
 elif k=='dividend':t['amount']=number(f.get('amount',''),2,True)
 elif k=='split':t['split_new'],t['split_old']=ratio(f.get('ratio',''))
 else:raise Invalid('Unknown kind')
 try:e.rate(e.secs[s]['currency'],t['trade_date'])
 except ValueError as ex:raise Invalid(str(ex))
 return t
def serialize(t):return json.dumps(t,default=lambda v:v.isoformat() if isinstance(v,date) else dec(v))
def nextid(d):return d.one('select greatest(coalesce((select max(id) from legacy_transactions),0),coalesce((select max(id) from lb_tx),0))+1 as id')['id']
def save(d,hid,ts):
 n=nextid(d)
 for t in ts:t['id']=n;d.q('insert into lb_tx(id,household_id,data) values(%s,%s,%s)',(n,hid,serialize(t)));n+=1
def validate_history(d,e,ts=(),acts=()):
 result=Engine(d,e.hid,ts,acts)
 if result.errors:raise Invalid('This change would leave a sale or transfer short')
 return result
NW=['Trade Date','Settlement Date','Activity','Symbol','Description','Quantity','Price','Commission','Net Amount','Currency','Reference']
HD=['Booking date','Value date','Transaction','ISIN','Name','Shares','Price','Fees','Amount','Currency','Transaction no.']
def content(t):return (t['kind'],t['trade_date'],t['security_id'],F(t.get('quantity') or 0),F(t.get('amount') or 0),t.get('split_new'),t.get('split_old'))
def broker_num(v,nw,places):
 v=v.strip();neg=False
 if nw and v.startswith('(') and v.endswith(')'):neg=True;v=v[1:-1]
 elif v.startswith('-'):neg=True;v=v[1:]
 sep=',' if nw else '.';point='.' if nw else ','
 pattern=r'(?:\d+|\d{1,3}(?:'+re.escape(sep)+r'\d{3})+)(?:'+re.escape(point)+r'\d{1,'+str(places)+r'})?'
 if not re.fullmatch(pattern,v):raise Invalid('Malformed number')
 n=F(v.replace(sep,'').replace(point,'.'));return -n if neg else n
def parse_import(e,account,raw):
 try:text=raw.decode('utf-8-sig')
 except UnicodeError:return [],0,[(0,'File must be UTF-8')]
 nw=account['broker']=='northwind';header=NW if nw else HD;prefix='Account Number:' if nw else 'Depot:';found=False;anum=None;errors=[];ts=[];dup=0
 existing={t['ref']:content(t) for t in e.tx if t['account_id']==account['id'] and t.get('ref') is not None};sidmap={(s['symbol'] if nw else s['isin']).strip().upper():s for s in e.secs.values()}
 physical=text.splitlines(keepends=True);header_line=None
 for idx,line_text in enumerate(physical):
  plain=line_text.rstrip('\r\n')
  if plain.startswith(prefix):anum=plain[len(prefix):].strip()
  try:is_header=next(csv.reader([plain],delimiter=',' if nw else ';',strict=True))==header
  except (csv.Error,StopIteration):is_header=False
  if is_header:header_line=idx;found=True;break
 if header_line is None:
  errors.append((0,'Header row is missing'))
  if anum is None or anum!=account['account_number'].strip():errors.append((0,'Account number is missing or different'))
  return [],0,errors
 reader=csv.reader(io.StringIO(''.join(physical[header_line+1:]),newline=''),delimiter=',' if nw else ';',strict=True);prev=header_line+1
 try:
  for row in reader:
   line=prev+1;prev=header_line+1+reader.line_num
   if not row or all(not x.strip() for x in row):continue
   if nw and (row[0].startswith('Total') or row[0].startswith('End of statement')):continue
   if not nw and row[0]=='':continue
   try:
    if len(row)!=11:raise Invalid('Expected 11 fields')
    try:
     fmt='%m/%d/%Y' if nw else '%d.%m.%Y';pat=r'\d{2}/\d{2}/\d{4}' if nw else r'\d{2}\.\d{2}\.\d{4}'
     if not re.fullmatch(pat,row[0]):raise ValueError()
     day=datetime.strptime(row[0],fmt).date()
    except ValueError:raise Invalid('Invalid trade date')
    mapping={'buy':'buy','sell':'sell','dividend':'dividend','reinvest':'reinvest','split':'split'} if nw else {'purchase':'buy','sale':'sell','dividend':'dividend','dividend reinvestment':'reinvest','split':'split'}
    k=mapping.get(row[2].strip().lower())
    if k is None:raise Invalid('Unknown activity')
    s=sidmap.get(row[3].strip().upper())
    if not s:raise Invalid('Unknown security')
    if row[9].strip()!=s['currency']:raise Invalid('Wrong currency')
    ref=row[10].strip()
    if not 1<=len(ref)<=64:raise Invalid('Invalid reference')
    t={'account_id':account['id'],'security_id':s['id'],'kind':k,'trade_date':day,'ref':ref,'memo':row[4],'quantity':F(0),'amount':F(0),'line':line}
    if k=='split':
     t['split_new'],t['split_old']=ratio(row[5].strip())
     if row[8].strip() and broker_num(row[8],nw,2)!=0:raise Invalid('Split amount must be zero')
    else:
     a=broker_num(row[8],nw,2)
     if (k in ('buy','reinvest') and a>=0) or (k in ('sell','dividend') and a<=0):raise Invalid('Incorrect amount sign')
     t['amount']=abs(a)
     if k=='dividend':
      if row[5].strip():raise Invalid('Dividend shares must be empty')
     else:
      q=broker_num(row[5],nw,8)
      if (nw and k=='sell' and q>=0) or ((not nw or k!='sell') and q<=0):raise Invalid('Incorrect quantity sign')
      t['quantity']=abs(q)
    try:e.rate(s['currency'],day)
    except ValueError as ex:raise Invalid(str(ex))
    c=content(t)
    if ref in existing:
     if existing[ref]!=c:raise Invalid('Reference conflicts with a different transaction')
     dup+=1
    else:existing[ref]=c;ts.append(t)
   except Invalid as ex:errors.append((line,str(ex)))
 except csv.Error:errors.append((prev+1,'Malformed quoted field'))
 if not found:errors.append((0,'Header row is missing'))
 if anum is None or anum!=account['account_number'].strip():errors.append((0,'Account number is missing or different'))
 return ts,dup,errors

def corporate(e,f):
 k=f.get('kind');sid=security(e,f.get('security_id'));t={'kind':k,'security_id':sid,'household_id':e.hid,'action_date':dt(f.get('action_date',''))}
 fields={'spinoff':['ratio','parent_fmv','new_fmv','cash_in_lieu_price'],'merger':['shares_per_share','cash_per_share'],'return_of_capital':['amount_per_share']}
 if k not in fields:raise Invalid('Unknown corporate action')
 for key in fields[k]:t[key]=number(f.get(key,''),8 if key in ('ratio','shares_per_share') else 6,k!='merger')
 other=None
 if k=='spinoff':other='new_security_id'
 if k=='merger':
  if t['shares_per_share']:
   other='acquirer_security_id';t['acquirer_fmv']=number(f.get('acquirer_fmv',''),6,True)
  else:
   if f.get('acquirer_security_id') or f.get('acquirer_fmv'):raise Invalid('Cash-only merger must not name an acquirer or its value')
   if not t['cash_per_share']:raise Invalid('Merger must provide cash or shares')
 if other:
  v=security(e,f.get(other));t[other]=v
  if v==sid or e.secs[v]['currency']!=e.secs[sid]['currency']:raise Invalid('Use distinct securities of the same currency')
 try:e.rate(e.secs[sid]['currency'],t['action_date'])
 except ValueError as ex:raise Invalid(str(ex))
 return t
