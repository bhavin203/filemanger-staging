// Use only a disposable loopback database with migrations 001-003 applied.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const ts=require('typescript');
const sdk=require('@apple/app-store-server-library');
const {privateKey,publicKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
Object.assign(process.env,{
 DATABASE_URL:'postgresql://postgres@127.0.0.1:55487/postgres?sslmode=disable',
 AUTH_JWT_ISSUER:'test',AUTH_JWT_AUDIENCE:'test',AUTH_SESSION_PEPPER:'test',
 AUTH_SIGNING_PRIVATE_KEY:privateKey.export({type:'pkcs8',format:'pem'}),
 AUTH_JWT_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}),
 APPLE_STORE_ENV:'Sandbox',APPLE_BUNDLE_ID:'test',APPLE_ROOTS_BASE64:require('node:tls').rootCertificates[0].split('\n').slice(1,-1).join(''),
 APPLE_APP_STORE_APP_ID:'123',APPLE_IAP_PRIVATE_KEY:'test',APPLE_IAP_KEY_ID:'test',APPLE_IAP_ISSUER_ID:'test',
 APPLE_PRODUCTS:JSON.stringify({year:{plan:'yearly',quotaBytes:'25000000000'}})
});
require.extensions['.ts']=(mod,path)=>mod._compile(ts.transpileModule(require('node:fs').readFileSync(path,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,path);
const {db}=require('../src/server.ts');
const {challenge,refresh}=require('../src/auth.ts');
const {account,readAccount}=require('../src/account.ts');
const {verifyPurchase,notifyApple}=require('../src/store.ts');
async function run(){
 const user=crypto.randomUUID(),sid=crypto.randomUUID(),refreshToken=crypto.randomBytes(32).toString('base64url');
 const hash=crypto.createHmac('sha256','test').update(refreshToken).digest('hex');
 const request=(data,token)=>new Request('http://localhost',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(data)});
 assert.equal((await challenge(request({}))).status,200);
 await db.query('INSERT INTO users(id) VALUES($1)',[user]);
 await db.query('INSERT INTO storage_accounts(user_id,reserved_bytes) VALUES($1,50)',[user]);
 await db.query("INSERT INTO sessions(id,user_id,expires_at) VALUES($1,$2,now()+interval '1 day')",[sid,user]);
 await db.query("INSERT INTO refresh_tokens(token_hash,session_id,expires_at) VALUES($1,$2,now()+interval '1 day')",[hash,sid]);
 const refreshed=await refresh(request({refreshToken}));
 assert.equal(refreshed.status,200);
 const {data:[{accessToken}]}=await refreshed.json();
 const read=await readAccount(request({},accessToken));
 assert.equal(read.status,200);
 const {isError,data:[free],message}=await read.json();
 assert.equal(isError,false);
 assert.equal(typeof message,'string');
 assert.equal(free.uploadAllowed,false);
 const buy=()=>verifyPurchase(request({signedTransaction:'fake'},accessToken));
 assert.equal((await buy()).status,400);
 const original=crypto.randomUUID();
 const tx={transactionId:original,originalTransactionId:original,appAccountToken:crypto.randomUUID(),productId:'year',inAppOwnershipType:'PURCHASED',signedDate:Date.now(),expiresDate:Date.now()+60000};
 sdk.SignedDataVerifier.prototype.verifyAndDecodeTransaction=async()=>tx;
 let status=1;
 sdk.AppStoreServerAPIClient.prototype.getAllSubscriptionStatuses=async()=>({data:[{lastTransactions:[{originalTransactionId:original,status,signedTransactionInfo:'test'}]}]});
 assert.equal((await buy()).status,403);
 tx.appAccountToken=free.appAccountToken;
 assert.equal((await buy()).status,200);
 assert.equal((await account(user)).availableBytes,'24999999950');
 const notificationUUID=crypto.randomUUID();
 sdk.SignedDataVerifier.prototype.verifyAndDecodeNotification=async()=>({notificationUUID,notificationType:'EXPIRED',data:{signedTransactionInfo:'test'}});
 status=2;
 for(let i=0;i<2;i++) assert.equal((await notifyApple(request({signedPayload:'test'}))).status,200);
 assert.equal((await account(user)).uploadAllowed,false);
 assert.equal((await refresh(request({refreshToken}))).status,401);
 const revoked=await readAccount(request({},accessToken));
 assert.equal(revoked.status,401);
 assert.deepEqual(await revoked.json(),{isError:true,data:[],message:'Invalid or expired session.'});
 assert.equal(revoked.headers.get('X-Error-Code'),'UNAUTHORIZED');
 console.log('PASS challenge, refresh, free account, invalid JWS, ownership, quota, expiry, duplicate notification, session revocation');
}
run().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>db.end());
