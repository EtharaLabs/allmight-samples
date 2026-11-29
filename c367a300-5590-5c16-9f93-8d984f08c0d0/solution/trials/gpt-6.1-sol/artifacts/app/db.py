import ctypes as C, os, json, datetime
from fractions import Fraction
p=C.CDLL(os.path.join(os.path.dirname(__file__),'vendor/libpq.so.5'))
def decl(n,args,res):
 f=getattr(p,n); f.argtypes=args; f.restype=res; return f
ptr=C.c_void_p; s=C.c_char_p; i=C.c_int
connect=decl('PQconnectdb',[s],ptr); status=decl('PQstatus',[ptr],i); finish=decl('PQfinish',[ptr],None)
params=decl('PQexecParams',[ptr,s,i,ptr,C.POINTER(s),ptr,ptr,i],ptr)
execute=decl('PQexec',[ptr,s],ptr); rs=decl('PQresultStatus',[ptr],i); clear=decl('PQclear',[ptr],None)
nt=decl('PQntuples',[ptr],i); nf=decl('PQnfields',[ptr],i); name=decl('PQfname',[ptr,i],s); typ=decl('PQftype',[ptr,i],i); val=decl('PQgetvalue',[ptr,i,i],s); null=decl('PQgetisnull',[ptr,i,i],i)
class DBError(Exception): pass
class DB:
 def __init__(self):
  from urllib.parse import urlsplit,parse_qsl,urlencode,urlunsplit,quote
  u=urlsplit(os.environ['DATABASE_URL']); q=dict(parse_qsl(u.query));q['connect_timeout']='2';q['options']='-c statement_timeout=4500'
  self.c=connect(urlunsplit((u.scheme,u.netloc,u.path,urlencode(q,quote_via=quote),'')).encode())
  if status(self.c): finish(self.c);self.c=None;raise DBError()
 def q(self,sql,args=()):
  if args:
   parts=sql.split('%s')
   if len(parts)!=len(args)+1:raise DBError()
   sql=''.join(part+('$'+str(k+1) if k<len(args) else '') for k,part in enumerate(parts))
   vals=(s*len(args))(*[None if a is None else str(a).encode() for a in args])
   r=params(self.c,sql.encode(),len(args),None,vals,None,None,0)
  else:r=execute(self.c,sql.encode())
  if not r or rs(r) not in (1,2):
   if r: clear(r)
   raise DBError()
  cols=[(name(r,j).decode(),typ(r,j)) for j in range(nf(r))]; out=[]
  for k in range(nt(r)):
   row={}
   for j,(n,t) in enumerate(cols):
    v=None if null(r,k,j) else val(r,k,j).decode()
    if v is not None:
     if t in (20,21,23): v=int(v)
     elif t==1700: v=Fraction(v)
     elif t in (700,701): v=float(v)
     elif t==16: v=v=='t'
     elif t==1082: v=datetime.date.fromisoformat(v)
     elif t in (114,3802): v=json.loads(v)
    row[n]=v
   out.append(row)
  clear(r); return out
 def one(self,*a):
  rows=self.q(*a);return rows[0] if rows else None
 def close(self):
  if self.c: finish(self.c); self.c=None
 def __enter__(self): return self
 def __exit__(self,*a): self.close()
def init():
 with DB() as d:
  d.q('''CREATE TABLE IF NOT EXISTS lb_auth(user_id integer PRIMARY KEY,password_hash text);
CREATE TABLE IF NOT EXISTS lb_resets(hash text PRIMARY KEY,user_id integer,expires double precision,used boolean DEFAULT false);
CREATE TABLE IF NOT EXISTS lb_sessions(hash text PRIMARY KEY,user_id integer,csrf text);
CREATE TABLE IF NOT EXISTS lb_tx(id bigint PRIMARY KEY,household_id integer,data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS lb_imports(id bigserial PRIMARY KEY,account_id integer,filename text,recorded integer,duplicates integer,created_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS lb_locks(household_id integer,year integer,summary text,realized text,figures jsonb,PRIMARY KEY(household_id,year));
CREATE TABLE IF NOT EXISTS lb_outbox(id bigserial PRIMARY KEY,household_id integer,year integer,user_id integer,recipient text,subject text,body text,sent boolean DEFAULT false,UNIQUE(household_id,year,user_id));''')
