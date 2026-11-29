from fractions import Fraction as F
from datetime import date,timedelta
from collections import defaultdict
from bisect import bisect_right,bisect_left
import json,csv,io

def rnd(x):
 x=F(x);return (2*x.numerator+x.denominator)//(2*x.denominator)
def dec(x):
 x=F(x); sign='-' if x<0 else '';x=abs(x);whole=x.numerator//x.denominator; rem=x-whole
 s=str(whole)
 if rem:
  s+='.'
  while rem:
   rem*=10;n=rem.numerator//rem.denominator;s+=str(n);rem-=n
 return sign+s
def term(start,end):
 try: ann=start.replace(year=start.year+1)
 except ValueError: ann=date(start.year+1,2,28)
 return 'long' if end>ann else 'short'
def csvout(header,rows,textcols):
 o=io.StringIO(newline='');w=csv.writer(o,lineterminator='\r\n');w.writerow(header)
 for row in rows:
  row=list(row)
  for j in textcols:
   v=str(row[j]);row[j]="'"+v if v and v[0] in '=+-@\t\r' else v
  w.writerow(row)
 return o.getvalue()
RH='sale_date,account,symbol,quantity,date_acquired,term,proceeds_cents,basis_cents,wash_disallowed_cents,gain_cents'.split(',')
SH='symbol,name,short_term_gain_cents,long_term_gain_cents,wash_disallowed_cents,dividends_cents,adj_short_term_cents,adj_long_term_cents,adj_dividends_cents'.split(',')
UH='account,symbol,quantity,date_acquired,term,basis_cents,market_value_cents,unrealized_cents'.split(',')
class Engine:
 def __init__(self,d,hid,extra=(),actions=()):
  self.hid=hid;self.accounts={x['id']:x for x in d.q('select * from accounts where household_id=%s',(hid,))};self.secs={x['id']:x for x in d.q('select * from securities where household_id=%s',(hid,))}
  self.rates=defaultdict(list)
  for r in d.q('select * from fx_rates order by rate_date'):self.rates[r['currency']].append((r['rate_date'],r['rate'] if r['quote']=='usd_per_unit' else 1/r['rate']))
  self.methods=defaultdict(list)
  for r in d.q('select m.* from lot_method_changes m join accounts a on a.id=m.account_id where a.household_id=%s order by effective_from,m.id',(hid,)):self.methods[r['account_id']].append(r)
  self.tx=[]
  for r in d.q('select t.* from legacy_transactions t join accounts a on a.id=t.account_id where a.household_id=%s',(hid,)):
   r['kind']=r['kind'].strip().lower();r['quantity']=abs(r['quantity'] or 0);r['amount']=abs(r['amount'] or 0);self.tx.append(r)
  for r in d.q('select * from lb_tx where household_id=%s order by id',(hid,)):
   t=r['data'];t.pop('line',None);t['id']=r['id'];t['trade_date']=date.fromisoformat(t['trade_date']);
   for k in ['quantity','amount']:t[k]=F(t.get(k) or 0)
   self.tx.append(t)
  self.tx+=list(extra)
  self.actions=d.q('select * from corporate_actions where household_id=%s',(hid,))+list(actions)
  self.lots=[];self.bysecurity=defaultdict(list);self.byacq=defaultdict(list);self.rows=[];self.divs=[];self.errors=[];self.pending=defaultdict(list);self.claimed=defaultdict(lambda:F(0));self.sequence=0
  self.acqs=defaultdict(list)
  for t in sorted(self.tx,key=lambda x:(x['trade_date'],x['id'])):
   if t['kind'] in ('buy','reinvest'):self.acqs[t['security_id']].append(t)
  self.adates={s:[x['trade_date'] for x in a] for s,a in self.acqs.items()}
  order={'split':0,'spinoff':1,'merger':1,'return_of_capital':1,'buy':2,'reinvest':2,'transfer':3,'sell':4,'dividend':5}
  alltx=self.tx+[dict(a,trade_date=a['action_date'],action=True) for a in self.actions]
  for t in sorted(alltx,key=lambda x:(x['trade_date'],order[x['kind']],x['id'])):self.apply(t)
 def rate(self,c,dt):
  if c=='USD':return F(1)
  rows=self.rates[c];idx=bisect_right([r[0] for r in rows],dt)-1
  if idx<0:raise ValueError('No exchange rate on or before this date')
  return rows[idx][1]
 def usd(self,amount,sid,dt):return rnd(amount*100*self.rate(self.secs[sid]['currency'],dt))
 def fifo(self,l):return (l['acquired'],l['id'],l['path'])
 def addlot(self,l):
  self.lots.append(l);self.bysecurity[l['security']].append(l);self.byacq[l['id']].append(l)
 def open(self,aid=None,sid=None):return sorted([l for l in (self.bysecurity[sid] if sid is not None else self.lots) if l['q']>0 and (aid is None or l['account']==aid) and (sid is None or l['security']==sid)],key=self.fifo)
 def splitlot(self,l,q):
  if q==l['q']:return l
  b=rnd(l['basis']*q/l['q']);oldpath=l['path'];l['path']=oldpath+(1,);l['q']-=q;l['basis']-=b
  n=dict(l,q=q,basis=b,path=oldpath+(0,));self.addlot(n);return n
 def adjust(self,l,loss,days):
  l['used']=True
  if self.accounts[l['account']]['account_type']!='ira':l['basis']+=loss;l['start']-=timedelta(days=days);l['wash']=True
 def row(self,t,l,q,proceeds,basis,sid=None):
  sid=sid or l['security'];r={'date':t['trade_date'],'aid':l['account'],'sid':sid,'q':q,'start':l['start'],'term':term(l['start'],t['trade_date']),'proceeds':proceeds,'basis':basis,'disallowed':0,'gain':proceeds-basis,'lotid':l['id']}
  if self.accounts[l['account']]['account_type']!='ira':self.rows.append(r)
  return r
 def apply(self,t):
  k=t['kind'];sid=t['security_id'];dt=t['trade_date']
  if t.get('action'):return self.action(t)
  aid=t['account_id'];q=F(t.get('quantity') or 0)
  if k in ('buy','reinvest'):
   l={'id':t['id'],'account':aid,'security':sid,'q':q,'basis':self.usd(t['amount'],sid,dt),'acquired':dt,'start':dt,'used':False,'wash':False,'path':()};self.addlot(l)
   for qty,loss,days in self.pending[t['id']]:
    part=self.splitlot(l,qty);self.adjust(part,loss,days)
   return
  if k=='dividend':
   if self.accounts[aid]['account_type']!='ira':self.divs.append((dt,sid,self.usd(t['amount'],sid,dt)))
   return
  lots=self.open(aid,sid)
  if k=='split':
   ratio=F(t['split_new'],t['split_old'])
   for l in lots:l['q']*=ratio
  elif k=='transfer':
   if not lots:self.errors.append(t)
   for l in lots:l['account']=t['to_account_id']
  elif k=='sell':
   spec={int(i):F(v) for i,v in t.get('specific',{}).items() if F(v)>0}
   if spec:
    if sum(spec.values())!=q or any(sum(l['q'] for l in lots if l['id']==i)<v for i,v in spec.items()):self.errors.append(t);return
   elif sum(l['q'] for l in lots)<q:self.errors.append(t);return
   method=self.accounts[aid]['lot_method']
   for m in self.methods[aid]:
    if m['effective_from']<=dt:method=m['lot_method']
   if not spec and method=='HIFO':lots.sort(key=lambda l:(-F(l['basis'])/l['q'],self.fifo(l)))
   remaining=q;cash=self.usd(t['amount'],sid,dt);portions=[]
   for l in lots:
    if not remaining:break
    take=min(l['q'],spec.get(l['id'],F(0)) if spec else remaining)
    if not take:continue
    b=rnd(l['basis']*take/l['q']) if take!=l['q'] else l['basis'];p=rnd(cash*take/remaining) if take!=remaining else cash
    r=self.row(t,l,take,p,b);portions.append(r);l['q']-=take;l['basis']-=b;remaining-=take;cash-=p
    if spec:spec[l['id']]-=take
   if self.accounts[aid]['account_type']=='ira':return
   for r in portions:
    if r['basis']>r['proceeds']:self.match(t,r)
 def match(self,t,r):
  qty=r['q'];loss=r['basis']-r['proceeds'];dt=t['trade_date'];sid=t['security_id'];days=(dt-r['start']).days
  acqs=self.acqs[sid];ds=self.adates[sid]
  for acq in acqs[bisect_left(ds,dt-timedelta(days=30)):bisect_right(ds,dt+timedelta(days=30))]:
   if qty<=0:break
   if acq['id']==r['lotid']:continue
   if acq['trade_date']<=dt:
    avail=sorted([l for l in self.byacq[acq['id']] if l['q']>0 and l['security']==sid and not l['used']],key=self.fifo)
    for l in avail:
     if not qty:break
     m=min(qty,l['q']);dis=rnd(loss*m/qty);part=self.splitlot(l,m);self.adjust(part,dis,days);qty-=m;loss-=dis;r['disallowed']+=dis
   else:
    m=min(qty,acq['quantity']-self.claimed[acq['id']])
    if m<=0:continue
    dis=rnd(loss*m/qty);self.pending[acq['id']].append((m,dis,days));self.claimed[acq['id']]+=m;qty-=m;loss-=dis;r['disallowed']+=dis
  r['gain']+=r['disallowed']
 def action(self,t):
  sid=t['security_id'];dt=t['trade_date'];k=t['kind']
  for aid in sorted(self.accounts):
   for l in self.open(aid,sid):
    q=l['q'];b=l['basis']
    def convert(x):return self.usd(F(rnd(x*100),100),sid,dt)
    if k=='return_of_capital':
     c=convert(q*t['amount_per_share']);l['basis']=max(0,b-c)
     if c>b:self.row(t,l,q,c-b,0)
    elif k=='spinoff':
     n=q*t['ratio'];w=n.numerator//n.denominator;f=n-w;a=t['ratio']*t['new_fmv']/(t['ratio']*t['new_fmv']+t['parent_fmv']);allocated=rnd(b*a);l['basis']-=allocated;fb=rnd(allocated*f/n)
     if f:self.row(t,l,f,convert(f*t['cash_in_lieu_price']),fb,t['new_security_id'])
     if w:self.addlot(dict(l,security=t['new_security_id'],q=F(w),basis=allocated-fb))
    elif k=='merger':
     c=convert(q*t['cash_per_share']);shares=t['shares_per_share']
     if not shares:self.row(t,l,q,c,b);l['q']=F(0)
     else:
      v=convert(q*shares*t['acquirer_fmv']);g=c+v-b;r=min(g,c) if g>0 else 0
      if c:self.row(t,l,q,c,c-r)
      self.bysecurity[sid].remove(l);l['security']=t['acquirer_security_id'];self.bysecurity[l['security']].append(l);l['q']=q*shares;l['basis']=b-c+r
 def figures(self,year):
  f={}
  for r in self.rows:
   if r['date'].year!=year:continue
   z=f.setdefault(str(r['sid']),[0]*7);z[0 if r['term']=='short' else 1]+=r['gain'];z[2]+=r['disallowed']
  for dt,sid,v in self.divs:
   if dt.year==year:f.setdefault(str(sid),[0]*7)[3]+=v
  return f
 def realized(self,year):
  return csvout(RH,[(r['date'],self.accounts[r['aid']]['name'],self.secs[r['sid']]['symbol'],dec(r['q']),r['start'],r['term'],r['proceeds'],r['basis'],r['disallowed'],r['gain']) for r in self.rows if r['date'].year==year],(1,2))
 def summary(self,f):return csvout(SH,[(self.secs[int(s)]['symbol'],self.secs[int(s)]['name'],*v) for s,v in sorted(f.items(),key=lambda x:self.secs[int(x[0])]['symbol'])],(0,1))
 def unrealized(self,d):
  prices={r['security_id']:r for r in d.q('select distinct on(security_id) * from security_prices order by security_id,price_date desc')};rows=[]
  for l in sorted(self.open(),key=lambda l:(self.secs[l['security']]['symbol'],l['account'],self.fifo(l))):
   p=prices.get(l['security'])
   if not p:continue
   mv=self.usd(l['q']*p['close'],l['security'],p['price_date']);rows.append((self.accounts[l['account']]['name'],self.secs[l['security']]['symbol'],dec(l['q']),l['start'],term(l['start'],p['price_date']),l['basis'],mv,mv-l['basis']))
  return csvout(UH,rows,(0,1))

def locks(d,hid):
 a=d.q('select * from lb_locks where household_id=%s order by year',(hid,));return {r['year']:r for r in a}
def report(d,e,year):
 frozen=locks(d,e.hid)
 if year in frozen:return frozen[year]['figures'],frozen[year]['summary'],frozen[year]['realized'],True
 legacy=d.q('select * from legacy_year_locks where household_id=%s',(e.hid,));ly=max([r['year'] for r in legacy],default=None)
 f=e.figures(year)
 if ly is not None and year<=ly:
  f={str(r['security_id']):[r['short_term_gain_cents'],r['long_term_gain_cents'],r['wash_disallowed_cents'],r['dividends_cents'],0,0,0] for r in d.q('select * from legacy_locked_figures where household_id=%s and year=%s',(e.hid,year))};return f,e.summary(f),csvout(RH,[],(1,2)),True
 L=max(list(frozen)+([ly] if ly is not None else []),default=None)
 if L is not None and year<=L:
  f={};return f,e.summary(f),csvout(RH,[],(1,2)),True
 if L is not None and year==L+1:
  allf=dict(frozen)
  if ly is not None:
   years=set(t['trade_date'].year for t in e.tx if t['trade_date'].year<=ly)|{ly}
   for y in years:
    allf.setdefault(y,{'figures':{str(r['security_id']):[r['short_term_gain_cents'],r['long_term_gain_cents'],r['wash_disallowed_cents'],r['dividends_cents'],0,0,0] for r in d.q('select * from legacy_locked_figures where household_id=%s and year=%s',(e.hid,y))}})
  # Summing all current-minus-frozen base figures and subtracting frozen adjustments telescopes R8.4.
  for y in {t['trade_date'].year for t in e.tx if t['trade_date'].year<=L}|{a['action_date'].year for a in e.actions if a['action_date'].year<=L}:allf.setdefault(y,{'figures':{}})
  adj=defaultdict(lambda:[0,0,0])
  for y,r in allf.items():
   now=e.figures(y);old=r['figures']
   for s in set(now)|set(old):
    n=now.get(s,[0]*7);o=old.get(s,[0]*7)
    for j,k in enumerate((0,1,3)):adj[s][j]+=n[k]-o[k]-o[4+j]
  for s,a in adj.items():
   if any(a):f.setdefault(s,[0]*7)[4:7]=a
 return f,e.summary(f),e.realized(year),False
