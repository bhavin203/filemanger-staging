import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRemoteJWKSet, EncryptJWT, importPKCS8, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { ApiError, db, failure, json, owner } from './server';
import { atomic, body, limit } from './account';
import { required } from './store';

const apple='https://appleid.apple.com';
const keys=createRemoteJWKSet(new URL(apple+'/auth/keys'));
const deny=()=>new ApiError(401,'UNAUTHORIZED','Sign in again.');
const random=()=>randomBytes(32).toString('base64url');
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const tokenHash=(value:string)=>createHmac('sha256',required('AUTH_SESSION_PEPPER')).update(value).digest('hex');

async function issue(c:PoolClient,user:string,sid:string,expires:Date){
  const key=await importPKCS8(required('AUTH_SIGNING_PRIVATE_KEY'),'RS256');
  const accessToken=await new SignJWT({sid}).setProtectedHeader({alg:'RS256',kid:process.env.AUTH_JWT_KEY_ID})
    .setIssuer(required('AUTH_JWT_ISSUER')).setAudience(required('AUTH_JWT_AUDIENCE')).setSubject(user)
    .setJti(randomUUID()).setIssuedAt().setExpirationTime('15m').sign(key);
  const {payload}=await jwtVerify(accessToken,await importPublic(),{algorithms:['RS256']});
  const refreshToken=random();
  await c.query('INSERT INTO refresh_tokens(token_hash,session_id,expires_at) VALUES($1,$2,$3)',[tokenHash(refreshToken),sid,expires]);
  return {accessToken,refreshToken,expiresIn:900,userId:payload.sub,refreshExpiresAt:expires};
}
async function importPublic(){
  const {importSPKI}=await import('jose');
  return importSPKI(required('AUTH_JWT_PUBLIC_KEY'),'RS256');
}

export async function challenge(req:Request){
  try{
    await limit('challenge:'+digest(req.headers.get('x-vercel-forwarded-for')??'local'),30);
    const nonce=random();
    const {rows:[row]}=await db.query("INSERT INTO auth_challenges(nonce_hash,expires_at) VALUES($1,now()+interval '5 minutes') RETURNING id,expires_at",[digest(nonce)]);
    return json({challengeId:row.id,nonce,expiresAt:row.expires_at});
  }catch(e){return failure(e)}
}

export async function login(req:Request){
  try{
    await limit('login:'+digest(req.headers.get('x-vercel-forwarded-for')??'local'),20);
    const parsed=z.object({challengeId:z.uuid(),identityToken:z.string().min(1),authorizationCode:z.string().min(1)}).safeParse(await body(req));
    if(!parsed.success) throw new ApiError(400,'INVALID_INPUT','Provide challengeId, identityToken and authorizationCode.');
    const {challengeId,identityToken,authorizationCode}=parsed.data;
    const bundle=required('APPLE_BUNDLE_ID');
    const verify=(jwt:string)=>jwtVerify(jwt,keys,{issuer:apple,audience:bundle,algorithms:['RS256'],requiredClaims:['exp','sub']}).catch(()=>{throw deny()});
    const {payload}=await verify(identityToken);
    if(typeof payload.nonce!=='string' || !payload.sub) throw deny();
    const clientSecret=await new SignJWT({}).setProtectedHeader({alg:'ES256',kid:required('APPLE_SIGNIN_KEY_ID')})
      .setIssuer(required('APPLE_TEAM_ID')).setAudience(apple).setSubject(bundle).setIssuedAt().setExpirationTime('5m')
      .sign(await importPKCS8(required('APPLE_SIGNIN_PRIVATE_KEY'),'ES256'));
    const consumed=await db.query('UPDATE auth_challenges SET consumed_at=now() WHERE id=$1 AND nonce_hash=$2 AND consumed_at IS NULL AND expires_at>now()',[challengeId,payload.nonce]);
    if(!consumed.rowCount) throw deny();
    const response=await fetch(apple+'/auth/token',{method:'POST',signal:AbortSignal.timeout(10000),
      body:new URLSearchParams({client_id:bundle,client_secret:clientSecret,code:authorizationCode,grant_type:'authorization_code'})});
    if(response.status===400) throw deny();
    if(!response.ok) throw new Error();
    const tokens=z.object({id_token:z.string(),refresh_token:z.string().min(1)}).parse(await response.json());
    const exchanged=(await verify(tokens.id_token)).payload;
    if(exchanged.sub!==payload.sub || (exchanged.nonce!==undefined && exchanged.nonce!==payload.nonce)) throw deny();
    const encrypted=await new EncryptJWT({token:tokens.refresh_token}).setProtectedHeader({alg:'dir',enc:'A256GCM'})
      .encrypt(Buffer.from(required('APPLE_TOKEN_KEY_BASE64'),'base64'));
    return json(await atomic(async c=>{
      const {rows:[user]}=await c.query(`INSERT INTO users(id,apple_sub,apple_refresh_encrypted) VALUES(gen_random_uuid(),$1,$2)
        ON CONFLICT(apple_sub) DO UPDATE SET apple_refresh_encrypted=excluded.apple_refresh_encrypted RETURNING id,status`,[payload.sub,encrypted]);
      if(user.status!=='ACTIVE') throw deny();
      await c.query('INSERT INTO storage_accounts(user_id) VALUES($1) ON CONFLICT DO NOTHING',[user.id]);
      const {rows:[session]}=await c.query("INSERT INTO sessions(id,user_id,expires_at) VALUES(gen_random_uuid(),$1,now()+interval '30 days') RETURNING *",[user.id]);
      return issue(c,user.id,session.id,session.expires_at);
    }));
  }catch(e){return failure(e)}
}

export async function refresh(req:Request){
  try{
    const parsed=z.object({refreshToken:z.string().length(43)}).safeParse(await body(req));
    if(!parsed.success) throw deny();
    const hash=tokenHash(parsed.data.refreshToken);
    const result=await atomic(async c=>{
      const {rows:[s]}=await c.query(`SELECT s.*,r.rotated_at FROM refresh_tokens r JOIN sessions s ON s.id=r.session_id
        JOIN users u ON u.id=s.user_id WHERE r.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
        AND r.expires_at>now() AND u.status='ACTIVE' FOR UPDATE OF s,r`,[hash]);
      if(!s) return null;
      if(s.rotated_at){
        await c.query('UPDATE sessions SET revoked_at=now() WHERE id=$1',[s.id]);
        return null;
      }
      await c.query('UPDATE refresh_tokens SET rotated_at=now() WHERE token_hash=$1',[hash]);
      return issue(c,s.user_id,s.id,s.expires_at);
    });
    if(!result) throw deny();
    return json(result);
  }catch(e){return failure(e)}
}

export async function logout(req:Request){
  try{
    const user=await owner(req);
    const {payload}=await jwtVerify(req.headers.get('authorization')!.slice(7),await importPublic(),{algorithms:['RS256']});
    await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2',[payload.sid,user]);
    return json({loggedOut:true});
  }catch(e){return failure(e)}
}
