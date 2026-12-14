// Phase 04 T11: pure policy. Callers must obtain a permitted local snapshot
// and commit the returned state and any occurrence in the same transaction.
type Scalar=boolean|number|string;
type Kind="boolean"|"number"|"string";
type Operator="EQ"|"NE"|"GT"|"GTE"|"LT"|"LTE"|"CHANGED";
export type ConditionPolicy=Readonly<{
  operator:Operator; valueKind:Kind; value?:Scalar;
  baseline?:"ESTABLISH"|"FIRE_IF_TRUE";
  changePolicy?:"VALUE"|"VALUE_OR_VERSION";
}>;
export type ConditionState=Readonly<{
  value:Scalar; sourceVersion:number; matched:boolean; transitionSeq:number;
}>;
export type LocalObservation=Readonly<{kind:"UNKNOWN"}|
  {kind:"VERIFIED";value:Scalar;sourceVersion:number}>;
export type ConditionResult=Readonly<{
  status:"BASELINE"|"OBSERVED"|"TRANSITION"|"DUPLICATE"|"STALE"|"UNKNOWN";
  state:ConditionState|null; emission:number|null;
}>;
const operations=new Set(["EQ","NE","GT","GTE","LT","LTE","CHANGED"]);
const kinds=new Set(["number","string","boolean"]);
const ordered=new Set(["GT","GTE","LT","LTE"]);
const index=(n:number)=>Number.isSafeInteger(n)&&n>=0;
function validValue(kind:Kind,value:unknown):value is Scalar{
  if(kind==="number")return typeof value==="number"&&Number.isFinite(value);
  if(kind==="boolean")return typeof value==="boolean";
  return typeof value==="string"&&value.length<=1024;
}
export function evaluateLocalCondition(policy:ConditionPolicy,previous:ConditionState|null,
  observation:LocalObservation):ConditionResult{
  if(!operations.has(policy.operator)||!kinds.has(policy.valueKind)||
    (ordered.has(policy.operator)&&policy.valueKind!=="number")||
    (policy.baseline!==undefined&&policy.baseline!=="ESTABLISH"&&policy.baseline!=="FIRE_IF_TRUE")||
    (policy.changePolicy!==undefined&&
      (policy.operator!=="CHANGED"||!["VALUE","VALUE_OR_VERSION"].includes(policy.changePolicy)))||
    (policy.operator==="CHANGED"?(policy.value!==undefined||policy.baseline==="FIRE_IF_TRUE"):
      !validValue(policy.valueKind,policy.value)))throw Error("INVALID_LOCAL_CONDITION_POLICY");
  if(previous&&(!validValue(policy.valueKind,previous.value)||!index(previous.sourceVersion)||
      !index(previous.transitionSeq)||typeof previous.matched!=="boolean"))throw Error("INVALID_LOCAL_CONDITION_STATE");

  const no=(status:ConditionResult["status"]):ConditionResult=>({status,state:previous,emission:null});
  if(observation.kind!=="VERIFIED"||!index(observation.sourceVersion)||
    !validValue(policy.valueKind,observation.value))return no("UNKNOWN");
  const {value,sourceVersion}=observation;
  if(previous&&sourceVersion<previous.sourceVersion)return no("STALE");
  if(previous&&sourceVersion===previous.sourceVersion)
    return no(value===previous.value?"DUPLICATE":"UNKNOWN");

  let matched=false;
  switch(policy.operator){
    case "EQ":matched=value===policy.value;break;
    case "NE":matched=value!==policy.value;break;
    case "GT":matched=(value as number)>(policy.value as number);break;
    case "GTE":matched=(value as number)>=(policy.value as number);break;
    case "LT":matched=(value as number)<(policy.value as number);break;
    case "LTE":matched=(value as number)<=(policy.value as number);break;
    case "CHANGED":matched=previous!==null&&(value!==previous.value||policy.changePolicy==="VALUE_OR_VERSION");break;
  }
  const emit=policy.operator==="CHANGED"?matched:
    matched&&(previous?!previous.matched:policy.baseline==="FIRE_IF_TRUE");
  const transitionSeq=(previous?.transitionSeq??0)+(emit?1:0);
  if(!index(transitionSeq))throw Error("LOCAL_CONDITION_SEQUENCE_EXHAUSTED");
  const state={value,sourceVersion,matched,transitionSeq};
  return {state,status:emit?"TRANSITION":previous?"OBSERVED":"BASELINE",emission:emit?transitionSeq:null};
}
