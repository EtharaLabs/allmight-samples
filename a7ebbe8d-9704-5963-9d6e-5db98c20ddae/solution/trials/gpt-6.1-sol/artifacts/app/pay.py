from datetime import datetime,date,timedelta,timezone
from zoneinfo import ZoneInfo
from fractions import Fraction as F
from collections import defaultdict
import json,hashlib
UTC=timezone.utc
BASE=date(2026,9,20)
def day(s):return date.fromisoformat(str(s))
def week(d):return d-timedelta(days=(d.weekday()+1)%7)
def stamp(s):return datetime.fromisoformat(s.replace('Z','+00:00'))
def rounded(t):return ((int(t.timestamp()*1000000)+180000000)//360000000)*360
def money(v):return (v.numerator*2+v.denominator)//(2*v.denominator)
def hours(s):return f'{s/3600:.1f}'
def blank():return {'days':{},'errors':[],'reg':0,'ot':0,'dt':0,'meals':0,'straight':0,'ot_premium':0,'dt_premium':0,'meal':0,'gross':0}
def compute(e,loc,punches,rates):
 z=ZoneInfo(loc['timezone']); weeks=defaultdict(blank); segments=[]; meals=[]; opened=None; bs=None; breaks=[]
 def local(t):return t.astimezone(z).date()
 def err(t,msg):weeks[str(week(local(t)))]['errors'].append(msg)
 def close(p):
  nonlocal opened,breaks
  a=opened['time'];b=p['time']
  if (b-a).total_seconds()>57600:err(a,'Shift exceeds 16 hours. Correct the punches before approval.');return
  start=rounded(a);end=rounded(b); pairs=[(rounded(x),rounded(y)) for x,y in breaks];cursor=start; spans=[]
  for x,y in pairs:spans.append((cursor,x));cursor=y
  spans.append((cursor,end));worked=sum(max(0,y-x) for x,y in spans)
  good=False;used=0
  for x,y in pairs:
   elapsed=x-start-used
   if y-x>=1800 and elapsed<=18000:good=True
   used+=y-x
  if loc['ruleset']=='CA' and worked>18000 and not good:meals.append(local(datetime.fromtimestamp(start,UTC)))
  missing=False
  for x,y in spans:
   while x<y:
    d=datetime.fromtimestamp(x,z).date();mid=datetime.combine(d+timedelta(days=1),datetime.min.time(),z).timestamp();endseg=min(y,int(mid))
    candidates=[r for r in rates if r['job_code']==opened['job_code'] and day(r['effective_from'])<=d]
    rate=max(candidates,key=lambda r:r['effective_from'])['rate_cents'] if candidates else 0
    if not candidates:missing=True
    segments.append((x,endseg,d,rate));x=endseg
  if missing:err(a,'Work occurs before the first effective job rate. Add a rate for that date.')
 for p in sorted(punches,key=lambda p:p['time']):
  k=p['kind'];t=p['time']
  valid=(k=='in' and opened is None) or (k=='break_start' and opened and bs is None) or (k=='break_end' and opened and bs is not None) or (k=='out' and opened and bs is None)
  if not valid:
   err(t,'Punches are out of order. Correct the shift sequence before approval.')
   if opened:err(opened['time'],'Shift has no closing out punch. Correct the punches before approval.')
   opened=None;bs=None;breaks=[];continue
  if k=='in':opened=p;breaks=[]
  elif k=='break_start':bs=t
  elif k=='break_end':breaks.append((bs,t));bs=None
  else:close(p);opened=None;breaks=[]
 if opened:err(opened['time'],'Shift has no closing out punch. Correct the punches before approval.')
 worked_days={d for x,y,d,r in segments if y>x};daily=defaultdict(int);regular=defaultdict(int);straight=defaultdict(F)
 for x,y,d,rate in sorted(segments):
  w=str(week(d));v=weeks[w];dv=v['days'].setdefault(str(d),{'reg':0,'ot':0,'dt':0});left=y-x
  seventh=loc['ruleset']=='CA' and d.weekday()==5 and all(week(d)+timedelta(days=i) in worked_days for i in range(7))
  while left>0:
   h=daily[d];r=regular[w];cat='reg';n=left
   if loc['ruleset']=='CA':
    if seventh:cat='ot' if h<28800 else 'dt';n=min(n,28800-h) if h<28800 else n
    elif h>=43200:cat='dt'
    elif h>=28800:cat='ot';n=min(n,43200-h)
    elif r>=144000:cat='ot';n=min(n,28800-h)
    else:n=min(n,28800-h,144000-r)
   elif r>=144000:cat='ot'
   else:n=min(n,144000-r)
   v[cat]+=n;dv[cat]+=n;daily[d]+=n
   if cat=='reg':regular[w]+=n
   straight[w]+=F(n*rate,3600);left-=n
 for d in set(meals):weeks[str(week(d))]['meals']+=1
 for w,v in weeks.items():
  total=v['reg']+v['ot']+v['dt'];rr=straight[w]*3600/total if total else F(0)
  v['straight']=money(straight[w]);v['ot_premium']=money(rr*F(v['ot'],7200));v['dt_premium']=money(rr*F(v['dt'],3600));v['meal']=money(rr*v['meals']);v['gross']=v['straight']+v['ot_premium']+v['dt_premium']+v['meal']
  v['errors']=sorted(set(v['errors']))
 return dict(weeks)
def load(db,employee_id=None):
 filt=' WHERE employee_id=$1' if employee_id is not None else '';args=(employee_id,) if employee_id is not None else ()
 emps=db.q('SELECT * FROM employees'+(' WHERE id=$1' if args else ''),args);locs={r['id']:r for r in db.q('SELECT * FROM locations')};ps=defaultdict(list);rates=defaultdict(list)
 for r in db.q('SELECT * FROM job_rates'+filt,args):rates[r['employee_id']].append(r)
 for p in db.q('SELECT * FROM legacy_punches'+filt,args):
  ps[p['employee_id']].append(p)
 ez={e['id']:ZoneInfo(locs[e['location_id']]['timezone']) for e in emps}
 for eid,rows in ps.items():
  for p in rows:p['time']=datetime.fromisoformat(p['local_time']).replace(tzinfo=ez[eid],fold=p['fold']).astimezone(UTC)
 for p in db.q('SELECT * FROM sb_punches'+filt,args):p['time']=stamp(p['at']);ps[p['employee_id']].append(p)
 states={(r['employee_id'],str(r['week_start'])):r['approved'] for r in db.q('SELECT employee_id,week_start,true AS approved FROM legacy_approvals'+filt,args)}
 states.update({(r['employee_id'],str(r['week_start'])):r['approved'] for r in db.q('SELECT * FROM sb_approvals'+filt,args)})
 out={}
 for e in emps:
  ws=compute(e,locs[e['location_id']],ps[e['id']],rates[e['id']])
  for w,v in ws.items():v['status']='exception' if v['errors'] else ('approved' if states.get((e['id'],w),False) else 'pending')
  out[e['id']]={'employee':e,'location':locs[e['location_id']],'weeks':ws}
 return out
def invalidate(db,before,after,eid):
 for w,v in before[eid]['weeks'].items():
  n=after[eid]['weeks'].get(w,blank())
  if v['status']=='approved' and {k:a for k,a in v.items() if k!='status'}!={k:a for k,a in n.items() if k!='status'}:
   db.q('INSERT INTO sb_approvals(employee_id,week_start,approved) VALUES($1,$2,false) ON CONFLICT(employee_id,week_start) DO UPDATE SET approved=false',(eid,w))
def run_data(db,start):
 data=load(db);end=start+timedelta(days=14);paid=defaultdict(int)
 for run in db.q("SELECT data FROM sb_runs WHERE status='finalized'"):
  for line in json.loads(run['data'])['lines']:
   for w,amount in line['allocations'].items():paid[(line['employee_id'],w)]+=amount
 lines=[];held=[]
 for eid,record in sorted(data.items()):
  e=record['employee'];line={'employee_id':eid,'full_name':e['full_name'],'location':record['location']['name'],'reg':0,'ot':0,'dt':0,'meals':0,'straight':0,'ot_premium':0,'dt_premium':0,'meal':0,'adjustment':0,'gross':0,'adjustments':[],'allocations':{}}
  for w,v in sorted(record['weeks'].items()):
   d=day(w);total=v['reg']+v['ot']+v['dt'];payable=v['status']=='approved' and not v['errors'] and e['active']
   if start<=d<end:
    if payable and total:
     for k in ('reg','ot','dt','meals','straight','ot_premium','dt_premium','meal','gross'):line[k]+=v[k]
     line['allocations'][w]=v['gross']
    elif total or v['errors']:held.append({'employee_id':eid,'week_start':w,'name':e['full_name'],'reason':'; '.join(v['errors']) or ('Employee is inactive' if not e['active'] else 'Week awaits approval')})
   elif BASE<=d<start and payable:
    diff=v['gross']-paid[(eid,w)]
    if diff:line['adjustment']+=diff;line['gross']+=diff;line['adjustments'].append({'week_start':w,'cents':diff});line['allocations'][w]=diff
  if line['allocations']:lines.append(line)
 return {'lines':lines,'held':held}
