import sys,os
sys.path.insert(0,os.path.dirname(__file__))
from smoke import *
if __name__=='__main__':
 tag=secrets.token_hex(5);addr='account'+tag+'@test.example';pw='Original password '+tag
 c=Client();c.get('/register');check(c.post('/register',email=addr,full_name='Account Test',password=pw)[0]==200,'register account')
 with DB() as d:uid=d.one('SELECT id FROM users WHERE email=$1',addr)['id']
 other=Client();other.get('/register');check(other.post('/register',email=' '+addr.upper()+' ',full_name='Duplicate',password=pw)[0]==409,'normalized duplicate email refused')
 c.get('/signin?next=%2Fprofile');status,body,url=c.post('/signin',email=' '+addr.upper()+' ',password=pw,next='/profile');check(url==BASE+'/profile','normalized sign-in and safe next')
 copied=Client()
 for cookie in c.jar:copied.jar.set_cookie(cookie)
 check(c.post('/signout')[0]==200,'signout')
 check(copied.get('/profile')[2].startswith(BASE+'/signin?next='),'copied session revoked')
 for malicious in ['//evil.example','/\\evil.example','/\r\nX:evil','https://evil.example']:
  c.get('/signin');status,body,url=c.post('/signin',email=addr,password=pw,next=malicious);check(url==BASE+'/','unsafe next ignored')
 # A known token fixture permits testing single use without reading SMTP storage.
 token=secrets.token_urlsafe(32)
 with DB() as d:d.q('INSERT INTO hv_resets VALUES($1,$2,$3,true)',digest(token),uid,now()+dt.timedelta(minutes=1))
 c.get('/password-reset/'+token);check(c.post('/password-reset/'+token,password='New password '+tag)[0]==200,'reset password')
 check(c.get('/profile')[2].startswith(BASE+'/signin?next='),'password reset revokes all sessions')
 check(Client().get('/password-reset/'+token)[0]==400,'used reset link refused')
 check(Client().get('/password-reset/unknown-token')[0]==404,'unknown reset link returns 404')
 c.get('/signin');check(c.post('/signin',email=addr,password='New password '+tag)[2]==BASE+'/','new password works')
 token2=secrets.token_urlsafe(32)
 with DB() as d:d.q('INSERT INTO hv_resets VALUES($1,$2,$3,true)',digest(token2),uid,now()+dt.timedelta(minutes=1))
 c.get('/password-reset');valid=c.post('/password-reset',email=addr);unknown=c.post('/password-reset',email='noaccount'+tag+'@test.example');check(valid[:2]==unknown[:2],'reset requests do not disclose accounts')
 check(c.get('/password-reset/'+token2)[0]==400,'new reset request replaces older link')
 token3=secrets.token_urlsafe(32)
 with DB() as d:d.q('INSERT INTO hv_resets VALUES($1,$2,$3,true)',digest(token3),uid,now()-dt.timedelta(seconds=1))
 check(c.get('/password-reset/'+token3)[0]==400,'expired reset link refused')
 print('ALL ACCOUNT CHECKS PASSED')
