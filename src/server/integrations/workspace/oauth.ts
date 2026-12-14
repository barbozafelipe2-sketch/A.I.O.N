import {createCipheriv,createDecipheriv,randomBytes} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../../auth/identity.js";
import {PostgresAuthFlowStore} from "../../auth/postgres.js";
import {makeGoogleTokenVerifier} from "../../auth/google.js";
import {newOpaqueToken,newPkcePair,sha256Hex,GOOGLE_AUTHORIZE_URL,AUTH_FLOW_TTL_MS} from "../../auth/oidc.js";

export const services=z.enum(["drive","docs","sheets"]);
export type Service=z.infer<typeof services>;
export const oauthServices=z.enum(["drive","docs","sheets","gmail","calendar","contacts"]);
export type OAuthService=z.infer<typeof oauthServices>;
// AION-004: gmail/calendar grants carry the write scopes alongside the read
// scopes (gmail.send, calendar.events) so the send/create dispatch layer can
// run on the same credential foundation. A grant issued before this change
// holds only the read scope and fails the exact-set check in token() below
// (WRONG_SCOPE) — the owner reconnects and consents to the wider set; there
// is no silent scope upgrade.
export const scopes:Record<OAuthService,string>={
  drive:"https://www.googleapis.com/auth/drive.file",
  docs:"https://www.googleapis.com/auth/drive.file",
  sheets:"https://www.googleapis.com/auth/drive.file",
  gmail:"https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
  calendar:"https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events",
  contacts:"https://www.googleapis.com/auth/contacts.readonly",
};
export const path="/api/v1/workspace";
export function settings(service:OAuthService,origin:string,raw?:string){
  const env=process.env,prefix="AION_"+service.toUpperCase();
  const client_id=env[prefix+"_CLIENT_ID"],client_secret=env[prefix+"_CLIENT_SECRET"];
  const version=env.OAUTH_ACTIVE_VERSION;
  if(env[prefix+"_ENABLED"]!=="true"||!client_id||!client_secret||!version||!raw||
    !origin.startsWith("https://"))return null;
  const keys=z.record(z.string().regex(/^[A-Za-z0-9+/]{43}=$/)).parse(JSON.parse(raw));
  function key(v:string){
    const encoded=keys[v];
    if(!Object.hasOwn(keys,v)||!encoded)throw Error("KEY_UNAVAILABLE");
    return Buffer.from(encoded,"base64");
  }
  key(version);
  return {service,client_id,client_secret,version,key,redirect_uri:origin+path};
}
type Config=NonNullable<ReturnType<typeof settings>>;
export function grant(pool:AuthPool,user:string,sub:string,session:string,secret:string,c:Config){
  const {client_id,client_secret,redirect_uri,service,version}=c;
  const scope=scopes[service];
  const flows=new PostgresAuthFlowStore(pool,secret+":workspace");
  const binding=JSON.stringify([user,sub,service,client_id]);
  const stateHash=(state:string)=>sha256Hex(JSON.stringify([binding,session,state]));
  const params=[user,service,sub];
  const where="user_id=$1 AND provider='google' AND service=$2 AND subject=$3 AND revoked_at IS NULL";
  async function begin(){
    const state=service+"."+newOpaqueToken(),nonce=newOpaqueToken(),pair=newPkcePair(),now=Date.now();
    await flows.save({stateHash:stateHash(state),nonce,pkceVerifier:pair.verifier,returnPath:"/",
      createdAt:now,expiresAt:now+AUTH_FLOW_TTL_MS,consumedAt:null});
    return GOOGLE_AUTHORIZE_URL+"?"+new URLSearchParams({client_id,redirect_uri,state,nonce,
      scope:"openid "+scope,response_type:"code",access_type:"offline",prompt:"consent",
      code_challenge:pair.challenge,code_challenge_method:"S256"});
  }
  async function token(fields:Record<string,string>){
    const res=await fetch("https://oauth2.googleapis.com/token",{method:"POST",redirect:"error",
      signal:AbortSignal.timeout(9000),body:new URLSearchParams({client_id,client_secret,...fields})});
    if(!res.ok)throw Error("RECONNECT");
    const t=z.object({access_token:z.string().min(1),refresh_token:z.string().min(1).optional(),
      id_token:z.string().optional(),scope:z.string().optional()}).parse(await res.json());
    if(t.scope){
      const required=scope.split(" "),granted=t.scope.split(" ");
      if(required.some(s=>!granted.includes(s))||granted.some(s=>s!=="openid"&&!required.includes(s)))
        throw Error("WRONG_SCOPE");
    }
    return t;
  }
  async function finish(state:string,code:string){
    const flow=await flows.consume(stateHash(state),Date.now());
    if(!flow||!code)throw Error("INVALID_FLOW");
    const t=await token({grant_type:"authorization_code",code,code_verifier:flow.pkceVerifier,redirect_uri});
    if(!t.id_token||!t.refresh_token||!t.scope)throw Error("INCOMPLETE");
    const id=await makeGoogleTokenVerifier(client_id)(t.id_token);
    if(id.subject!==sub||id.nonce!==flow.nonce||!(id.expiresAt>Date.now()/1000))throw Error("WRONG_ACCOUNT");
    const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",c.key(version),iv);
    cipher.setAAD(Buffer.from(binding));
    const data=Buffer.concat([iv,cipher.update(t.refresh_token),cipher.final(),cipher.getAuthTag()]);
    await pool.query(`INSERT INTO oauth_credentials(user_id,provider,service,subject,scope_set,ciphertext,key_version)
      VALUES($1,'google',$2,$3,$4,$5,$6) ON CONFLICT(user_id,provider,service,subject) DO UPDATE SET
      scope_set=excluded.scope_set,ciphertext=excluded.ciphertext,key_version=excluded.key_version,
      revoked_at=NULL,expires_at=NULL,updated_at=now()`,[...params,JSON.stringify(["openid",...scope.split(" ")]),data.toString("base64"),version]);
  }
  async function credential(){
    const {rows:[row]}=await pool.query<{ciphertext:string;key_version:string}>(
      "SELECT ciphertext,key_version FROM oauth_credentials WHERE "+where,params);
    if(!row)throw Error("RECONNECT");
    const data=Buffer.from(row.ciphertext,"base64");
    const cipher=createDecipheriv("aes-256-gcm",c.key(row.key_version),data.subarray(0,12));
    cipher.setAAD(Buffer.from(binding));
    cipher.setAuthTag(data.subarray(-16));
    return {raw:Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]).toString(),stored:row.ciphertext};
  }
  async function access(){
    const {raw,stored}=await credential();
    const result=await token({grant_type:"refresh_token",refresh_token:raw});
    // A refresh started before a disconnect must not authorize a new read.
    const {rows}=await pool.query("SELECT 1 FROM oauth_credentials WHERE "+where+" AND ciphertext=$4",[...params,stored]);
    if(!rows.length)throw Error("RECONNECT");
    return result.access_token;
  }
  async function revoke(){
    const {raw,stored}=await credential();
    const res=await fetch("https://oauth2.googleapis.com/revoke",{method:"POST",redirect:"error",
      signal:AbortSignal.timeout(9000),body:new URLSearchParams({token:raw})});
    if(!res.ok&&!(res.status===400&&z.object({error:z.literal("invalid_token")}).safeParse(await res.json()).success))throw Error("REVOKE_FAILED");
    await pool.query("UPDATE oauth_credentials SET revoked_at=now(),ciphertext='',updated_at=now() WHERE "+where+
      " AND ciphertext=$4",[...params,stored]);
  }
  return {begin,finish,access,revoke};
}
