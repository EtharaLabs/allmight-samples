"""HTTP integration checks. Run against start.sh with the service environment exported."""
import unittest,urllib.request,urllib.error,urllib.parse,http.cookiejar,secrets,re,hashlib,time
from db import DB
from web import pw_hash,digest
BASE=__import__('os').environ['PUBLIC_BASE_URL'].rstrip('/')
class HTTPTests(unittest.TestCase):
 def setUp(self):
  self.jar=http.cookiejar.CookieJar();self.client=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar));self.tokens=[]
 def tearDown(self):
  with DB() as d:
   for t in self.tokens:d.q('delete from lb_sessions where hash=%s',(digest(t),))
 def get(self,p,data=None,headers=None):
  if isinstance(data,dict):data=urllib.parse.urlencode(data).encode()
  try:r=self.client.open(urllib.request.Request(BASE+p,data=data,headers=headers or {}),timeout=45)
  except urllib.error.HTTPError as ex:r=ex
  return r.status,r.read().decode(),r.headers
 def session(self,uid):
  t=secrets.token_urlsafe(32);csrf=secrets.token_urlsafe(32);self.tokens.append(t)
  with DB() as d:d.q('insert into lb_sessions(hash,user_id,csrf) values(%s,%s,%s)',(digest(t),uid,csrf))
  self.client=urllib.request.build_opener();self.client.addheaders=[('Cookie','lotbook_session='+t)];return csrf
 def test_health_and_visitor(self):
  self.assertEqual(self.get('/healthz')[0],200)
  code,text,h=self.get('/households/1?hello=world');self.assertEqual(code,200);self.assertIn('name="next" value="/households/1?hello=world"',text)
 def test_owner_pages(self):
  csrf=self.session(1)
  with DB() as d:aid=d.one('select id from accounts where household_id=1 order by id')['id'];sid=d.one('select id from securities where household_id=1 order by id')['id']
  paths=['/','/profile','/households/1','/households/1/securities','/households/1/corporate-actions','/households/1/transfers','/households/1/reports/2024','/households/1/reports/2024/summary.csv','/households/1/reports/2024/realized.csv','/households/1/unrealized.csv',f'/accounts/{aid}',f'/accounts/{aid}/lots',f'/accounts/{aid}/transactions/new?kind=sell&security_id={sid}']
  for p in paths:
   with self.subTest(path=p):
    code,text,h=self.get(p);self.assertEqual(code,200);self.assertEqual(h['Cache-Control'],'no-store');self.assertEqual(h['X-Frame-Options'],'DENY')
  self.assertEqual(self.get('/households/2')[0],403)
  self.assertEqual(self.get('/profile',{'full_name':'bad'})[0],403)
  self.assertEqual(self.get(f'/accounts/{aid}/transactions',{'csrf':csrf,'kind':'sell','security_id':sid,'trade_date':'2026-11-01','quantity':'9999999999','price':'1'})[0],422)
 def test_role_permissions_and_identical_exports(self):
  results=[]
  for uid in (1,2,9,8):
   csrf=self.session(uid);code,text,h=self.get('/households/1/reports/2024/summary.csv');self.assertEqual(code,200);results.append(text)
   code,page,h=self.get('/households/1');self.assertEqual(code,200)
   if uid in (9,8,10):
    self.assertNotIn('data-action="create-account"',page);self.assertEqual(self.get('/households/1/accounts',{'csrf':csrf,'name':'rejected'})[0],403)
   if uid in (8,10):self.assertEqual(self.get('/profile',{'csrf':csrf,'full_name':'rejected'})[0],403)
  self.assertTrue(all(x==results[0] for x in results))
  self.session(10);self.assertEqual(self.get('/households/1')[0],403);self.assertEqual(self.get('/households/2')[0],200)
 def test_signout_revokes_cookie(self):
  csrf=self.session(9);self.assertEqual(self.get('/signout',{'csrf':csrf})[0],200);code,text,h=self.get('/');self.assertIn('data-action="signin"',text)
 def test_password_and_session_rotation(self):
  token=secrets.token_urlsafe(32);password=secrets.token_urlsafe(24)
  with DB() as d:
   old=d.one('select password_hash from lb_auth where user_id=9');d.q('insert into lb_resets(hash,user_id,expires) values(%s,9,%s)',(digest(token),time.time()+120))
  try:
   oldcsrf=self.session(9);oldtoken=self.tokens[-1]
   code,text,h=self.get('/password-reset/'+token);csrf=re.search(r'name="csrf" data-csrf value="([^"]+)"',text)[1]
   self.assertEqual(self.get('/password-reset/'+token,{'csrf':csrf,'password':password})[0],200)
   self.assertIn('no longer valid',self.get('/password-reset/'+token)[1])
   code,text,h=self.get('/');self.assertIn('data-action="signin"',text)
   # A fresh browser carries the next value and receives a fresh identifier.
   self.client=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
   code,text,h=self.get('/signin');csrf=re.search(r'name="csrf" data-csrf value="([^"]+)"',text)[1];before=[c.value for c in self.jar]
   self.assertEqual(self.get('/signin',{'csrf':csrf,'email':' ASHA.OKAFOR@LOTBOOK.EXAMPLE ','password':password,'next':'/\tevil.example'})[0],200)
   self.assertNotEqual(before,[c.value for c in self.jar]);self.assertIn('Your financial picture',self.get('/')[1])
   self.assertEqual(self.get('/password-reset/unknown-token')[0],404)
  finally:
   with DB() as d:
    d.q('delete from lb_resets where hash=%s',(digest(token),));d.q('delete from lb_sessions where user_id=9')
    if old:d.q('update lb_auth set password_hash=%s where user_id=9',(old['password_hash'],))
    else:d.q('delete from lb_auth where user_id=9')
if __name__=='__main__':unittest.main()
