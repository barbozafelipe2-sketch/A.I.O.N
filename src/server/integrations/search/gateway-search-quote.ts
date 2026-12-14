// Phase 5A, planning only. This is not a dispatch permit, a tariff catalog or
// a settled receipt. Keep transport disabled until every limit is confirmed
// for the exact model, deployment and Gateway Responses tool configuration.
export type GatewaySearchTariff = Readonly<{
  modelId:string;
  slotVersion:string;
  pricingVersion:string;
  maxInitialInputTokens:number;
  maxInputTokensPerToolCall:number;
  maxOutputTokens:number;
  maxToolCalls:number;
  inputMicrousdPerMillion:number;
  outputMicrousdPerMillion:number;
  toolFeeMicrousdPerCall:number;
}>;

function positive(value:number):boolean{
  return Number.isSafeInteger(value)&&value>0;
}

export function quoteGatewaySearch(
  tariff:GatewaySearchTariff|null,
  plan:Readonly<{modelId:string;slotVersion:string;maxOutputTokens:number;maxToolCalls:number}>,
):{currency:"USD";maxCostMicrousd:number;pricingVersion:string}|null{
  if(!tariff||!tariff.modelId||!tariff.slotVersion||!tariff.pricingVersion||
    tariff.modelId!==plan.modelId||tariff.slotVersion!==plan.slotVersion)return null;
  // Missing/synthetic zero rates must not imply that external work is free.
  if(![tariff.maxInitialInputTokens,tariff.maxInputTokensPerToolCall,
    tariff.maxOutputTokens,tariff.maxToolCalls,tariff.inputMicrousdPerMillion,
    tariff.outputMicrousdPerMillion,tariff.toolFeeMicrousdPerCall,
    plan.maxOutputTokens,plan.maxToolCalls].every(positive))return null;
  if(plan.maxOutputTokens>tariff.maxOutputTokens||plan.maxToolCalls>tariff.maxToolCalls)return null;

  // Reserve maximum search context, tool fees and model usage. Do not assume
  // cached-input discounts or that the model will use fewer than its limits.
  const calls=BigInt(plan.maxToolCalls);
  const input=BigInt(tariff.maxInitialInputTokens)+calls*BigInt(tariff.maxInputTokensPerToolCall);
  const inputSubtotal=input*BigInt(tariff.inputMicrousdPerMillion);
  const outputSubtotal=BigInt(plan.maxOutputTokens)*BigInt(tariff.outputMicrousdPerMillion);
  const ceilTokenFee=(subtotal:bigint)=>(subtotal+999999n)/1000000n;
  const cost=ceilTokenFee(inputSubtotal)+ceilTokenFee(outputSubtotal)+calls*BigInt(tariff.toolFeeMicrousdPerCall);
  if(cost<1n||cost>BigInt(Number.MAX_SAFE_INTEGER))return null;
  return {currency:"USD",maxCostMicrousd:Number(cost),pricingVersion:tariff.pricingVersion};
}
