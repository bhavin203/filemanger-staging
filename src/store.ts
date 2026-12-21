import { AppStoreServerAPIClient, Environment, SignedDataVerifier, Status, VerificationException, VerificationStatus } from '@apple/app-store-server-library';
import { z } from 'zod';
import { account, atomic, body, limit } from './account';
import { ApiError, db, failure, json, owner } from './server';

const invalid = () => new ApiError(400,'INVALID_TRANSACTION','Apple transaction could not be verified.');
const mismatch = () => new ApiError(403,'PURCHASE_OWNER','Purchase is not linked to this account.');
export function required(name:string){
  const value=process.env[name]?.trim();
  if(!value) throw new ApiError(503,'APPLE_UNAVAILABLE','Apple integration is not configured.');
  return value.replaceAll('\\n','\n');
}
function apple(){
  const env=z.enum([Environment.SANDBOX,Environment.PRODUCTION]).parse(required('APPLE_STORE_ENV'));
  const bundle=required('APPLE_BUNDLE_ID');
  const roots=required('APPLE_ROOTS_BASE64').split(',').map(x=>Buffer.from(x,'base64'));
  const verifier=new SignedDataVerifier(roots,true,env,bundle,Number(required('APPLE_APP_STORE_APP_ID')));
  const client=new AppStoreServerAPIClient(required('APPLE_IAP_PRIVATE_KEY'),required('APPLE_IAP_KEY_ID'),required('APPLE_IAP_ISSUER_ID'),bundle,env);
  const products=z.record(z.string(),z.object({plan:z.string().min(1),quotaBytes:z.string().regex(/^[1-9]\d{0,17}$/)})).parse(JSON.parse(required('APPLE_PRODUCTS')));
  return {env,verifier,client,products};
}
type Store=ReturnType<typeof apple>;
type EventInfo={id:string,type:string};
async function sync(store:Store,user:string,original:string,event?:EventInfo){
  const {env,client,verifier,products}=store;
  // Discard a stale response if another request committed while we contacted Apple.
  const {rows:[{started}]}=await db.query('SELECT clock_timestamp()::text AS started');
  const response=await client.getAllSubscriptionStatuses(original);
  const item=response.data?.flatMap(g=>g.lastTransactions??[]).find(t=>t.originalTransactionId===original);
  if(!item?.signedTransactionInfo || !item.status) throw new ApiError(503,'STATUS_UNAVAILABLE','Retry subscription verification.');
  const tx=await verifier.verifyAndDecodeTransaction(item.signedTransactionInfo);
  if(tx.originalTransactionId!==original || !tx.transactionId || !tx.productId || !Object.hasOwn(products,tx.productId)
     || !tx.expiresDate || !tx.signedDate || !tx.appAccountToken || tx.inAppOwnershipType!=='PURCHASED') throw invalid();
  const signedAt=new Date(tx.signedDate);
  let until=tx.expiresDate;
  if(item.status===Status.BILLING_GRACE_PERIOD && item.signedRenewalInfo){
    const renewal=await verifier.verifyAndDecodeRenewalInfo(item.signedRenewalInfo);
    if(renewal.originalTransactionId!==original || !renewal.gracePeriodExpiresDate) throw invalid();
    until=renewal.gracePeriodExpiresDate;
  }
  const active=!tx.revocationDate && !tx.isUpgraded && (item.status===Status.ACTIVE || item.status===Status.BILLING_GRACE_PERIOD);
  await atomic(async c=>{
    const lock=await c.query('SELECT 1 FROM storage_accounts s JOIN users u ON u.id=s.user_id WHERE u.id=$1 AND u.app_account_token=$2 FOR UPDATE OF s',[user,tx.appAccountToken]);
    if(!lock.rowCount) throw mismatch();
    if(event){
      const inserted=await c.query('INSERT INTO subscription_events(environment,notification_uuid,event_type) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[env,event.id,event.type]);
      if(!inserted.rowCount) return;
    }
    await c.query('INSERT INTO store_original_owners(environment,original_transaction_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[env,original,user]);
    const claim=await c.query(`UPDATE store_original_owners SET checked_at=clock_timestamp()
      WHERE environment=$1 AND original_transaction_id=$2 AND user_id=$3 AND (checked_at IS NULL OR checked_at<$4)`,[env,original,user,started]);
    if(!claim.rowCount) throw new ApiError(409,'RECHECK_REQUIRED','Retry verification or check purchase ownership.');
    await c.query('UPDATE store_transactions SET active=false WHERE environment=$1 AND original_transaction_id=$2',[env,original]);
    const changed=await c.query(`INSERT INTO store_transactions(environment,transaction_id,original_transaction_id,owner_user_id,product_id,expires_at,revocation_at,signed_at,active)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(environment,transaction_id) DO UPDATE SET
      expires_at=excluded.expires_at,revocation_at=excluded.revocation_at,signed_at=excluded.signed_at,active=excluded.active,verified_at=now()
      WHERE store_transactions.owner_user_id=excluded.owner_user_id AND store_transactions.original_transaction_id=excluded.original_transaction_id`,
      [env,tx.transactionId,original,user,tx.productId,new Date(until),tx.revocationDate?new Date(tx.revocationDate):null,signedAt,active]);
    if(!changed.rowCount) throw mismatch();
    const current=await c.query('SELECT product_id,expires_at FROM store_transactions WHERE owner_user_id=$1 AND environment=$2 AND active AND expires_at>now() ORDER BY expires_at DESC',[user,env]);
    const best=current.rows.filter(r=>Object.hasOwn(products,r.product_id)).sort((a,b)=>Number(BigInt(products[b.product_id].quotaBytes)-BigInt(products[a.product_id].quotaBytes)))[0];
    const plan=best && products[best.product_id];
    await c.query(`INSERT INTO entitlements(user_id,plan_id,status,quota_bytes,valid_until)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id) DO UPDATE SET plan_id=excluded.plan_id,status=excluded.status,
      quota_bytes=excluded.quota_bytes,valid_until=excluded.valid_until,updated_at=now()`,
      [user,plan?.plan??null,best?'ACTIVE':tx.revocationDate?'REVOKED':'EXPIRED',plan?.quotaBytes??0,best?.expires_at??new Date(until)]);
  });
}
function storeError(e:unknown){
  if(e instanceof VerificationException && e.status!==VerificationStatus.RETRYABLE_VERIFICATION_FAILURE) return failure(invalid());
  return failure(e);
}
export async function verifyPurchase(req:Request){
  try{
    const user=await owner(req);
    await limit('verify:'+user,20);
    const data=z.object({signedTransaction:z.string().min(1)}).strict().safeParse(await body(req));
    if(!data.success) throw invalid();
    const store=apple();
    const tx=await store.verifier.verifyAndDecodeTransaction(data.data.signedTransaction);
    if(!tx.originalTransactionId || !tx.transactionId || !tx.productId || !Object.hasOwn(store.products,tx.productId)) throw invalid();
    if(tx.appAccountToken?.toLowerCase()!==(await account(user)).appAccountToken) throw mismatch();
    await sync(store,user,tx.originalTransactionId);
    return json(await account(user));
  }catch(e){return storeError(e)}
}

export async function notifyApple(req:Request){
  try{
    const input=z.object({signedPayload:z.string().min(1)}).safeParse(await body(req));
    if(!input.success) throw invalid();
    const store=apple();
    const n=await store.verifier.verifyAndDecodeNotification(input.data.signedPayload);
    if(!n.notificationUUID || !n.notificationType) throw invalid();
    const id=n.notificationUUID,type=n.notificationType;
    if((await db.query('SELECT 1 FROM subscription_events WHERE environment=$1 AND notification_uuid=$2',[store.env,id])).rowCount) return json({received:true});
    if(n.data?.signedRenewalInfo) await store.verifier.verifyAndDecodeRenewalInfo(n.data.signedRenewalInfo);
    if(n.data?.signedTransactionInfo){
      const tx=await store.verifier.verifyAndDecodeTransaction(n.data.signedTransactionInfo);
      if(tx.originalTransactionId && tx.productId && Object.hasOwn(store.products,tx.productId)){
        const {rows:[linked]}=await db.query(`SELECT user_id FROM store_original_owners WHERE environment=$1 AND original_transaction_id=$2
          UNION ALL SELECT id FROM users WHERE app_account_token=$3 LIMIT 1`,[store.env,tx.originalTransactionId,tx.appAccountToken??null]);
        if(linked){
          await sync(store,linked.user_id,tx.originalTransactionId,{id,type});
          return json({received:true});
        }
      }
    }
    await db.query('INSERT INTO subscription_events(environment,notification_uuid,event_type) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[store.env,id,type]);
    return json({received:true});
  }catch(e){return storeError(e)}
}

export async function reconcile(req:Request){
  try{
    if(!process.env.CRON_SECRET || req.headers.get('authorization')!=='Bearer '+process.env.CRON_SECRET) throw new ApiError(401,'UNAUTHORIZED','Unauthorized.');
    const store=apple();
    const pending=await db.query(`SELECT * FROM store_original_owners WHERE environment=$1 AND checked_at<now()-interval '1 hour' ORDER BY checked_at LIMIT 10`,[store.env]);
    const results=await Promise.allSettled(pending.rows.map(r=>sync(store,r.user_id,r.original_transaction_id)));
    const failed=results.filter(r=>r.status==='rejected').length;
    if (failed) throw new ApiError(503, 'RECONCILE_FAILED', 'Some subscriptions could not be checked. Please retry.');
    return json({checked:results.length,failed});
  }catch(e){return storeError(e)}
}
