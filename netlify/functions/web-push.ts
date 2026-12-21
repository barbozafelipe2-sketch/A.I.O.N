import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {configuredWebPush,registerWebPush,revokeWebPush,webPushDeviceStatus} from "../../src/server/notifications/web-push.js";

const path="/api/v1/notifications/web-push",deviceId=z.string().uuid();
const command=z.discriminatedUnion("action",[
  z.object({action:z.literal("REGISTER"),deviceId,endpoint:z.string().max(1800),consent:z.literal(true)}).strict(),
  z.object({action:z.literal("REVOKE"),deviceId}).strict(),
]);
export default safeHandler(path,async req=>{
  const rid=newRequestId(),url=new URL(req.url),deny=(status:number,code:string)=>fail(status,code,"Web Push unavailable",false,rid);
  if(url.pathname!==path)return deny(404,"NOT_FOUND");
  const auth=await requireSession(req,rid);if("response" in auth)return auth.response;
  const {rt,session,principal}=auth.authed;
  const pool=rt.authPool;if(!pool||!rt.config.sessionSecret)return deny(503,"STORAGE_UNAVAILABLE");
  const user=principal.userId,headers={"cache-control":"private, no-store"};
  const config=rt.config.appEnv==="production"?configuredWebPush():null;
  if(req.method==="GET"){
    const device=url.searchParams.get("device");
    if([...url.searchParams.keys()].some(k=>k!=="device")||url.searchParams.getAll("device").length>1||
      (device!==null&&!deviceId.safeParse(device).success))return deny(400,"INVALID_DEVICE");
    return ok({available:config!==null,publicKey:config?.publicKey??null,
      registered:await webPushDeviceStatus(pool,user,session.id,device??undefined,undefined,config?.publicKey)},rid,headers);
  }
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(url.search||req.headers.get("origin")!==rt.config.appOrigin||!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))
    return deny(403,"CSRF_INVALID");
  let input:unknown;try{input=await readProjectJson(req,4096);}catch{return deny(400,"INVALID_DEVICE");}
  const data=command.safeParse(input);if(!data.success)return deny(400,"INVALID_DEVICE");
  if(data.data.action==="REVOKE"){
    await revokeWebPush(pool,user,data.data.deviceId);return ok({registered:false},rid,headers);
  }
  if(!config)return deny(503,"WEB_PUSH_DISABLED");
  const allowed=await registerWebPush(pool,config,user,session.id,data.data.deviceId,data.data.endpoint);
  return allowed?ok({registered:true},rid,headers):deny(409,"DEVICE_NOT_REGISTERED");
});
export const config:Config={path:"/api/v1/notifications/web-push"};
