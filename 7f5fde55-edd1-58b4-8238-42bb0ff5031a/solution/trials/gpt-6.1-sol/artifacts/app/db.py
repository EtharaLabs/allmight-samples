import ctypes as C, os, datetime as dt, json, urllib.parse
p=C.CDLL(os.path.join(os.path.dirname(__file__),'vendor/libpq.so.5'))
def sig(n,r,args):
 f=getattr(p,n);f.restype=r;f.argtypes=args;return f
ptr=C.c_void_p; s=C.c_char_p; i=C.c_int
connect=sig('PQconnectdb',ptr,[s]); status=sig('PQstatus',i,[ptr]); finish=sig('PQfinish',None,[ptr]); execute=sig('PQexecParams',ptr,[ptr,s,i,ptr,C.POINTER(s),ptr,ptr,i]); clear=sig('PQclear',None,[ptr]); resultstatus=sig('PQresultStatus',i,[ptr]); rows=sig('PQntuples',i,[ptr]); cols=sig('PQnfields',i,[ptr]); fname=sig('PQfname',s,[ptr,i]); ftype=sig('PQftype',i,[ptr,i]); value=sig('PQgetvalue',s,[ptr,i,i]); isnull=sig('PQgetisnull',i,[ptr,i,i])
class DBError(Exception): pass
class DB:
 def __init__(self):
  url=os.environ['DATABASE_URL']; url+=('&' if '?' in url else '?')+urllib.parse.urlencode({'connect_timeout':2,'options':'-c statement_timeout=4000'},quote_via=urllib.parse.quote)
  self.c=connect(url.encode())
  if status(self.c): finish(self.c);raise DBError('Database unavailable')
 def q(self,sql,*args):
  vals=[]
  for a in args:
   if isinstance(a,bool): a='true' if a else 'false'
   elif isinstance(a,(dt.date,dt.datetime)): a=a.isoformat()
   vals.append(None if a is None else str(a).encode())
  arr=(s*len(vals))(*vals); r=execute(self.c,sql.encode(),len(vals),None,arr,None,None,0)
  try:
   if resultstatus(r) not in (1,2): raise DBError('Request conflicts with database rules')
   out=[]
   for row in range(rows(r)):
    d={}
    for col in range(cols(r)):
     v=None if isnull(r,row,col) else value(r,row,col).decode(); t=ftype(r,col)
     if v is not None:
      if t in (20,21,23): v=int(v)
      elif t==16: v=v=='t'
      elif t==1082: v=dt.date.fromisoformat(v)
      elif t in (1114,1184): v=dt.datetime.fromisoformat(v)
      elif t in (114,3802): v=json.loads(v)
     d[fname(r,col).decode()]=v
    out.append(d)
   return out
  finally: clear(r)
 def one(self,sql,*args):
  r=self.q(sql,*args);return r[0] if r else None
 def __enter__(self): self.q('BEGIN');return self
 def __exit__(self,t,v,b):
  try:self.q('ROLLBACK' if t else 'COMMIT')
  finally:finish(self.c)
