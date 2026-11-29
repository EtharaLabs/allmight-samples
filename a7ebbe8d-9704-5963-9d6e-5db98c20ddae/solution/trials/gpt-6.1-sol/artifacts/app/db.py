import ctypes as C, os
p=C.CDLL(os.path.join(os.path.dirname(__file__),'lib/libpq.so.5'))
def bind(n,args,res):
 f=getattr(p,n);f.argtypes=args;f.restype=res;return f
ptr=C.c_void_p; s=C.c_char_p; i=C.c_int
connect=bind('PQconnectdb',[s],ptr);status=bind('PQstatus',[ptr],i);finish=bind('PQfinish',[ptr],None)
execute=bind('PQexecParams',[ptr,s,i,ptr,C.POINTER(s),ptr,ptr,i],ptr)
rs=bind('PQresultStatus',[ptr],i); nt=bind('PQntuples',[ptr],i); nf=bind('PQnfields',[ptr],i)
name=bind('PQfname',[ptr,i],s); val=bind('PQgetvalue',[ptr,i,i],s); null=bind('PQgetisnull',[ptr,i,i],i);typ=bind('PQftype',[ptr,i],i);clear=bind('PQclear',[ptr],None)
class DB:
 def __init__(self):
  self.c=connect((os.environ['DATABASE_URL']+'?connect_timeout=3' if '?' not in os.environ['DATABASE_URL'] else os.environ['DATABASE_URL']+'&connect_timeout=3').encode())
  if status(self.c): finish(self.c); raise RuntimeError('Database unavailable')
  self.q("SET statement_timeout='4000ms'")
 def q(self,sql,args=()):
  a=(s*len(args))(*[None if x is None else str(x).encode() for x in args]); r=execute(self.c,sql.encode(),len(args),None,a,None,None,0)
  try:
   if rs(r) not in (1,2): raise ValueError('Database request failed')
   cols=[name(r,k).decode() for k in range(nf(r))]; types=[typ(r,k) for k in range(nf(r))]; out=[]
   for j in range(nt(r)):
    row={}
    for k,c in enumerate(cols):
     v=None if null(r,j,k) else val(r,j,k).decode()
     if v is not None and types[k] in (20,21,23):v=int(v)
     if v is not None and types[k]==16:v=v=='t'
     row[c]=v
    out.append(row)
   return out
  finally:clear(r)
 def __enter__(self):self.q('BEGIN');return self
 def __exit__(self,t,v,b):
  try:self.q('ROLLBACK' if t and t.__name__!='Stop' else 'COMMIT')
  finally:finish(self.c)
