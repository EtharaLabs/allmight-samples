import ctypes as c, os, json
p=c.CDLL(os.path.join(os.path.dirname(__file__),'lib/libpq.so.5'))
p.PQconnectdb.argtypes=[c.c_char_p];p.PQconnectdb.restype=c.c_void_p
p.PQstatus.argtypes=[c.c_void_p];p.PQstatus.restype=c.c_int
p.PQexec.argtypes=[c.c_void_p,c.c_char_p];p.PQexec.restype=c.c_void_p
p.PQresultStatus.argtypes=[c.c_void_p];p.PQresultStatus.restype=c.c_int
p.PQgetvalue.argtypes=[c.c_void_p,c.c_int,c.c_int];p.PQgetvalue.restype=c.c_char_p
p.PQclear.argtypes=[c.c_void_p];p.PQfinish.argtypes=[c.c_void_p]
class DB:
 def __init__(self):
  self.c=p.PQconnectdb((os.environ['DATABASE_URL']+'?connect_timeout=2' if '?' not in os.environ['DATABASE_URL'] else os.environ['DATABASE_URL']+'&connect_timeout=2').encode())
  if p.PQstatus(self.c): p.PQfinish(self.c);raise RuntimeError('Database unavailable')
  self.q('SET statement_timeout=3000')
 def q(self,s):
  r=p.PQexec(self.c,s.encode())
  try:
   st=p.PQresultStatus(r)
   if st not in (1,2): raise RuntimeError('Database request failed')
   return p.PQgetvalue(r,0,0).decode() if st==2 else None
  finally:p.PQclear(r)
 def close(self):p.PQfinish(self.c)
def literal(x):return "'"+str(x).replace("'","''")+"'"
