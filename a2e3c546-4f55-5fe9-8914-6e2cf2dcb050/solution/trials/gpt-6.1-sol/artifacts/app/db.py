import ctypes as C,json,os
p=C.CDLL(os.path.join(os.path.dirname(__file__),'lib/libpq.so.5'))
for name,rest,args in [('PQconnectdb',C.c_void_p,[C.c_char_p]),('PQstatus',C.c_int,[C.c_void_p]),('PQerrorMessage',C.c_char_p,[C.c_void_p]),('PQexec',C.c_void_p,[C.c_void_p,C.c_char_p]),('PQresultStatus',C.c_int,[C.c_void_p]),('PQntuples',C.c_int,[C.c_void_p]),('PQnfields',C.c_int,[C.c_void_p]),('PQfname',C.c_char_p,[C.c_void_p,C.c_int]),('PQgetvalue',C.c_char_p,[C.c_void_p,C.c_int,C.c_int]),('PQgetisnull',C.c_int,[C.c_void_p,C.c_int,C.c_int]),('PQclear',None,[C.c_void_p]),('PQfinish',None,[C.c_void_p])]:
 f=getattr(p,name);f.restype=rest;f.argtypes=args
class DB:
 def __init__(self):
  self.c=p.PQconnectdb((os.environ['DATABASE_URL']+('&' if '?' in os.environ['DATABASE_URL'] else '?')+'connect_timeout=3').encode())
  if p.PQstatus(self.c):
   p.PQfinish(self.c);raise RuntimeError('Database unavailable')
 def q(self,s):
  r=p.PQexec(self.c,s.encode())
  try:
   if p.PQresultStatus(r) not in (1,2):raise RuntimeError(p.PQerrorMessage(self.c).decode())
   return [{p.PQfname(r,j).decode():None if p.PQgetisnull(r,i,j) else p.PQgetvalue(r,i,j).decode() for j in range(p.PQnfields(r))} for i in range(p.PQntuples(r))]
  finally:p.PQclear(r)
 def rows(self,s):return [json.loads(x['j']) for x in self.q('select row_to_json(t) j from ('+s+') t')]
 def close(self):p.PQfinish(self.c)
def lit(v):
 if v is None:return 'NULL'
 if isinstance(v,bool):return 'true' if v else 'false'
 if isinstance(v,(int,float)):return str(v)
 return "'"+str(v).replace("'","''")+"'"
def insert(db,table,values):
 return json.loads(db.q('insert into '+table+' ('+','.join(values)+') values ('+','.join(lit(x) for x in values.values())+') returning row_to_json('+table+') j')[0]['j'])
