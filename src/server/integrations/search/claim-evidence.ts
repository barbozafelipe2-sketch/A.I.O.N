import { createHash } from "node:crypto";
import { z } from "zod";

const publicUrl=z.string().url().max(2048);
const proof=z.object({kind:z.literal("EXACT_PROVIDER_EXCERPT_MATCH"),url:publicUrl,excerptHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const claim=z.object({text:z.string().min(1).max(600),urls:z.array(publicUrl).max(4),proof:proof.optional()}).strict();
export const claimReviews=z.array(claim).max(24);
export type ClaimReview=z.infer<typeof claim>;

const normalized=(s:string)=>s.normalize("NFC").replace(/\s+/gu," ").trim();
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
function ranges(text:string){
  const spans:{segment:string;start:number;end:number}[]=[];
  const boundaries=/[.!?](?=\s|$)|\n+/gu;
  let start=0;
  for(const p of text.matchAll(boundaries)){
    const end=(p.index??start)+p[0].length;
    const segment=text.slice(start,end);
    if(segment.trim())spans.push({segment,start,end});
    start=end;
    if(spans.length>=64)return spans;
  }
  if(text.slice(start).trim())spans.push({segment:text.slice(start),start,end:text.length});
  return spans;
}
export function compareClaimExcerpts(
  text:string,
  positions:readonly {url:string;start:number;end:number}[],
  sources:ReadonlyMap<string,readonly string[]>,
):ClaimReview[]{
  return ranges(text).slice(0,24).flatMap(({segment,start,end})=>{
    const statement=normalized(segment);
    if(statement.length<12||statement.length>600)return [];
    const urls=[...new Set(positions.filter(p=>p.start<end&&p.end>start).map(p=>p.url))].slice(0,4);
    let matched:ClaimReview["proof"];
    for(const url of urls){
      const excerpt=sources.get(url)?.find(s=>ranges(s).some(piece=>normalized(piece.segment)===statement));
      if(excerpt){matched={kind:"EXACT_PROVIDER_EXCERPT_MATCH",url,excerptHash:digest(excerpt)};break;}
    }
    return [{text:statement,urls,...(matched?{proof:matched}:{})}];
  });
}
/** Revalidate persisted projection against the actual rendered text and refs.
 * This never implies that a literal matching sentence is a true fact. */
export function cleanClaimReviews(text:string,allowed:ReadonlySet<string>,raw:unknown){
  const parsed=claimReviews.safeParse(raw);
  if(!parsed.success)return undefined;
  const normalizedText=normalized(text);
  const rows=parsed.data.filter(c=>normalizedText.includes(c.text)&&c.urls.every(x=>allowed.has(x))&&(!c.proof||c.urls.includes(c.proof.url)));
  return rows.length===parsed.data.length?rows:undefined;
}
