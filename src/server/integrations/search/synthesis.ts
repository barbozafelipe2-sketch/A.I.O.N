import {z} from "zod";
import type {PublicSearchEvidence} from "./public-evidence.js";
import {claimReviews,cleanClaimReviews,type ClaimReview} from "./claim-evidence.js";

// Search synthesis (Fase 05): turn a model answer into a cited synthesis
// whose every source is verified against the projected public evidence.
// A citation that is not in the evidence allowlist rejects the whole
// synthesis (UNCITED) — a plausible URL is never promoted to a source.

const MAX_TEXT=16384;
const answerSchema=z.object({
  text:z.string().min(1).max(MAX_TEXT),
  citations:z.array(z.object({url:z.string().url().max(2048),title:z.string().max(512).optional()}).strict()).max(64),
  claims:claimReviews.optional(),
}).strict();

export type CitedSynthesis=
  |{status:"CITED";text:string;sources:{title:string;url:string;publishedAt:string|null}[];claims?:ClaimReview[]}
  |{status:"NO_SOURCES"}
  |{status:"UNCITED";unknownUrls:string[]};

const clean=(value:string)=>value.replace(/[\u0000-\u001f\u007f]/g," ").trim();

export function buildCitedSynthesis(evidence:PublicSearchEvidence,raw:unknown):CitedSynthesis{
  const answer=answerSchema.parse(raw);
  if(!evidence.sources.length)return {status:"NO_SOURCES"};
  const allowed=new Map(evidence.sources.map(s=>[s.url,s]));
  const unknown=[...new Set(answer.citations.map(c=>c.url).filter(url=>!allowed.has(url)))];
  if(unknown.length)return {status:"UNCITED",unknownUrls:unknown.slice(0,16)};
  const seen=new Set<string>();
  const sources=answer.citations.flatMap(c=>{
    if(seen.has(c.url))return [];
    seen.add(c.url);
    const source=allowed.get(c.url)!;
    return [{title:source.title,url:source.url,publishedAt:source.publishedAt}];
  });
  if(!sources.length)return {status:"UNCITED",unknownUrls:[]};
  const text=clean(answer.text);
  const claims=cleanClaimReviews(text,new Set(sources.map(x=>x.url)),answer.claims);
  return {status:"CITED",text,sources,...(claims?.length?{claims}:{})};
}
