import { ApiError, db, failure, json, owner } from './server';
import type { PoolClient } from 'pg';

export async function atomic<T>(work:(c:PoolClient)=>Promise<T>) {
  const c=await db.connect();
  try {
    await c.query('BEGIN');
    const result=await work(c);
    await c.query('COMMIT');
    return result;
  } catch(e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}

export async function account(user:string) {
  const {rows:[a]}=await db.query(`SELECT u.app_account_token,e.plan_id,e.status,e.valid_until,e.quota_bytes,
    s.used_bytes,s.reserved_bytes,e.status='ACTIVE' AND e.valid_until>now() AS active,
    e.recovery_until>now() AS recovery FROM users u JOIN storage_accounts s ON s.user_id=u.id
    LEFT JOIN entitlements e ON e.user_id=u.id WHERE u.id=$1`,[user]);
  if(!a) throw new ApiError(503,'STORAGE_UNAVAILABLE','Storage account unavailable.');
  const quota=a.active ? BigInt(a.quota_bytes) : 0n;
  const free=quota-BigInt(a.used_bytes)-BigInt(a.reserved_bytes);
  return {appAccountToken:a.app_account_token,plan:a.plan_id ?? (a.active?'unassigned':'free'),
    status:a.active?'active':a.status==='ACTIVE'?'expired':a.status?.toLowerCase() ?? 'free',
    validUntil:a.valid_until,quotaBytes:String(quota),usedBytes:a.used_bytes,reservedBytes:a.reserved_bytes,
    availableBytes:String(free>0n?free:0n),uploadAllowed:free>0n,downloadAllowed:Boolean(a.active||a.recovery)};
}

export async function readAccount(req:Request) {
  try {return json(await account(await owner(req)))} catch(e){return failure(e)}
}

export async function limit(bucket:string,max:number) {
  const r=await db.query(`INSERT INTO api_limits VALUES($1,1,now()+interval '1 minute')
    ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN api_limits.reset_at<=now() THEN 1 ELSE api_limits.hits+1 END,
    reset_at=CASE WHEN api_limits.reset_at<=now() THEN excluded.reset_at ELSE api_limits.reset_at END RETURNING hits`,[bucket]);
  if(r.rows[0].hits>max) throw new ApiError(429,'RATE_LIMIT','Try again in a minute.');
}

export async function body(req:Request) {
  const reader=req.body?.getReader();
  const chunks:Uint8Array[]=[];
  let bytes=0;
  while(reader){
    const part=await reader.read();
    if(part.done) break;
    bytes+=part.value.length;
    if(bytes>131072){await reader.cancel();throw new ApiError(413,'TOO_LARGE','Request too large.')}
    chunks.push(part.value);
  }
  try{return JSON.parse(Buffer.concat(chunks).toString()) as unknown}
  catch{throw new ApiError(400,'INVALID_INPUT','Expected JSON.')}
}
