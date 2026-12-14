export type ManualRequest = Readonly<{clientRequestId:string;expectedVersion:number}>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const key=(id:string)=>"aion.routines.manual.v1:"+id;
export function readManualRequest(id:string,storage:Pick<Storage,"getItem">):ManualRequest|null{
  if(!uuid.test(id))return null;
  try {
    const value=JSON.parse(storage.getItem(key(id))??"null");
    if(typeof value?.clientRequestId!=="string"||!uuid.test(value.clientRequestId)||
      !Number.isInteger(value.expectedVersion)||value.expectedVersion<1||value.expectedVersion>2147483647)return null;
    return {clientRequestId:value.clientRequestId,expectedVersion:value.expectedVersion};
  } catch {return null;}
}
export function rememberManualRequest(id:string,value:ManualRequest|null,storage:Pick<Storage,"setItem"|"removeItem">):boolean{
  if(!uuid.test(id))return false;
  try {
    if(value)storage.setItem(key(id),JSON.stringify(value));
    else storage.removeItem(key(id));
    return true;
  } catch {return false;}
}
