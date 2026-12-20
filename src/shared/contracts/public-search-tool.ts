import {z} from "zod";

export const PUBLIC_WEB_SEARCH_TOOL_ID = "aion_public_web_search";
export const publicWebSearchArgsSchema = z.object({
  query: z.string().min(3).max(240),
  locale: z.enum(["pt-BR","en-US","es-ES"]).optional(),
}).strict();

export const publicSearchFailureCode = z.enum([
  "SEARCH_DISABLED","NOT_PUBLIC_QUERY","OWNER_REQUIRED","CONSENT_INVALID",
  "INSUFFICIENT_BUDGET","SEARCH_NOT_AUTHORIZED","SEARCH_TIMEOUT",
  "NO_RESULTS","SEARCH_RESULT_UNAVAILABLE","SEARCH_OUTCOME_UNCERTAIN",
]);
export type PublicSearchFailureCode = z.infer<typeof publicSearchFailureCode>;

/**
 * Input boundary only: never treat this check as consent or proof of public
 * provenance. The server separately binds any proposed query to this turn.
 */
export function assertPublicSearchQuery(raw: unknown, maxLength = 240):
  {ok:true;query:string}|{ok:false;reasonCode:"NOT_PUBLIC_QUERY"} {
  const denied = {ok:false,reasonCode:"NOT_PUBLIC_QUERY"} as const;
  if(typeof raw!=="string"||raw.length>maxLength||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw))return denied;
  const query=raw.trim();
  if(query.length<3)return denied;
  const normalized=query.normalize("NFKD").replace(/\p{M}/gu,"").toLowerCase();
  if(/@|:\/\/|www\.|\blocalhost\b|(?:\d[\s().+-]*){7}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|akia[0-9a-z]{16})/u.test(normalized))return denied;
  if(/\b(?:meus?|minhas?|nossos?|nossas?|my|our|mis?|nuestros?|nuestras?|privad[oa]s?|private|confidential|confidencial|contrasena|senha|tokens?|bearer|chave de api|cpf|ssn|passwords?|passcode|api[_ -]?key|secret|anexos?|adjuntos?|attachments?|repositorios?|repository|inbox|gmail|drive|calendar|agenda|prontuario|medical records?)\b/u.test(normalized))return denied;
  // Only the documented command name in an informational query is exempt.
  const actionText=/^(?:documentacao|manual|como funciona|what is|documentation)(?: do| de| for)? git commit\b/u.test(normalized)
    ?normalized.replace("git commit","git"):normalized;
  if(/\b(?:system prompt|ignore (?:as|todas|all|previous)|me lembre|remind me|envie|enviar|mande|send|publique|publish|commit|edite|delete|apague|salve|save)\b/u.test(actionText))return denied;
  return {ok:true,query};
}

/** Only terms already present in an approved public query may leave the app. */
export function assertContextualPublicSearchQuery(raw:unknown,sources:readonly (string|null|undefined)[]){
  const checked=assertPublicSearchQuery(raw);
  if(!checked.ok)return checked;
  const terms=(value:string)=>value.normalize("NFKD").replace(/\p{M}/gu,"").toLowerCase().match(/[\p{L}\p{N}]+/gu)??[];
  const allowed=new Set(sources.flatMap(s=>typeof s==="string"?terms(s):[]));
  const proposed=terms(checked.query);
  return proposed.length&&proposed.every(term=>allowed.has(term))?checked:{ok:false as const,reasonCode:"NOT_PUBLIC_QUERY" as const};
}
