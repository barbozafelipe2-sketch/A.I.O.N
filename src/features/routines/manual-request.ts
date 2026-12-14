export type ManualRequest = Readonly<{clientRequestId:string;expectedVersion:number}>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const key=(id:string)=>"aion.routines.manual.v1:"+id;
export type ManualRequestRead={status:"EMPTY"|"CORRUPT"|"UNAVAILABLE"}|{status:"PENDING";request:ManualRequest};
export function inspectManualRequest(id:string,storage:Pick<Storage,"getItem">):ManualRequestRead{
  if(!uuid.test(id))return {status:"UNAVAILABLE"};
  let stored:string|null;
  try{stored=storage.getItem(key(id));}catch{return {status:"UNAVAILABLE"};}
  if(stored===null)return {status:"EMPTY"};
  if(stored.length>160)return {status:"CORRUPT"};
  try {
    const value=JSON.parse(stored);
    if(typeof value?.clientRequestId!=="string"||!uuid.test(value.clientRequestId)||
      !Number.isInteger(value.expectedVersion)||value.expectedVersion<1||value.expectedVersion>2147483647)return {status:"CORRUPT"};
    return {status:"PENDING",request:{clientRequestId:value.clientRequestId,expectedVersion:value.expectedVersion}};
  } catch {return {status:"CORRUPT"};}
}
export function readManualRequest(id:string,storage:Pick<Storage,"getItem">):ManualRequest|null{
  const result=inspectManualRequest(id,storage);
  return result.status==="PENDING"?result.request:null;
}
export function rememberManualRequest(id:string,value:ManualRequest|null,storage:Pick<Storage,"setItem"|"removeItem">):boolean{
  if(!uuid.test(id))return false;
  try {
    if(value)storage.setItem(key(id),JSON.stringify(value));
    else storage.removeItem(key(id));
    return true;
  } catch {return false;}
}
