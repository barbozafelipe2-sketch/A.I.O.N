import {z} from "zod";
import {boundedGeminiGenerateContentUsage} from "./gemini-generate-content-usage.js";

const part=z.object({text:z.string().optional(),thought:z.boolean().optional(),
  functionCall:z.object({name:z.string(),args:z.record(z.string(),z.unknown())}).optional()}).passthrough();
const envelope=z.object({
  responseId:z.string().min(1).max(160).optional(),
  promptFeedback:z.object({blockReason:z.string().optional()}).optional(),
  candidates:z.array(z.object({finishReason:z.string().optional(),content:z.object({parts:z.array(part).max(128)}).optional()})).max(1).optional(),
  usageMetadata:z.unknown(),
}).passthrough();
const filtered=new Set(["SAFETY","RECITATION","BLOCKLIST","PROHIBITED_CONTENT","SPII","MODEL_ARMOR","IMAGE_SAFETY"]);

export function projectGeminiGenerateContent(raw:unknown,maxInput:number,maxOutput:number){
  const parsed=envelope.safeParse(raw);
  if(!parsed.success)return null;
  const data=parsed.data,candidate=data.candidates?.[0],finish=candidate?.finishReason;
  const usage=boundedGeminiGenerateContentUsage(data.usageMetadata,maxInput,maxOutput);
  if(!usage)return null;
  const result={id:data.responseId,usage:{prompt_tokens:usage.input,completion_tokens:usage.output,
    prompt_tokens_details:{cached_tokens:usage.cachedInput},completion_tokens_details:{reasoning_tokens:usage.reasoning}}};
  if((data.promptFeedback?.blockReason&&data.promptFeedback.blockReason!=="BLOCK_REASON_UNSPECIFIED")||(finish&&filtered.has(finish)))
    return {...result,choices:[{message:{content:null},finish_reason:"content_filter"}]};
  if(!candidate)return null;
  const parts=candidate.content?.parts??[];
  // Thought parts/signatures stay out of regular messages and user-facing output.
  const visible=parts.filter(p=>p.thought!==true);
  if(visible.some(p=>(p.text!==undefined)===(p.functionCall!==undefined)))return null;
  const content=visible.map(p=>p.text??"").join("");
  const toolCalls=visible.flatMap(p=>p.functionCall?[{type:"function",function:{name:p.functionCall.name,arguments:JSON.stringify(p.functionCall.args)}}]:[]);
  if(toolCalls.length&&finish!=="STOP")return null;
  return {...result,choices:[{message:{content,...(toolCalls.length?{tool_calls:toolCalls}:{})},
    finish_reason:toolCalls.length?"tool_calls":finish==="STOP"?"stop":finish==="MAX_TOKENS"?"length":finish??null}]};
}
