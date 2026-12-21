import {productionFeature} from "../../config/production-feature.js";
import {createHash,createHmac,randomUUID,timingSafeEqual} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../../auth/identity.js";
import {buildUrl,checked,requestJson,IntegrationReadError,executeGitHubIssueWrite,makeGoogleReadTransport,githubAcceptedIssue,readAcceptedGitHubIssue} from "../hosted-read.js";
import {buildSendMessageRequest,sendGmailMessage,buildGetMessageRequest,listGmailMessages,encodeSubject} from "./gmail.js";
import {buildCreateEventRequest,projectCalendarEvent,listCalendarEvents,type CalendarEventSummary} from "./calendar.js";
import {canonicalInstant,type GoogleApiTransport} from "./google-api.js";
import {buildCreateIssueRequest} from "../github/github.js";

const id=z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const text=z.string().min(1).max(20000).refine(s=>!s.includes(String.fromCharCode(0)));
const cell=z.union([z.string().max(4000),z.number().finite(),z.boolean()]);
const cells=z.array(z.array(cell).min(1).max(26)).min(1).max(100)
  .refine(rows=>rows.every(row=>row.length===rows[0]!.length));
const email=z.string().email().max(320);
const gmailInput=z.object({to:z.union([email,z.array(email).min(1).max(50)]),cc:z.array(email).max(50).optional(),
  subject:z.string().trim().min(1).max(998).refine(s=>!/[\u0000-\u001f\u007f]/.test(s)),text}).strict();
const calendarInput=z.object({summary:z.string().trim().min(1).max(998),description:z.string().max(8192).optional(),
  start:canonicalInstant,end:canonicalInstant}).strict().refine(x=>Date.parse(x.end)>Date.parse(x.start));
const issueInput=z.object({title:z.string().trim().min(1).max(256),body:z.string().max(16384).optional(),
  labels:z.array(z.string().min(1).max(64)).max(16).optional()}).strict();
export const workspaceWriteInput=z.discriminatedUnion("action",[
  z.object({action:z.literal("drive.createText"),folderId:id,name:z.string().trim().min(1).max(120),text}).strict(),
  z.object({action:z.literal("docs.appendText"),fileId:id,text}).strict(),
  z.object({action:z.literal("sheets.appendRows"),fileId:id,range:z.string().min(1).max(200),values:cells}).strict(),
  z.object({action:z.literal("gmail.send"),message:gmailInput}).strict(),
  z.object({action:z.literal("calendar.create"),event:calendarInput}).strict(),
  z.object({action:z.literal("github.createIssue"),repo:z.string().regex(/^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).refine(s=>!s.endsWith("/.")&&!s.endsWith("/..")),issue:issueInput}).strict(),
]);
export type WorkspaceWriteInput=z.infer<typeof workspaceWriteInput>;
export function extendedMissionWrite(input:WorkspaceWriteInput){
  return input.action==="gmail.send"||input.action==="calendar.create"||input.action==="github.createIssue";
}
export function workspaceWriteFeatureEnabled(env:Record<string,string|undefined>=process.env){
  return productionFeature(env,"AION_INTEGRATION_WRITES_ENABLED")&&productionFeature(env,"AION_MISSION_WORKSPACE_ZERO_COST_HOMOLOGATED");
}
export function missionWriteEnabled(input:WorkspaceWriteInput,env:Record<string,string|undefined>=process.env){
  if(!workspaceWriteFeatureEnabled(env))return false;
  if(input.action==="gmail.send")return productionFeature(env,"AION_MISSION_GMAIL_WRITE_ENABLED");
  if(input.action==="calendar.create")return productionFeature(env,"AION_MISSION_CALENDAR_WRITE_ENABLED");
  if(input.action==="github.createIssue")return env.AION_MISSION_GITHUB_WRITE_ENABLED==="1";
  return true;
}
export type WriteScope={userId:string;sessionId:string;secret:string};
export type WriteReceipt={state:"CONFIRMED";fileId:string;providerRef:string;responseHash:string};
const route="POST /api/v1/integrations/write";
const digest=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const fingerprint=(input:WorkspaceWriteInput)=>digest(JSON.stringify(input));
export const driveReconcileInput=workspaceWriteInput.options[0];
export const gmailReconcileInput=workspaceWriteInput.options[3];
export const calendarReconcileInput=workspaceWriteInput.options[4];
export function prepareWorkspaceWrite(scope:WriteScope,input:WorkspaceWriteInput,now=Date.now(),operationId:string=randomUUID()){
  const expires=now+120000;
  const signature=sign(scope,operationId,expires,input);
  return {operationId,expires,signature,input};
}
function sign(scope:WriteScope,operationId:string,expires:number,input:WorkspaceWriteInput){
  return createHmac("sha256",scope.secret).update(JSON.stringify([route,scope.userId,scope.sessionId,operationId,expires,fingerprint(input)])).digest("hex");
}
export function verifyWorkspaceWrite(scope:WriteScope,approval:{operationId:string;expires:number;signature:string;input:WorkspaceWriteInput},now=Date.now()){
  if(approval.expires<=now||approval.expires>now+120000||!/^[a-f0-9]{64}$/.test(approval.signature))return false;
  return timingSafeEqual(Buffer.from(approval.signature,"hex"),Buffer.from(sign(scope,approval.operationId,approval.expires,approval.input),"hex"));
}

export async function writeStatus(pool:AuthPool,userId:string,operationId:string){
  const {rows:[row]}=await pool.query<{status:string;response_ref:string|null}>(
    "SELECT status,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",[userId,route,operationId]);
  if(!row)return null;
  return {state:row.status,receipt:row.status==="CONFIRMED"&&row.response_ref?JSON.parse(row.response_ref) as WriteReceipt:null};
}

/** A single explicit, session-bound approval can reserve at most one write.
 * A lost response leaves the operation pending/uncertain; no automatic retry.
 * No provider call is made inside a database transaction. */
async function claim(pool:AuthPool,scope:WriteScope,operationId:string,input:WorkspaceWriteInput,expires:number){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[control]}=await db.query("SELECT c.user_id FROM system_controls c JOIN users u ON u.id=c.user_id AND u.status='ACTIVE' WHERE c.user_id=$1 AND c.dispatch_enabled AND clock_timestamp()<to_timestamp($2::float8/1000) AND EXISTS(SELECT 1 FROM sessions s WHERE s.user_id=c.user_id AND s.id=$3 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) FOR UPDATE OF c",[scope.userId,expires,scope.sessionId]);
    if(!control){await db.query("ROLLBACK");return "DENIED" as const;}
    const hash=fingerprint(input);
    const {rows:[prior]}=await db.query<{payload_hash:string}>("SELECT payload_hash FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",[scope.userId,route,operationId]);
    if(prior){await db.query("COMMIT");return prior.payload_hash===hash?"EXISTING" as const:"CONFLICT" as const;}
    const {rows:[count]}=await db.query<{n:number}>("SELECT count(*)::int AS n FROM audit_events WHERE user_id=$1 AND event_type='WORKSPACE_WRITE_RESERVED' AND occurred_at>clock_timestamp()-interval '1 minute'",[scope.userId]);
    if(!count||count.n>=5){await db.query("ROLLBACK");return "LIMIT" as const;}
    await db.query("INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status) VALUES($1,$2,$3,$4,'PENDING')",[scope.userId,route,operationId,hash]);
    await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES($1,'USER','WORKSPACE_WRITE_RESERVED','INTEGRATION',$2,$3::jsonb,clock_timestamp())",
      [scope.userId,operationId,JSON.stringify({action:input.action,payloadHash:hash})]);
    await db.query("COMMIT");return "CLAIMED" as const;
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
async function finish(pool:AuthPool,userId:string,operationId:string,state:"CONFIRMED"|"UNCERTAIN"|"DENIED",receipt?:WriteReceipt){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows}=await db.query("UPDATE api_idempotency SET status=$4,response_ref=CASE WHEN $4='UNCERTAIN' THEN response_ref ELSE $5 END WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND status='PENDING' RETURNING request_id",
      [userId,route,operationId,state,receipt?JSON.stringify(receipt):null]);
    if(!rows.length)throw Error("WRITE_RECEIPT_CONFLICT");
    await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES($1,'SYSTEM',$2,'INTEGRATION',$3,$4::jsonb,clock_timestamp())",
      [userId,"WORKSPACE_WRITE_"+state,operationId,JSON.stringify(receipt?{fileId:receipt.fileId,responseHash:receipt.responseHash}:{state})]);
    await db.query("COMMIT");
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}

const drive="https://www.googleapis.com",docs="https://docs.googleapis.com",sheets="https://sheets.googleapis.com";
const metadata=z.object({id,mimeType:z.string(),trashed:z.boolean(),ownedByMe:z.boolean(),shared:z.boolean(),capabilities:z.object({canEdit:z.boolean().optional(),canAddChildren:z.boolean().optional()})});
const fileType={folder:"application/vnd.google-apps.folder",docs:"application/vnd.google-apps.document",sheets:"application/vnd.google-apps.spreadsheet"};
function receipt(fileId:string,providerRef:string,body:unknown):WriteReceipt{
  return {state:"CONFIRMED",fileId,providerRef,responseHash:digest(JSON.stringify(body))};
}
export async function executeWorkspaceWrite(pool:AuthPool,scope:WriteScope,approval:{operationId:string;expires:number;signature:string;input:WorkspaceWriteInput},access:()=>Promise<string>,beforeEffect?:()=>Promise<boolean>,env:Record<string,string|undefined>=process.env){
  if(!verifyWorkspaceWrite(scope,approval))throw new IntegrationReadError("DENIED");
  const {operationId,input}=approval;
  if(extendedMissionWrite(input)&&(!beforeEffect||!missionWriteEnabled(input,env)))throw new IntegrationReadError("DENIED");
  // Claim checks the exact payload hash even for an existing operation ID.
  const claimed=await claim(pool,scope,operationId,input,approval.expires);
  if(claimed==="EXISTING")return writeStatus(pool,scope.userId,operationId);
  if(claimed!=="CLAIMED")throw new IntegrationReadError(claimed==="LIMIT"?"RATE_LIMIT":"DENIED");
  let dispatched=false;
  const assertDispatchAllowed=async()=>{
      const {rows:[allowed]}=await pool.query("SELECT 1 FROM system_controls c JOIN users u ON u.id=c.user_id AND u.status='ACTIVE' WHERE c.user_id=$1 AND c.dispatch_enabled AND clock_timestamp()<to_timestamp($2::float8/1000) AND EXISTS(SELECT 1 FROM sessions s WHERE s.user_id=c.user_id AND s.id=$3 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())",[scope.userId,approval.expires,scope.sessionId]);
      if(!allowed)throw new IntegrationReadError("DENIED");
  };
  const authorizeProviderWrite=async()=>{
    if(beforeEffect&&!await beforeEffect())throw new IntegrationReadError("DENIED");
    await assertDispatchAllowed();
    dispatched=true;
  };
  try{
    if(input.action==="gmail.send"||input.action==="calendar.create"||input.action==="github.createIssue"){
      // The extended routes are mission-only and retain the outer consumed
      // approval/lease fence immediately before the single provider effect.
      const guard=async()=>{
        if(!missionWriteEnabled(input,env)||!beforeEffect||!await beforeEffect())throw new IntegrationReadError("DENIED");
        await assertDispatchAllowed();
        dispatched=true;
      };
      let result:WriteReceipt;
      if(input.action==="github.createIssue"){
        buildCreateIssueRequest(input.repo,input.issue);
        const data=await executeGitHubIssueWrite(input.repo,input.issue,guard,env,identity=>
          recordAcceptedWrite(pool,scope,operationId,input,{kind:"GITHUB_ISSUE_ACCEPTED_V1",identity}));
        result={state:"CONFIRMED",fileId:String(data.number),providerRef:input.repo.toLowerCase()+"#"+data.number,responseHash:data.responseHash};
      }else{
        const isGmail=input.action==="gmail.send";
        const request=isGmail?buildSendMessageRequest(input.message):boundCalendarCreateRequest(operationId,input);
        const transport:GoogleApiTransport={async request(call){
          if(call.service!==request.service||call.method!=="POST"||call.path!==request.path||JSON.stringify(call.body)!==JSON.stringify(request.body))throw new IntegrationReadError("DENIED");
          const token=z.string().min(1).max(8192).parse(await access());
          await guard();
          return requestJson(buildUrl(isGmail?"https://gmail.googleapis.com":"https://www.googleapis.com",request.path,
            isGmail?undefined:{sendUpdates:"none"}),{method:"POST",headers:{authorization:"Bearer "+token,accept:"application/json","content-type":"application/json"},body:JSON.stringify(request.body)});
        }};
        if(input.action==="gmail.send"){
          const data=await sendGmailMessage(transport,input.message);
          const accepted=gmailAcceptedProof.parse({kind:"GMAIL_ACCEPTED_ID_V1",messageId:data.id,threadId:data.threadId});
          const bound=await pool.query(`UPDATE api_idempotency SET response_ref=$5
            WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND payload_hash=$4
              AND status='PENDING' AND response_ref IS NULL RETURNING request_id`,
            [scope.userId,route,operationId,fingerprint(input),JSON.stringify(accepted)]);
          if(bound.rows.length!==1)throw new IntegrationReadError("INVALID_RESPONSE");
          const found=await readExactGmailSent(accepted.messageId,accepted.threadId,input,access);
          if(!found)throw new IntegrationReadError("INVALID_RESPONSE");
          result=found;
        }else{
          checked(await transport.request(request));
          const found=await readBoundCalendarEvent(operationId,input,access);
          if(!found)throw new IntegrationReadError("INVALID_RESPONSE");
          result=found;
        }
      }
      await finish(pool,scope.userId,operationId,"CONFIRMED",result);
      return {state:"CONFIRMED",receipt:result};
    }
    const target=input.action==="drive.createText"?input.folderId:input.fileId;
    const token=z.string().min(1).max(8192).parse(await access());
    const headers={authorization:"Bearer "+token,accept:"application/json"};
    const get=async(origin:string,path:string,query?:Record<string,string>)=>checked(await requestJson(buildUrl(origin,path,query),{method:"GET",headers}));
    const meta=metadata.parse(await get(drive,"drive/v3/files/"+target,{fields:"id,mimeType,trashed,ownedByMe,shared,capabilities(canEdit,canAddChildren)"}));
    const wanted=input.action==="drive.createText"?fileType.folder:input.action==="docs.appendText"?fileType.docs:fileType.sheets;
    if(meta.id!==target||meta.trashed||!meta.ownedByMe||meta.shared||meta.mimeType!==wanted||
      (input.action==="drive.createText"?!meta.capabilities.canAddChildren:!meta.capabilities.canEdit))throw new IntegrationReadError("DENIED");
    // Refresh access before preparing the provider write.
    const refreshed=z.string().min(1).max(8192).parse(await access());
    const auth={authorization:"Bearer "+refreshed,accept:"application/json"};
    let result:WriteReceipt;
    if(input.action==="drive.createText"){
      const boundary="aion_"+randomUUID().replace(/-/g,"");
      const info={name:input.name,mimeType:"text/plain",parents:[target],appProperties:{aionOperation:operationId}};
      const body="--"+boundary+"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"+JSON.stringify(info)+
        "\r\n--"+boundary+"\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n"+input.text+"\r\n--"+boundary+"--\r\n";
      await authorizeProviderWrite();
      const data=z.object({id,mimeType:z.literal("text/plain")}).parse(checked(await requestJson(buildUrl(drive,"upload/drive/v3/files",{uploadType:"multipart",fields:"id,mimeType"}),{
        method:"POST",headers:{...auth,"content-type":"multipart/related; boundary="+boundary},body})));
      // A POST acknowledgement is not proof that the intended private text exists.
      const readToken=z.string().min(1).max(8192).parse(await access());
      const readback=checked(await requestJson(buildUrl(drive,"drive/v3/files/"+data.id,{
        fields:driveCreateReadbackFields
      }),{method:"GET",headers:{authorization:"Bearer "+readToken,accept:"application/json"}}));
      const verified=verifiedDriveCreateReceipt(readback,data.id,operationId,input);
      if(!verified)throw new IntegrationReadError("INVALID_RESPONSE");
      result=verified;
    }else if(input.action==="docs.appendText"){
      const current=revisionSchema.parse(await get(docs,"v1/documents/"+target,docsRevisionQuery));
      if(current.documentId!==target||!current.body.content.at(-1)?.paragraph)throw new IntegrationReadError("DENIED");
      await authorizeProviderWrite();
      const data=z.object({documentId:id,replies:z.array(z.unknown()).length(1),writeControl:z.object({requiredRevisionId:z.string().min(1).max(512)})})
        .parse(checked(await requestJson(buildUrl(docs,"v1/documents/"+target+":batchUpdate"),{method:"POST",
          headers:{...auth,"content-type":"application/json"},body:JSON.stringify({writeControl:{requiredRevisionId:current.revisionId},requests:[{insertText:{endOfSegmentLocation:{},text:input.text}}]})})));
      const revision=data.writeControl.requiredRevisionId;
      if(data.documentId!==target||revision===current.revisionId)throw new IntegrationReadError("INVALID_RESPONSE");
      const accepted=docsAppendAcceptance.parse({kind:"DOCS_ACCEPTED_V1",previousRevision:current.revisionId,
        previousEndIndex:current.body.content.at(-1)!.endIndex,revision});
      await recordAcceptedWrite(pool,scope,operationId,input,accepted);
      result=await verifyAcceptedDocsAppend(operationId,input,accepted,access);
    }else{
      await authorizeProviderWrite();
      const data=z.object({spreadsheetId:id,updates:z.object({updatedRange:z.string().min(1).max(512),updatedRows:z.number().int().nonnegative(),updatedCells:z.number().int().nonnegative()})})
        .parse(checked(await requestJson(buildUrl(sheets,"v4/spreadsheets/"+target+"/values/"+encodeURIComponent(input.range)+":append",{valueInputOption:"RAW",insertDataOption:"INSERT_ROWS"}),{
          method:"POST",headers:{...auth,"content-type":"application/json"},body:JSON.stringify({majorDimension:"ROWS",values:input.values})})));
      if(data.spreadsheetId!==target||data.updates.updatedRows!==input.values.length||data.updates.updatedCells!==input.values.length*input.values[0]!.length)throw new IntegrationReadError("INVALID_RESPONSE");
      const range=data.updates.updatedRange;
      const accepted=sheetAppendAcceptance.parse({kind:"SHEETS_ACCEPTED_V1",range});
      await recordAcceptedWrite(pool,scope,operationId,input,accepted);
      result=await verifyAcceptedSheetAppend(operationId,input,accepted,access);
    }
    await finish(pool,scope.userId,operationId,"CONFIRMED",result);
    return {state:"CONFIRMED",receipt:result};
  }catch(e){
    // If the provider may have received the write, never mark it retryable.
    // A failed receipt persistence also leaves the existing claim in place.
    await finish(pool,scope.userId,operationId,dispatched?"UNCERTAIN":"DENIED").catch(()=>undefined);
    throw e;
  }
}


  const revisionSchema=z.object({documentId:id,revisionId:z.string().min(1).max(512),
    body:z.object({content:z.array(z.object({endIndex:z.number().int().positive().safe(),
      paragraph:z.object({elements:z.array(z.object({textRun:z.object({content:z.string()}).optional()}))}).optional()})).min(1)})});
  const docsRevisionQuery={fields:"documentId,revisionId,body(content(endIndex,paragraph(elements(textRun(content)))))"};

const docsAppendAcceptance=z.object({kind:z.literal("DOCS_ACCEPTED_V1"),previousRevision:z.string().min(1).max(512),
  previousEndIndex:z.number().int().positive().safe(),revision:z.string().min(1).max(512)}).strict()
  .refine(data=>data.revision!==data.previousRevision);
const sheetAppendAcceptance=z.object({kind:z.literal("SHEETS_ACCEPTED_V1"),range:z.string().min(1).max(512)}).strict();
const githubIssueAcceptance=z.object({kind:z.literal("GITHUB_ISSUE_ACCEPTED_V1"),identity:githubAcceptedIssue}).strict();
type DocsAppendInput=Extract<WorkspaceWriteInput,{action:"docs.appendText"}>;
type SheetsAppendInput=Extract<WorkspaceWriteInput,{action:"sheets.appendRows"}>;
async function recordAcceptedWrite(pool:AuthPool,scope:WriteScope,operationId:string,input:WorkspaceWriteInput,accepted:unknown){
  const result=await pool.query(`UPDATE api_idempotency SET response_ref=$5
    WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND payload_hash=$4
      AND status='PENDING' AND response_ref IS NULL RETURNING request_id`,
    [scope.userId,route,operationId,fingerprint(input),JSON.stringify(accepted)]);
  if(result.rows.length!==1)throw new IntegrationReadError("INVALID_RESPONSE");
}
async function verifyAcceptedDocsAppend(operationId:string,input:DocsAppendInput,accepted:z.infer<typeof docsAppendAcceptance>,access:()=>Promise<string>){
  const {fileId:target}=input,{revision}=accepted;
  const readToken=z.string().min(1).max(8192).parse(await access());
  const verified=revisionSchema.parse(checked(await requestJson(buildUrl(docs,"v1/documents/"+target,docsRevisionQuery),{
    method:"GET",headers:{authorization:"Bearer "+readToken,accept:"application/json"}
  })));
  // Docs offsets count UTF-16 code units. Appending to the body occurs
  // before its terminal newline; only contiguous plain text can prove it.
  if(verified.documentId!==target||verified.revisionId!==revision||
    verified.body.content.at(-1)!.endIndex-accepted.previousEndIndex!==input.text.length)
    throw new IntegrationReadError("INVALID_RESPONSE");
  const wanted=input.text+"\n";
  let tail="";
  proof: for(let i=verified.body.content.length-1;i>=0&&tail.length<wanted.length;i--){
    const elements=verified.body.content[i]!.paragraph?.elements;
    if(!elements)break;
    for(let j=elements.length-1;j>=0&&tail.length<wanted.length;j--){
      const part=elements[j]!.textRun?.content;
      if(part===undefined)break proof;
      tail=(part+tail).slice(-wanted.length);
    }
  }
  if(tail!==wanted)throw new IntegrationReadError("INVALID_RESPONSE");
  return receipt(target,revision,{kind:"DOCS_EXACT_APPEND_READBACK",operationId,documentId:target,
    previousRevision:accepted.previousRevision,revision,appendSha256:digest(input.text)});
}
async function verifyAcceptedSheetAppend(operationId:string,input:SheetsAppendInput,accepted:z.infer<typeof sheetAppendAcceptance>,access:()=>Promise<string>){
  const {fileId:target}=input,{range}=accepted;
  const rectangle=/^('(?:[^']|'')+'|[^'!]+)!([A-Z]{1,3})([1-9][0-9]{0,8})(?::([A-Z]{1,3})([1-9][0-9]{0,8}))?$/.exec(range);
  if(!rectangle)throw new IntegrationReadError("INVALID_RESPONSE");
  const [,sheet,startColumn,startRow,endColumn=startColumn,endRow=startRow]=rectangle;
  const sheetTitle=sheet!.startsWith("'")?sheet!.slice(1,-1).replace(/''/g,"'"):sheet!;
  const columnIndex=(value:string)=>[...value].reduce((index,letter)=>index*26+letter.charCodeAt(0)-64,0)-1;
  const left=columnIndex(startColumn!),top=Number(startRow)-1;
  const height=input.values.length,width=input.values[0]!.length;
  if(columnIndex(endColumn!)-left+1!==width||Number(endRow)-top!==height)
    throw new IntegrationReadError("INVALID_RESPONSE");
  const literal=z.union([
    z.object({stringValue:z.string()}).strict().transform(value=>value.stringValue),
    z.object({numberValue:z.number()}).strict().transform(value=>value.numberValue),
    z.object({boolValue:z.boolean()}).strict().transform(value=>value.boolValue),
    z.object({}).strict().transform(()=>""),
  ]);
  const gridResponse=z.object({spreadsheetId:id,sheets:z.array(z.object({properties:z.object({title:z.string()}),
    data:z.array(z.object({startRow:z.number().int().nonnegative().default(0),startColumn:z.number().int().nonnegative().default(0),
      rowData:z.array(z.object({values:z.array(z.object({userEnteredValue:literal.optional()})).max(width).optional()})).max(height).optional()})).length(1)})).length(1)});
  const readToken=z.string().min(1).max(8192).parse(await access());
  const readback=gridResponse.parse(checked(await requestJson(buildUrl(sheets,"v4/spreadsheets/"+target,{
    ranges:range,fields:"spreadsheetId,sheets(properties(title),data(startRow,startColumn,rowData(values(userEnteredValue))))"
  }),{method:"GET",headers:{authorization:"Bearer "+readToken,accept:"application/json"}})));
  const actual=readback.sheets[0]!,grid=actual.data[0]!;
  if(readback.spreadsheetId!==target||actual.properties.title!==sheetTitle||grid.startRow!==top||grid.startColumn!==left||
    input.values.some((row,i)=>row.some((expected,j)=>(grid.rowData?.[i]?.values?.[j]?.userEnteredValue??"")!==expected)))
    throw new IntegrationReadError("INVALID_RESPONSE");
  return receipt(target,range,{kind:"SHEETS_EXACT_RAW_READBACK",operationId,spreadsheetId:target,range,valuesSha256:digest(JSON.stringify(input.values))});
}

/** Exact provider recovery only for operations with a durable acceptance marker. */
export async function reconcileAcceptedWorkspaceWrite(pool:AuthPool,scope:WriteScope,operationId:string,raw:unknown,
  access:()=>Promise<string>,env:Record<string,string|undefined>){
  if(!z.string().uuid().safeParse(operationId).success)throw new IntegrationReadError("DENIED");
  const input=workspaceWriteInput.parse(raw);
  if(!missionWriteEnabled(input,env))throw new IntegrationReadError("DENIED");
  const payloadHash=fingerprint(input),{readBound,currentStatus}=boundWrite(pool,scope,operationId,payloadHash);
  const record=await readBound();
  if((record.status!=="PENDING"&&record.status!=="UNCERTAIN")||!record.response_ref)return currentStatus();
  const marker:unknown=JSON.parse(record.response_ref);
  let result:WriteReceipt,kind:string;
  if(input.action==="docs.appendText"){
    const accepted=docsAppendAcceptance.safeParse(marker);if(!accepted.success)return currentStatus();
    result=await verifyAcceptedDocsAppend(operationId,input,accepted.data,access);kind="DOCS_EXACT_APPEND_READBACK";
  }else if(input.action==="sheets.appendRows"){
    const accepted=sheetAppendAcceptance.safeParse(marker);if(!accepted.success)return currentStatus();
    result=await verifyAcceptedSheetAppend(operationId,input,accepted.data,access);kind="SHEETS_EXACT_RAW_READBACK";
  }else if(input.action==="github.createIssue"){
    const accepted=githubIssueAcceptance.safeParse(marker);if(!accepted.success)return currentStatus();
    const data=await readAcceptedGitHubIssue(input.repo,input.issue,accepted.data.identity,env);
    result={state:"CONFIRMED",fileId:String(data.number),providerRef:input.repo.toLowerCase()+"#"+data.number,responseHash:data.responseHash};
    kind="GITHUB_EXACT_ISSUE_READBACK";
  }else return currentStatus();
  return await settleReconciledWrite(pool,scope,operationId,payloadHash,result,kind)
    ?{state:"CONFIRMED",receipt:result}:currentStatus();
}

const driveCreateReadbackFields="id,name,mimeType,trashed,ownedByMe,shared,parents,appProperties,sha256Checksum,size";
const driveReceiptFile=z.object({id,name:z.string(),mimeType:z.literal("text/plain"),trashed:z.literal(false),ownedByMe:z.literal(true),shared:z.literal(false),
  parents:z.array(id).length(1),appProperties:z.object({aionOperation:z.string().uuid()}),
  sha256Checksum:z.string().regex(/^[a-f0-9]{64}$/),size:z.string().regex(/^[0-9]{1,16}$/)});
const driveList=z.object({files:z.array(z.object({id})).max(2),nextPageToken:z.string().optional(),incompleteSearch:z.boolean().optional()});

export function verifiedDriveCreateReceipt(raw:unknown,expectedId:string,operationId:string,input:z.infer<typeof driveReconcileInput>):WriteReceipt|null{
  const matched=driveReceiptFile.safeParse(raw);
  if(!matched.success)return null;
  const file=matched.data;
  if(file.id!==expectedId||file.name!==input.name||file.parents[0]!==input.folderId||file.appProperties.aionOperation!==operationId||
    file.sha256Checksum!==digest(input.text)||file.size!==String(Buffer.byteLength(input.text,"utf8")))return null;
  return receipt(file.id,file.id,{fileId:file.id,operationId,parent:file.parents[0],sha256:file.sha256Checksum,size:file.size});
}


/** Shared reconciliation plumbing for the workspace writes. A reconcile is
 * bound to the exact stored operation (payload hash) and to a live session
 * of the owner; settling re-checks both inside the UPDATE, so a revoked
 * session or a changed payload can never clear an uncertain effect. */
function boundWrite(pool:AuthPool,scope:WriteScope,operationId:string,payloadHash:string){
  const readBound=async()=>{
    const {rows:[row]}=await pool.query<{status:string;payload_hash:string;response_ref:string|null}>(`SELECT w.status,w.payload_hash,w.response_ref
    FROM api_idempotency w JOIN users u ON u.id=w.user_id AND u.status='ACTIVE'
    JOIN sessions s ON s.user_id=w.user_id AND s.id=$4 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    WHERE w.user_id=$1 AND w.route_key=$2 AND w.request_id=$3`,[scope.userId,route,operationId,scope.sessionId]);
    if(!row||row.payload_hash!==payloadHash)throw new IntegrationReadError("DENIED");
    return row;
  };
  const currentStatus=async()=>{
    const row=await readBound();
    return {state:row.status,receipt:row.status==="CONFIRMED"&&row.response_ref?JSON.parse(row.response_ref) as WriteReceipt:null};
  };
  return {readBound,currentStatus};
}

async function settleReconciledWrite(pool:AuthPool,scope:WriteScope,operationId:string,payloadHash:string,found:WriteReceipt,kind:string){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[changed]}=await db.query(`UPDATE api_idempotency w SET status='CONFIRMED',response_ref=$5
      WHERE w.user_id=$1 AND w.route_key=$2 AND w.request_id=$3 AND w.payload_hash=$4 AND w.status IN ('UNCERTAIN','PENDING')
        AND EXISTS(SELECT 1 FROM users u JOIN sessions s ON u.id=s.user_id AND s.id=$6 AND s.revoked_at IS NULL
          AND s.expires_at>clock_timestamp() WHERE u.id=w.user_id AND u.status='ACTIVE')
      RETURNING request_id`,[scope.userId,route,operationId,payloadHash,JSON.stringify(found),scope.sessionId]);
    if(changed)await db.query(`INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,'SYSTEM','WORKSPACE_WRITE_RECONCILED','INTEGRATION',$2,$3::jsonb,clock_timestamp())`,
      [scope.userId,operationId,JSON.stringify({fileId:found.fileId,kind,responseHash:found.responseHash})]);
    await db.query("COMMIT");
    return !!changed;
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}finally{db.release();}
}

/** Read-only provider reconciliation for an explicitly selected prior create.
 * Missing/ambiguous evidence cannot clear uncertainty or permit a retry. */
export async function reconcileDriveCreate(pool:AuthPool,scope:WriteScope,operationId:string,raw:unknown,access:()=>Promise<string>){
  if(!z.string().uuid().safeParse(operationId).success)throw new IntegrationReadError("DENIED");
  const input=driveReconcileInput.parse(raw),payloadHash=fingerprint(input);
  const {readBound,currentStatus}=boundWrite(pool,scope,operationId,payloadHash);
  const record=await readBound();
  if(record.status!=="UNCERTAIN"&&record.status!=="PENDING")return currentStatus();
  const token=z.string().min(1).max(8192).parse(await access());
  const headers={authorization:"Bearer "+token,accept:"application/json"};
  const list=driveList.parse(checked(await requestJson(buildUrl(drive,"drive/v3/files",{
    q:"'"+input.folderId+"' in parents and trashed = false and appProperties has { key='aionOperation' and value='"+operationId+"' }",
    spaces:"drive",corpora:"user",fields:"nextPageToken,incompleteSearch,files(id)",pageSize:"2"
  }),{method:"GET",headers})));
  if(list.incompleteSearch!==false||list.nextPageToken||list.files.length!==1)return currentStatus();
  const fileId=list.files[0]!.id;
  const file=checked(await requestJson(buildUrl(drive,"drive/v3/files/"+fileId,{
    fields:driveCreateReadbackFields
  }),{method:"GET",headers}));
  const found=verifiedDriveCreateReceipt(file,fileId,operationId,input);
  if(!found)return currentStatus();
  return await settleReconciledWrite(pool,scope,operationId,payloadHash,found,"DRIVE_SHA256_READBACK")
    ?{state:"CONFIRMED",receipt:found}:currentStatus();
}

/** Calendar IDs allow lowercase base32hex characters. An operation UUID
 * encoded as hex stays in that alphabet and is stable across recovery. */
function calendarOperationEventId(operationId:string){
  return "aion"+z.string().uuid().parse(operationId).replace(/-/g,"").toLowerCase();
}
function boundCalendarCreateRequest(operationId:string,input:z.infer<typeof calendarReconcileInput>){
  const request=buildCreateEventRequest(input.event);
  return {...request,body:{...(request.body as Record<string,unknown>),id:calendarOperationEventId(operationId),
    extendedProperties:{private:{aionPayload:fingerprint(input)}}}};
}
const calendarBinding=z.object({description:z.string().optional(),
  extendedProperties:z.object({private:z.object({aionPayload:z.string()})})}).passthrough();
async function readBoundCalendarEvent(operationId:string,input:z.infer<typeof calendarReconcileInput>,access:()=>Promise<string>){
  const eventId=calendarOperationEventId(operationId);
  const transport=makeGoogleReadTransport("calendar",access);
  const raw=checked(await transport.request({service:"calendar",method:"GET",path:"calendar/v3/calendars/primary/events/"+eventId}));
  const binding=calendarBinding.safeParse(raw);
  if(!binding.success||binding.data.extendedProperties.private.aionPayload!==fingerprint(input)||
    (binding.data.description??"")!==(input.event.description??""))return null;
  const event=projectCalendarEvent(raw);
  if(event.id!==eventId||!event.organizerSelf||event.status!=="confirmed"||event.allDay||
    event.summary!==input.event.summary||event.start!==input.event.start||event.end!==input.event.end||event.attendeeCount!==0)return null;
  return receipt(eventId,"primary:"+eventId,{eventId,operationId,kind:"CALENDAR_EXACT_READBACK",payloadHash:fingerprint(input)});
}
export async function reconcileBoundCalendarCreate(pool:AuthPool,scope:WriteScope,operationId:string,raw:unknown,access:()=>Promise<string>){
  calendarOperationEventId(operationId);
  const input=calendarReconcileInput.parse(raw),payloadHash=fingerprint(input);
  const {readBound,currentStatus}=boundWrite(pool,scope,operationId,payloadHash);
  const record=await readBound();
  if(record.status!=="UNCERTAIN"&&record.status!=="PENDING")return currentStatus();
  const found=await readBoundCalendarEvent(operationId,input,access);
  if(!found)return currentStatus();
  return await settleReconciledWrite(pool,scope,operationId,payloadHash,found,"CALENDAR_EXACT_READBACK")
    ?{state:"CONFIRMED",receipt:found}:currentStatus();
}

/** Historical candidate matcher; do not use this for live mission settlement.
 * Calendar create read-back: the create path itself only confirms an event
 * whose status/summary/start/end match the request exactly, so the same
 * triple is the reconciliation standard. Anything but exactly one matching
 * live event in the exact window leaves the effect UNCERTAIN. */
export function verifiedCalendarCreateReceipt(events:readonly CalendarEventSummary[],operationId:string,input:z.infer<typeof calendarReconcileInput>):WriteReceipt|null{
  const matches=events.filter(e=>e.status!=="cancelled"&&e.organizerSelf&&
    e.summary===input.event.summary&&e.start===input.event.start&&e.end===input.event.end);
  if(matches.length!==1)return null;
  const event=matches[0]!;
  return receipt(event.id,"primary:"+event.id,{fileId:event.id,operationId,kind:"CALENDAR_READBACK",
    summary:event.summary,start:event.start,end:event.end});
}

export async function reconcileCalendarCreate(pool:AuthPool,scope:WriteScope,operationId:string,raw:unknown,access:()=>Promise<string>){
  if(!z.string().uuid().safeParse(operationId).success)throw new IntegrationReadError("DENIED");
  const input=calendarReconcileInput.parse(raw),payloadHash=fingerprint(input);
  const {readBound,currentStatus}=boundWrite(pool,scope,operationId,payloadHash);
  const record=await readBound();
  if(record.status!=="UNCERTAIN"&&record.status!=="PENDING")return currentStatus();
  const transport=makeGoogleReadTransport("calendar",access);
  const list=await listCalendarEvents(transport,{timeMin:input.event.start,timeMax:input.event.end,maxResults:250});
  // A further page could hide a second match: uniqueness would be unproven.
  if(list.nextPageToken)return currentStatus();
  const found=verifiedCalendarCreateReceipt(list.events,operationId,input);
  if(!found)return currentStatus();
  return await settleReconciledWrite(pool,scope,operationId,payloadHash,found,"CALENDAR_READBACK")
    ?{state:"CONFIRMED",receipt:found}:currentStatus();
}

const gmailSentMessage=z.object({id,threadId:id,labelIds:z.array(z.string()).max(64).optional(),
  payload:z.object({headers:z.array(z.object({name:z.string(),value:z.string()}).passthrough()).max(200).optional()}).passthrough().optional()}).passthrough();
// This verifier receives the exact ID returned by the successful send response.
// It reads the sender's Sent copy, not proof of delivery to the recipient.
const gmailAcceptedProof=z.object({kind:z.literal("GMAIL_ACCEPTED_ID_V1"),messageId:id,threadId:id}).strict();
export async function reconcileBoundGmailSend(pool:AuthPool,scope:WriteScope,operationId:string,raw:unknown,access:()=>Promise<string>){
  if(!z.string().uuid().safeParse(operationId).success)throw new IntegrationReadError("DENIED");
  const input=gmailReconcileInput.parse(raw),payloadHash=fingerprint(input);
  const {readBound,currentStatus}=boundWrite(pool,scope,operationId,payloadHash);
  const record=await readBound();
  if((record.status!=="PENDING"&&record.status!=="UNCERTAIN")||!record.response_ref)return currentStatus();
  const accepted=gmailAcceptedProof.safeParse(JSON.parse(record.response_ref));
  if(!accepted.success)return currentStatus();
  const found=await readExactGmailSent(accepted.data.messageId,accepted.data.threadId,input,access);
  if(!found)return currentStatus();
  return await settleReconciledWrite(pool,scope,operationId,payloadHash,found,"GMAIL_EXACT_SENT_READBACK")
    ?{state:"CONFIRMED",receipt:found}:currentStatus();
}

const exactGmailSent=z.object({id,threadId:id,labelIds:z.array(z.string()).max(64),
  payload:z.object({mimeType:z.literal("text/plain"),
    headers:z.array(z.object({name:z.string(),value:z.string().max(16384)})).max(200),
    parts:z.array(z.unknown()).max(0).optional(),
    body:z.object({data:z.string().min(1).max(160000).regex(/^[A-Za-z0-9_-]+={0,2}$/),attachmentId:z.never().optional()})})});
async function readExactGmailSent(messageId:string,threadId:string,input:z.infer<typeof gmailReconcileInput>,access:()=>Promise<string>){
  const request=buildGetMessageRequest(id.parse(messageId));
  const transport=makeGoogleReadTransport("gmail",access);
  const raw=checked(await transport.request({...request,query:{format:"full",fields:"id,threadId,labelIds,payload(mimeType,headers,parts(mimeType),body(data,attachmentId))"}}));
  const parsed=exactGmailSent.safeParse(raw);
  if(!parsed.success)return null;
  const message=parsed.data;
  if(message.id!==messageId||message.threadId!==threadId||!message.labelIds.includes("SENT"))return null;
  const headers=new Map<string,string>();
  for(const h of message.payload.headers){
    const name=h.name.toLowerCase();
    if(!["to","cc","bcc","subject"].includes(name))continue;
    if(headers.has(name))return null;
    headers.set(name,h.value);
  }
  if(headers.has("bcc"))return null;
  const addressKey=(value:string)=>{
    const trimmed=value.trim(),at=trimmed.lastIndexOf("@");
    return trimmed.slice(0,at+1)+trimmed.slice(at+1).toLowerCase();
  };
  const key=(values:string[])=>JSON.stringify(values.map(addressKey).sort());
  const split=(name:string)=>headers.has(name)?headers.get(name)!.split(","):[];
  const approved=input.message;
  if(key(split("to"))!==key(Array.isArray(approved.to)?approved.to:[approved.to])||
    key(split("cc"))!==key(approved.cc??[])||
    (headers.get("subject")!==approved.subject&&headers.get("subject")!==encodeSubject(approved.subject)))return null;
  const normalize=(value:string)=>value.replace(/\r\n|\r|\n/g,"\r\n");
  let body:string;
  try{body=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(Buffer.from(message.payload.body.data,"base64url"));}
  catch{return null;}
  if(normalize(body)!==normalize(approved.text))return null;
  // Store a bounded receipt only; never copy mail headers/body into durable output.
  return receipt(messageId,threadId,{messageId,threadId,kind:"GMAIL_EXACT_SENT_READBACK",payloadHash:fingerprint(input)});
}
export type GmailSentCandidate={id:string;threadId:string;labels:string[];to:string[];cc:string[];subject:string|null};
export function projectGmailSentCandidate(raw:unknown):GmailSentCandidate|null{
  const parsed=gmailSentMessage.safeParse(raw);
  if(!parsed.success)return null;
  const headers=new Map((parsed.data.payload?.headers??[]).map(h=>[h.name.toLowerCase(),h.value]));
  const split=(value:string|undefined)=>value?value.split(",").map(s=>s.trim().toLowerCase()).filter(Boolean):[];
  return {id:parsed.data.id,threadId:parsed.data.threadId,labels:parsed.data.labelIds??[],
    to:split(headers.get("to")),cc:split(headers.get("cc")),subject:headers.get("subject")??null};
}

/** Gmail send read-back: a sent message is only attributed to this operation
 * when it is the UNIQUE sent message whose recipient sets and subject match
 * the approved input exactly (the subject as sent, or its deterministic
 * encoded-word form). Duplicates or near-matches stay UNCERTAIN. */
export function verifiedGmailSendReceipt(candidates:readonly GmailSentCandidate[],operationId:string,input:z.infer<typeof gmailReconcileInput>):WriteReceipt|null{
  const to=(Array.isArray(input.message.to)?input.message.to:[input.message.to]).map(s=>s.toLowerCase()).sort();
  const cc=(input.message.cc??[]).map(s=>s.toLowerCase()).sort();
  const sameSet=(a:readonly string[],b:readonly string[])=>a.length===b.length&&a.every((v,i)=>v===b[i]);
  const matches=candidates.filter(c=>c.labels.includes("SENT")&&
    sameSet([...c.to].sort(),to)&&sameSet([...c.cc].sort(),cc)&&
    (c.subject===input.message.subject||c.subject===encodeSubject(input.message.subject)));
  if(matches.length!==1)return null;
  const found=matches[0]!;
  return receipt(found.id,found.threadId,{fileId:found.id,operationId,kind:"GMAIL_READBACK",
    threadId:found.threadId,to,cc,subject:input.message.subject});
}

export async function reconcileGmailSend(pool:AuthPool,scope:WriteScope,operationId:string,raw:unknown,access:()=>Promise<string>){
  if(!z.string().uuid().safeParse(operationId).success)throw new IntegrationReadError("DENIED");
  const input=gmailReconcileInput.parse(raw),payloadHash=fingerprint(input);
  const {readBound,currentStatus}=boundWrite(pool,scope,operationId,payloadHash);
  const record=await readBound();
  if(record.status!=="UNCERTAIN"&&record.status!=="PENDING")return currentStatus();
  const transport=makeGoogleReadTransport("gmail",access);
  const list=await listGmailMessages(transport,{query:"in:sent",maxResults:50});
  // Uniqueness must be provable inside one bounded page of candidates.
  if(list.nextPageToken||list.messages.length>20)return currentStatus();
  const candidates:GmailSentCandidate[]=[];
  for(const message of list.messages){
    const candidate=projectGmailSentCandidate(checked(await transport.request(buildGetMessageRequest(message.id))));
    if(candidate)candidates.push(candidate);
  }
  const found=verifiedGmailSendReceipt(candidates,operationId,input);
  if(!found)return currentStatus();
  return await settleReconciledWrite(pool,scope,operationId,payloadHash,found,"GMAIL_READBACK")
    ?{state:"CONFIRMED",receipt:found}:currentStatus();
}
