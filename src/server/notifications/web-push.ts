import {createCipheriv,createDecipheriv,createHash,createPrivateKey,createPublicKey,randomBytes,sign,type KeyObject} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";

const deviceRoute="AION_WEB_PUSH_DEVICE_V1",deliveryRoute="AION_WEB_PUSH_DELIVERY_V1";
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const wire=/^[A-Za-z0-9_-]+$/;
type Env=Record<string,string|undefined>;
type Config={privateKey:KeyObject;publicKey:string;subject:string;key:Buffer};
type Stored={sessionId:string;sealed:string;vapidKeyHash?:string};
const stored=z.object({sessionId:z.string().uuid(),sealed:z.string().min(1).max(2800),vapidKeyHash:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict();

/** Exact HTTPS service origins only. No alternate ports, redirects, URL
 * credentials, query, fragments, arbitrary subdomains or encoded path. */
export function supportedPushEndpoint(raw:string):URL|null{
  if(raw.length>1800||!raw.startsWith("https://"))return null;
  try{
    const u=new URL(raw);
    if(u.href!==raw||u.username||u.password||u.search||u.hash||u.port)return null;
    if(u.origin==="https://fcm.googleapis.com"&&/^\/fcm\/send\/[A-Za-z0-9_:-]{24,1600}$/.test(u.pathname))return u;
    if(u.origin==="https://web.push.apple.com"&&/^\/[A-Za-z0-9_-]{24,1600}$/.test(u.pathname))return u;
  }catch{return null;}
  return null;
}
export function configuredWebPush(env:Env=process.env):Config|null{
  if((env.AION_WEB_PUSH_ENABLED!==undefined&&env.AION_WEB_PUSH_ENABLED!=="1")||!env.AION_WEB_PUSH_VAPID_JWK||!env.AION_WEB_PUSH_ENDPOINT_KEY||!env.AION_WEB_PUSH_CONTACT)return null;
  const subject=env.AION_WEB_PUSH_CONTACT;
  if(!/^mailto:[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(subject)||subject.length>254||!wire.test(env.AION_WEB_PUSH_ENDPOINT_KEY))return null;
  try{
    const key=Buffer.from(env.AION_WEB_PUSH_ENDPOINT_KEY,"base64url");
    if(key.length!==32||key.toString("base64url")!==env.AION_WEB_PUSH_ENDPOINT_KEY)return null;
    const jwk=z.object({kty:z.literal("EC"),crv:z.literal("P-256"),d:z.string().regex(wire),x:z.string().regex(wire),y:z.string().regex(wire)}).strict().parse(JSON.parse(env.AION_WEB_PUSH_VAPID_JWK));
    if([jwk.d,jwk.x,jwk.y].some(s=>Buffer.from(s,"base64url").length!==32||Buffer.from(s,"base64url").toString("base64url")!==s))return null;
    const privateKey=createPrivateKey({key:jwk,format:"jwk"});
    const derived=createPublicKey(privateKey).export({format:"jwk"});
    if(derived.x!==jwk.x||derived.y!==jwk.y)return null;
    const publicKey=Buffer.concat([Buffer.from([4]),Buffer.from(jwk.x,"base64url"),Buffer.from(jwk.y,"base64url")]).toString("base64url");
    return {privateKey,publicKey,subject,key};
  }catch{return null;}
}

function seal(config:Config,endpoint:string,scope:string){
  const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",config.key,iv);
  cipher.setAAD(Buffer.from(scope,"utf8"));
  return Buffer.concat([iv,cipher.update(endpoint,"utf8"),cipher.final(),cipher.getAuthTag()]).toString("base64url");
}
function open(config:Config,value:string,scope:string){
  const bytes=Buffer.from(value,"base64url");
  if(bytes.length<29||bytes.length>1900)throw Error("PUSH_ENDPOINT_INVALID");
  const cipher=createDecipheriv("aes-256-gcm",config.key,bytes.subarray(0,12));
  cipher.setAAD(Buffer.from(scope,"utf8"));cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString("utf8");
}
const scopeKey=(user:string,device:string,session:string)=>JSON.stringify([deviceRoute,user,device,session]);

export async function webPushDeviceStatus(pool:AuthPool,user:string,session:string,device?:string,expectedBinding?:string,expectedPublicKey?:string){
  if(!device)return false;
  const {rows}=await pool.query(`SELECT 1 FROM api_idempotency d JOIN sessions s ON s.user_id=d.user_id
    AND s.id::text=(CASE WHEN d.route_key=$2 AND d.status='ACTIVE' THEN d.response_ref::jsonb->>'sessionId' END) AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    JOIN users u ON u.id=d.user_id AND u.status='ACTIVE'
    WHERE d.user_id=$1 AND d.route_key=$2 AND d.request_id=$3 AND d.status='ACTIVE' AND d.expires_at>clock_timestamp() AND s.id=$4 AND ($5::text IS NULL OR (d.response_ref=$5 AND EXISTS(SELECT 1 FROM user_settings prefs WHERE prefs.user_id=d.user_id
      AND prefs.notification_preferences->'push'='true'::jsonb)))
      AND ($6::text IS NULL OR (CASE WHEN d.route_key=$2 AND d.status='ACTIVE' THEN d.response_ref::jsonb->>'vapidKeyHash' END)=$6)`,
    [user,deviceRoute,device,session,expectedBinding??null,expectedPublicKey?digest(expectedPublicKey):null]);
  return rows.length===1;
}

export async function registerWebPush(pool:AuthPool,config:Config,user:string,session:string,device:string,endpoint:string){
  const checked=supportedPushEndpoint(endpoint);
  if(!checked)return false;
  const endpointHash=digest(checked.href),db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[allowed]}=await db.query(`SELECT c.user_id FROM system_controls c JOIN users u ON u.id=c.user_id AND u.status='ACTIVE'
      JOIN sessions s ON s.user_id=u.id AND s.id=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      WHERE c.user_id=$1 FOR UPDATE OF c FOR SHARE OF s`,[user,session]);
    if(!allowed){await db.query("ROLLBACK");return false;}
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[deviceRoute+":"+endpointHash]);
    const {rows:[collision]}=await db.query(`SELECT 1 FROM api_idempotency d JOIN sessions s ON s.user_id=d.user_id
      AND s.id::text=(CASE WHEN d.route_key=$1 AND d.status='ACTIVE' THEN d.response_ref::jsonb->>'sessionId' END) AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      WHERE d.route_key=$1 AND d.status='ACTIVE' AND d.payload_hash=$2 AND d.expires_at>clock_timestamp()
        AND (d.user_id<>$3 OR d.request_id<>$4) LIMIT 1`,[deviceRoute,endpointHash,user,device]);
    if(collision){await db.query("ROLLBACK");return false;}
    const {rows:[count]}=await db.query<{n:number}>(`SELECT count(*)::int AS n FROM api_idempotency d
      JOIN sessions s ON s.user_id=d.user_id AND s.id::text=(CASE WHEN d.route_key=$2 AND d.status='ACTIVE' THEN d.response_ref::jsonb->>'sessionId' END)
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      WHERE d.user_id=$1 AND d.route_key=$2 AND d.status='ACTIVE' AND d.expires_at>clock_timestamp() AND d.request_id<>$3`,[user,deviceRoute,device]);
    if(!count||count.n>=8){await db.query("ROLLBACK");return false;}
    const binding:Stored={sessionId:session,sealed:seal(config,checked.href,scopeKey(user,device,session)),vapidKeyHash:digest(config.publicKey)};
    await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status,expires_at)
      VALUES($1,$2,$3,$4,$5,'ACTIVE',clock_timestamp()+interval '30 days')
      ON CONFLICT(user_id,route_key,request_id) DO UPDATE SET payload_hash=EXCLUDED.payload_hash,response_ref=EXCLUDED.response_ref,
        status='ACTIVE',created_at=CASE WHEN api_idempotency.status='ACTIVE' AND api_idempotency.payload_hash=EXCLUDED.payload_hash
          AND api_idempotency.response_ref::jsonb->>'sessionId'=EXCLUDED.response_ref::jsonb->>'sessionId'
          AND api_idempotency.response_ref::jsonb->>'vapidKeyHash'=EXCLUDED.response_ref::jsonb->>'vapidKeyHash'
          AND api_idempotency.expires_at>clock_timestamp() THEN api_idempotency.created_at ELSE clock_timestamp() END,
        expires_at=EXCLUDED.expires_at`,[user,deviceRoute,device,endpointHash,JSON.stringify(binding)]);
    await db.query("COMMIT");return true;
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}finally{db.release();}
}
export async function revokeWebPush(pool:AuthPool,user:string,device:string){
  await pool.query("UPDATE api_idempotency SET status='REVOKED',response_ref=NULL,expires_at=clock_timestamp() WHERE user_id=$1 AND route_key=$2 AND request_id=$3",[user,deviceRoute,device]);
}

export async function sendEmptyPush(config:Config,endpoint:string,send:typeof fetch=fetch,now=Date.now()){
  const target=supportedPushEndpoint(endpoint);
  if(!target)throw Error("PUSH_ENDPOINT_INVALID");
  const encode=(x:object)=>Buffer.from(JSON.stringify(x)).toString("base64url");
  const jwt=encode({typ:"JWT",alg:"ES256"})+"."+encode({aud:target.origin,exp:Math.floor(now/1000)+600,sub:config.subject});
  const proof=sign("sha256",Buffer.from(jwt),{key:config.privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url");
  const response=await send(target,{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),
    headers:{Authorization:"vapid t="+jwt+"."+proof+", k="+config.publicKey,TTL:"300",Urgency:"low"}});
  await response.body?.cancel().catch(()=>undefined);
  return response.status>=200&&response.status<300?"ACCEPTED":response.status===404||response.status===410?"EXPIRED":"UNKNOWN";
}

/** Process one eligible notification/device pair. A claim is durable
 * before I/O and never reissued, including crash/timeouts and ambiguous HTTP. */
export async function sweepWebPush(pool:AuthPool,ownerSub:string,config:Config){
  const {rows:[candidate]}=await pool.query<{user_id:string;device_id:string;notification_id:string;payload_hash:string;response_ref:string}>(`
    SELECT d.user_id,d.request_id AS device_id,n.id AS notification_id,d.payload_hash,d.response_ref
    FROM api_idempotency d JOIN users u ON u.id=d.user_id AND u.status='ACTIVE' AND u.google_issuer=$1 AND u.google_sub=$2
    JOIN user_settings prefs ON prefs.user_id=d.user_id AND prefs.notification_preferences->'push'='true'::jsonb
    JOIN sessions s ON s.user_id=d.user_id AND s.id::text=(CASE WHEN d.route_key=$3 AND d.status='ACTIVE' THEN d.response_ref::jsonb->>'sessionId' END)
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    JOIN notifications n ON n.user_id=d.user_id AND n.read_at IS NULL AND n.created_at>d.created_at
    WHERE d.route_key=$3 AND d.status='ACTIVE' AND d.expires_at>clock_timestamp()
      AND (CASE WHEN d.route_key=$3 AND d.status='ACTIVE' THEN d.response_ref::jsonb->>'vapidKeyHash' END)=$5
      AND n.created_at>clock_timestamp()-interval '24 hours'
      AND NOT EXISTS(SELECT 1 FROM api_idempotency x WHERE x.user_id=d.user_id AND x.route_key=$4
        AND x.request_id=d.request_id||':'||n.id::text)
    ORDER BY n.created_at,n.id,d.request_id LIMIT 1`,[GOOGLE_ISSUER,ownerSub,deviceRoute,deliveryRoute,digest(config.publicKey)]);
  if(!candidate)return false;
  const {user_id:user,device_id:device,notification_id:notification}=candidate;
  let binding:Stored,endpoint:string;
  try {
    binding=stored.parse(JSON.parse(candidate.response_ref));
    endpoint=open(config,binding.sealed,scopeKey(user,device,binding.sessionId));
    if(binding.vapidKeyHash!==digest(config.publicKey)||!supportedPushEndpoint(endpoint)||digest(endpoint)!==candidate.payload_hash)throw Error("PUSH_ENDPOINT_INVALID");
  } catch {
    // Quarantine the exact unreadable binding, not a newly registered replacement.
    // Otherwise a single expired key/corrupt envelope starves every future sweep.
    await pool.query(`UPDATE api_idempotency SET status='REVOKED',response_ref=NULL,expires_at=clock_timestamp()
      WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND response_ref=$4 AND payload_hash=$5 AND status='ACTIVE'`,
      [user,deviceRoute,device,candidate.response_ref,candidate.payload_hash]);
    return true;
  }
  const key=device+":"+notification;
  const {rows:[held]}=await pool.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status)
    SELECT d.user_id,$6,$7,d.payload_hash,'DISPATCHING'
    FROM api_idempotency d JOIN users u ON u.id=d.user_id AND u.status='ACTIVE'
    JOIN user_settings prefs ON prefs.user_id=d.user_id AND prefs.notification_preferences->'push'='true'::jsonb
    JOIN sessions s ON s.user_id=d.user_id AND s.id=$5 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    JOIN notifications n ON n.user_id=d.user_id AND n.id=$8 AND n.read_at IS NULL AND n.created_at>d.created_at AND n.created_at>clock_timestamp()-interval '24 hours'
    WHERE d.user_id=$1 AND d.route_key=$2 AND d.request_id=$3 AND d.response_ref=$4 AND d.status='ACTIVE' AND d.expires_at>clock_timestamp()
    ON CONFLICT(user_id,route_key,request_id) DO NOTHING RETURNING request_id`,
    [user,deviceRoute,device,candidate.response_ref,binding.sessionId,deliveryRoute,key,notification]);
  if(!held)return false;
  if(!await webPushDeviceStatus(pool,user,binding.sessionId,device,candidate.response_ref,config.publicKey)){
    await pool.query("UPDATE api_idempotency SET status='UNKNOWN' WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND status='DISPATCHING'",[user,deliveryRoute,key]);return true;
  }
  let outcome:"ACCEPTED"|"EXPIRED"|"UNKNOWN"="UNKNOWN";
  try{outcome=await sendEmptyPush(config,endpoint);}catch{/* Never log endpoint or retry. */}
  await pool.query("UPDATE api_idempotency SET status=$4 WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND status='DISPATCHING'",[user,deliveryRoute,key,outcome]);
  if(outcome==="EXPIRED")await pool.query("UPDATE api_idempotency SET status='REVOKED',response_ref=NULL,expires_at=clock_timestamp() WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND response_ref=$4",[user,deviceRoute,device,candidate.response_ref]);
  return true;
}

/** Drain a small backlog in the existing lane, honoring its admission budget. */
export async function drainWebPush(canStart:(minimumMs:number)=>boolean,step:()=>Promise<boolean>){
  for(let i=0;i<3&&canStart(6_000);i++){
    if(!await step())break;
  }
}
