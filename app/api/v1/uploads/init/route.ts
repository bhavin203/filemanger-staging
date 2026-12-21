import { randomUUID } from 'node:crypto';
import { db, owner, input, hash, issueUploadUrl, failure, json, ApiError, uploadView } from '../../../../../src/server';
export const runtime='nodejs';
export async function POST(req:Request) {
  try {
    const user=await owner(req); const key=req.headers.get('idempotency-key');
    if (!key || key.length>128) throw new ApiError(400,'IDEMPOTENCY_KEY_REQUIRED','Provide an Idempotency-Key.');
    const body = await req.json().catch(() => undefined);
    const parsed=input.safeParse(body); if(!parsed.success) throw new ApiError(400,'INVALID_INPUT','Invalid upload metadata.');
    const p=parsed.data, digest=hash({name:p.name,parentId:p.parentId,sizeBytes:String(p.sizeBytes),contentType:p.contentType});
    const client=await db.connect(); let row:any;
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM storage_accounts WHERE user_id=$1 FOR UPDATE',[user]);
      const previous=await client.query('SELECT * FROM uploads WHERE user_id=$1 AND idempotency_key=$2',[user,key]);
      if(previous.rowCount) { row=previous.rows[0]; if(row.request_hash!==digest) throw new ApiError(409,'IDEMPOTENCY_CONFLICT','Key was used for another request.'); }
      else {
        const ent=await client.query("SELECT quota_bytes FROM entitlements WHERE user_id=$1 AND status='ACTIVE' AND valid_until>now()",[user]);
        if(!ent.rowCount) throw new ApiError(403,'SUBSCRIPTION_REQUIRED','Active subscription required.');
        const account=await client.query('SELECT used_bytes,reserved_bytes FROM storage_accounts WHERE user_id=$1',[user]);
        if(!account.rowCount) throw new ApiError(503,'STORAGE_UNAVAILABLE','Storage account unavailable.');
        if(BigInt(account.rows[0].used_bytes)+BigInt(account.rows[0].reserved_bytes)+p.sizeBytes>BigInt(ent.rows[0].quota_bytes)) throw new ApiError(403,'QUOTA_EXCEEDED','Cloud storage quota exceeded.');
        if(p.parentId) { const parent=await client.query("SELECT 1 FROM nodes WHERE id=$1 AND user_id=$2 AND kind='FOLDER' AND state='ACTIVE'",[p.parentId,user]); if(!parent.rowCount) throw new ApiError(404,'PARENT_NOT_FOUND','Folder not found.'); }
        const pending=await client.query("SELECT count(*)::int AS n FROM uploads WHERE user_id=$1 AND state IN ('PENDING','FINALIZING')",[user]); if(pending.rows[0].n>=10) throw new ApiError(429,'UPLOAD_LIMIT','Too many pending uploads.');
        const id=randomUUID(), objectKey=`users/${user}/${randomUUID()}`;
        const created=await client.query("INSERT INTO uploads(id,user_id,parent_id,name,object_key,expected_bytes,content_type,state,expires_at,last_url_expires_at,idempotency_key,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING',now()+interval '24 hours',now(),$8,$9) RETURNING *",[id,user,p.parentId,p.name,objectKey,String(p.sizeBytes),p.contentType,key,digest]); row=created.rows[0];
        await client.query('UPDATE storage_accounts SET reserved_bytes=reserved_bytes+$2 WHERE user_id=$1',[user,String(p.sizeBytes)]);
      }
      await client.query('COMMIT');
    } catch(e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    if(row.state!=='PENDING') return json(uploadView(row));
    return json(await issueUploadUrl(user, row.id),201);
  } catch(e) { return failure(e); }
}
