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
// Combined scopes require explicit consent. Previously authorized read-only
// Gmail and Calendar grants remain usable for reads, not writes.
export const scopes:Record<OAuthService,string>={
  drive:"https://www.googleapis.com/auth/drive.file",
  docs:"https://www.googleapis.com/auth/drive.file",
  sheets:"https://www.googleapis.com/auth/drive.file",
  gmail:"https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
  calendar:"https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events",
  contacts:"https://www.googleapis.com/auth/contacts.readonly",
};
export function exactWorkspaceScopes(required:string,granted:string){
  const expected=new Set(required.split(/\s+/).filter(Boolean)),actual=new Set(granted.split(/\s+/).filter(Boolean));
  actual.delete("openid");
  return expected.size===actual.size&&[...expected].every(scope=>actual.has(scope));
}
export function workspaceRefreshScope(service:OAuthService,stored:unknown,usage:"read"|"write"){
  const parsed=z.array(z.string().min(1)).safeParse(stored);
  if(!parsed.success||parsed.data.some(s=>/\s/.test(s)))throw Error("WRONG_SCOPE");
  const granted=parsed.data.join(" "),full=scopes[service];
  if(exactWorkspaceScopes(full,granted))return full;
  const legacy=service==="gmail"||service==="calendar"?full.split(" ")[0]:undefined;
  if(usage==="read"&&legacy&&exactWorkspaceScopes(legacy,granted))return legacy;
  throw Error("WRONG_SCOPE");
}
export type WorkspaceAccessMode="read"|"write";
export const hasSeparateWriteConsent=(service:OAuthService)=>service==="gmail"||service==="calendar";
function consentScope(service:OAuthService,mode:WorkspaceAccessMode){
  return mode==="read"&&hasSeparateWriteConsent(service)?scopes[service].split(" ")[0]!:scopes[service];
}
export function storedWorkspaceConsent(service:OAuthService,stored:unknown):"NONE"|"READ_ONLY"|"READ_WRITE"|"APP_FILES"|"RECONNECT"{
  if(stored===null)return "NONE";
  try{
    const active=workspaceRefreshScope(service,stored,"read");
    return hasSeparateWriteConsent(service)?active===scopes[service]?"READ_WRITE":"READ_ONLY":
      service==="contacts"?"READ_ONLY":"APP_FILES";
  }catch{return "RECONNECT";}
}
export const path="/api/v1/workspace";
export function settings(service:OAuthService,origin:string,raw?:string,env:Record<string,string|undefined>=process.env){
  const prefix="AION_"+service.toUpperCase(),enabled=env[prefix+"_ENABLED"];
  // Availability is not a grant: each connection still has its own PKCE
  // flow and owner consent. Do not fall back if an explicit dedicated
  // credential was supplied only partially.
  if(enabled===undefined?env.APP_ENV!=="production":!["true","1"].includes(enabled))return null;
  const dedicatedId=env[prefix+"_CLIENT_ID"],dedicatedSecret=env[prefix+"_CLIENT_SECRET"];
  const dedicated=dedicatedId!==undefined||dedicatedSecret!==undefined;
  const client_id=dedicated?dedicatedId:env.GOOGLE_CLIENT_ID;
  const client_secret=dedicated?dedicatedSecret:env.GOOGLE_CLIENT_SECRET;
  const version=env.OAUTH_ACTIVE_VERSION;
  if(!client_id||!client_secret||!version||!raw||
    !origin.startsWith("https://"))return null;
  // Invalid encryption configuration must fail closed without taking down
  // unrelated providers. Never derive encryption from the login secret.
  let keys:Record<string,string>;
  try{
    keys=z.record(z.string(),z.string().regex(/^[A-Za-z0-9+/]{43}=$/)).parse(JSON.parse(raw));
    if(!Object.hasOwn(keys,version)||Buffer.from(keys[version]!,"base64").toString("base64")!==keys[version])return null;
  }catch{return null;}
  function key(v:string){
    const encoded=keys[v];
    if(!Object.hasOwn(keys,v)||!encoded)throw Error("KEY_UNAVAILABLE");
    const decoded=Buffer.from(encoded,"base64");
    if(decoded.length!==32||decoded.toString("base64")!==encoded)throw Error("KEY_UNAVAILABLE");
    return decoded;
  }
  key(version);
  // Google revocation is project-wide. A known shared client must not
  // revoke the other connections (or the login) on disconnecting one.
  const sharedClient=!dedicated||client_id===env.GOOGLE_CLIENT_ID||
    oauthServices.options.some(other=>other!==service&&env["AION_"+other.toUpperCase()+"_CLIENT_ID"]===client_id);
  return {service,client_id,client_secret,version,key,redirect_uri:origin+path,sharedClient};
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
  async function begin(mode:WorkspaceAccessMode="read"){
    if(mode==="write"&&!hasSeparateWriteConsent(service))throw Error("INVALID_FLOW");
    const state=service+"."+mode+"."+newOpaqueToken(),nonce=newOpaqueToken(),pair=newPkcePair(),now=Date.now();
    await flows.save({stateHash:stateHash(state),nonce,pkceVerifier:pair.verifier,returnPath:"/",
      createdAt:now,expiresAt:now+AUTH_FLOW_TTL_MS,consumedAt:null});
    return GOOGLE_AUTHORIZE_URL+"?"+new URLSearchParams({client_id,redirect_uri,state,nonce,
      scope:"openid "+consentScope(service,mode),response_type:"code",access_type:"offline",prompt:"consent",
      include_granted_scopes:"false",code_challenge:pair.challenge,code_challenge_method:"S256"});
  }
  async function token(fields:Record<string,string>,expected=scope){
    const res=await fetch("https://oauth2.googleapis.com/token",{method:"POST",redirect:"error",
      signal:AbortSignal.timeout(9000),body:new URLSearchParams({client_id,client_secret,...fields})});
    if(!res.ok)throw Error("RECONNECT");
    const t=z.object({access_token:z.string().min(1),refresh_token:z.string().min(1).optional(),
      id_token:z.string().optional(),scope:z.string().optional()}).parse(await res.json());
    if(t.scope!==undefined&&!exactWorkspaceScopes(expected,t.scope))throw Error("WRONG_SCOPE");
    return t;
  }
  async function finish(state:string,code:string){
    const flow=await flows.consume(stateHash(state),Date.now());
    if(!flow||!code)throw Error("INVALID_FLOW");
    // The exact state is already bound to this session, service and PKCE flow.
    // A legacy two-part state requested the full grant before mode existed.
    const parts=state.split(".");
    const expected=parts.length===2?scope:parts[1]==="read"?consentScope(service,"read"):
      parts[1]==="write"&&hasSeparateWriteConsent(service)?scope:null;
    if(!expected)throw Error("INVALID_FLOW");
    const t=await token({grant_type:"authorization_code",code,code_verifier:flow.pkceVerifier,redirect_uri},expected);
    if(!t.id_token||!t.refresh_token||!t.scope)throw Error("INCOMPLETE");
    const id=await makeGoogleTokenVerifier(client_id)(t.id_token);
    if(id.subject!==sub||id.nonce!==flow.nonce||!(id.expiresAt>Date.now()/1000))throw Error("WRONG_ACCOUNT");
    const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",c.key(version),iv);
    cipher.setAAD(Buffer.from(binding));
    const data=Buffer.concat([iv,cipher.update(t.refresh_token),cipher.final(),cipher.getAuthTag()]);
    await pool.query(`INSERT INTO oauth_credentials(user_id,provider,service,subject,scope_set,ciphertext,key_version)
      VALUES($1,'google',$2,$3,$4,$5,$6) ON CONFLICT(user_id,provider,service,subject) DO UPDATE SET
      scope_set=excluded.scope_set,ciphertext=excluded.ciphertext,key_version=excluded.key_version,
      revoked_at=NULL,expires_at=NULL,updated_at=now()`,[...params,JSON.stringify(["openid",...expected.split(" ")]),data.toString("base64"),version]);
  }
  async function credential(){
    const {rows:[row]}=await pool.query<{ciphertext:string;key_version:string;scope_set:unknown}>(
      "SELECT ciphertext,key_version,scope_set FROM oauth_credentials WHERE "+where,params);
    if(!row)throw Error("RECONNECT");
    try{
      const data=Buffer.from(row.ciphertext,"base64");
      const cipher=createDecipheriv("aes-256-gcm",c.key(row.key_version),data.subarray(0,12));
      cipher.setAAD(Buffer.from(binding));
      cipher.setAuthTag(data.subarray(-16));
      return {raw:Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]).toString(),stored:row.ciphertext,scopeSet:row.scope_set};
    }catch{throw Error("RECONNECT");}
  }
  async function access(usage:"read"|"write"="read"){
    const {raw,stored,scopeSet}=await credential();
    const expected=workspaceRefreshScope(service,scopeSet,usage);
    const result=await token({grant_type:"refresh_token",refresh_token:raw},expected);
    // A refresh started before a disconnect must not authorize a new read.
    const {rows}=await pool.query("SELECT 1 FROM oauth_credentials WHERE "+where+" AND ciphertext=$4",[...params,stored]);
    if(!rows.length)throw Error("RECONNECT");
    return result.access_token;
  }
  async function revoke(){
    if(c.sharedClient){
      // Per-service local revocation blocks any future refresh from this
      // AION connection without revoking the shared Google project grant.
      await pool.query("UPDATE oauth_credentials SET revoked_at=now(),ciphertext='',updated_at=now() WHERE "+where,params);
      return {providerRevoked:false};
    }
    const {raw,stored}=await credential();
    const res=await fetch("https://oauth2.googleapis.com/revoke",{method:"POST",redirect:"error",
      signal:AbortSignal.timeout(9000),body:new URLSearchParams({token:raw})});
    if(!res.ok&&!(res.status===400&&z.object({error:z.literal("invalid_token")}).safeParse(await res.json()).success))throw Error("REVOKE_FAILED");
    await pool.query("UPDATE oauth_credentials SET revoked_at=now(),ciphertext='',updated_at=now() WHERE "+where+
      " AND ciphertext=$4",[...params,stored]);
    return {providerRevoked:true};
  }
  return {begin,finish,access,revoke};
}
