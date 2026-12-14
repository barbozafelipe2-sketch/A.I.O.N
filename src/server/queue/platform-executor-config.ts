/** Keep deployment pins when present. Without one, bind the OpenAI URL to
 * the origin independently injected by Netlify; never attach the key to
 * an unrelated OPENAI_BASE_URL from team or project settings. */
export function platformOpenAiGatewayUrl(env:Record<string,string|undefined>){
  const candidate=env.OPENAI_BASE_URL;
  const trusted=env.AION_HOMOLOGATED_GATEWAY_URL??env.NETLIFY_AI_GATEWAY_URL;
  if(!candidate||!trusted)return null;
  try{
    const url=new URL(candidate), authority=new URL(trusted);
    if([url,authority].some(value=>value.protocol!=="https:"||value.username||value.password||value.search||value.hash))return null;
    if(env.AION_HOMOLOGATED_GATEWAY_URL ? candidate!==trusted : url.origin!==authority.origin)return null;
    return candidate;
  }catch{return null;}
}

/** The chat entrypoint and worker share one configuration check. It performs
 * no network call and is not proof that a provider has accepted a request. */
function inspectPlatformExecutorConfig(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  const key=env.NETLIFY_AI_GATEWAY_KEY,baseUrl=platformOpenAiGatewayUrl(env),apiKey=env.AWL_API_KEY;
  if(!key)return {issue:"GATEWAY_CREDENTIAL" as const};
  if(!baseUrl)return {issue:"GATEWAY_ROUTE" as const};
  if(!apiKey)return {issue:"ASYNC_QUEUE" as const};
  if(modelId!=="gpt-6.1-terra")return {issue:"MODEL_SELECTION" as const};
  if(!env.AION_PRICE_VERSION)return {issue:"PRICE_CONFIGURATION" as const};
  const parse=(name:string)=>{
    const raw=env[name];
    return raw&&/^\d+$/.test(raw)&&Number.isSafeInteger(Number(raw))&&Number(raw)>0?Number(raw):0;
  };
  const price={version:env.AION_PRICE_VERSION,inputPerMillionMicros:parse("AION_INPUT_PRICE_MICROS"),outputPerMillionMicros:parse("AION_OUTPUT_PRICE_MICROS"),
    maxInputTokens:parse("AION_MAX_INPUT_TOKENS"),maxOutputTokens:parse("AION_MAX_OUTPUT_TOKENS")};
  const outputBudget=parse("AION_OUTPUT_BUDGET"),slotVersion="terra:"+price.version;
  if(!price.inputPerMillionMicros||!price.outputPerMillionMicros||price.maxInputTokens<8192||!outputBudget||outputBudget>price.maxOutputTokens)return {issue:"PRICE_CONFIGURATION" as const};
  return {settings:{key,baseUrl,apiKey,price,outputBudget,slotVersion}};
}


/** Authenticated chat diagnostics expose only these fixed labels, not configuration values. */
export function platformExecutorConfigIssue(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  return inspectPlatformExecutorConfig(modelId,env).issue??null;
}
export function readPlatformExecutorConfig(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  return inspectPlatformExecutorConfig(modelId,env).settings??null;
}

