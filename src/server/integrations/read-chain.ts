import {z} from "zod";
import type {IntegrationReadInput} from "./hosted-read.js";

export const readFollowUp=z.enum(["docs.get","github.checks"]);
export type ReadFollowUp=z.infer<typeof readFollowUp>;
type NextInput=Extract<IntegrationReadInput,{action:ReadFollowUp}>;

export function chainCredentialScope(input:{action:string;name?:string;repo?:string;page?:number;pageToken?:string},followUp:ReadFollowUp):NextInput|null{
  if(input.action==="drive.list"&&followUp==="docs.get"&&input.name?.trim()&&!input.pageToken)
    return {action:"docs.get",fileId:"pending"};
  if(input.action==="github.commits"&&followUp==="github.checks"&&input.repo&&input.page===1)
    return {action:"github.checks",repo:input.repo,sha:"0".repeat(40)};
  return null;
}

/** The second target is derived solely from the authorized provider response.
 * Never accepts a file ID, repo or SHA chosen by model output. */
export function resolveReadFollowUp(input:IntegrationReadInput,followUp:ReadFollowUp,result:unknown):NextInput|null{
  if(input.action==="drive.list"&&followUp==="docs.get"&&input.name&&!input.pageToken){
    const parsed=z.object({files:z.array(z.object({id:z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),name:z.string(),mimeType:z.string()})).max(100).optional(),nextPageToken:z.string().optional(),incompleteSearch:z.boolean().optional()}).safeParse(result);
    if(!parsed.success||parsed.data.nextPageToken||parsed.data.incompleteSearch)return null;
    const matches=parsed.data.files?.filter(f=>f.name===input.name)??[];
    return matches.length===1&&matches[0]!.mimeType==="application/vnd.google-apps.document"?{action:"docs.get",fileId:matches[0]!.id}:null;
  }
  if(input.action==="github.commits"&&followUp==="github.checks"&&input.page===1){
    const parsed=z.array(z.object({sha:z.string().regex(/^[0-9a-f]{40}$/i)})).min(1).max(50).safeParse(result);
    return parsed.success?{action:"github.checks",repo:input.repo,sha:parsed.data[0]!.sha.toLowerCase()}:null;
  }
  return null;
}
export function boundedChainResult(input:NextInput,raw:unknown){
  if(input.action==="docs.get"){
    const doc=z.object({id:z.literal(input.fileId),title:z.string(),text:z.string(),truncated:z.boolean()}).parse(raw);
    // Keep a bounded, explicitly partial excerpt in the existing chat receipt.
    let text=doc.text.slice(0,3500);
    while(Buffer.byteLength(text,"utf8")>3500)text=text.slice(0,Math.floor(text.length*0.75));
    return {...doc,text,truncated:doc.truncated||text.length<doc.text.length};
  }
  const checks=z.object({total_count:z.number().int().nonnegative(),check_runs:z.array(z.object({id:z.number().int(),name:z.string(),status:z.string(),conclusion:z.string().nullable()}))}).parse(raw);
  const check_runs=checks.check_runs.slice(0,8).map(v=>({...v,name:v.name.slice(0,100)}));
  return {total_count:checks.total_count,check_runs,truncated:check_runs.length<checks.total_count};
}
