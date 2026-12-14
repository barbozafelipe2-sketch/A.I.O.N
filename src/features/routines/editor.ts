import {z} from "zod";
import {historyOperation,historyObjective,historyCriterion} from "../../shared/history-contract.js";

export const kinds={ONCE:"Uma vez",INTERVAL:"Por intervalo",DAILY:"Diária",WEEKLY:"Semanal",MONTHLY:"Mensal"};
export const days=["Seg","Ter","Qua","Qui","Sex","Sáb","Dom"];
const schedule=z.object({
  kind:z.enum(["ONCE","INTERVAL","DAILY","WEEKLY","MONTHLY"]),timezone:z.string(),startAt:z.string().datetime(),
  endAt:z.string().datetime().optional(),intervalMinutes:z.number().optional(),localTime:z.string().optional(),
  weekdays:z.array(z.number()).optional(),dayOfMonth:z.number().optional(),monthDayPolicy:z.string().optional(),
  dstGapPolicy:z.string().optional(),dstFoldPolicy:z.string().optional()
});
export const routine=z.object({
  id:z.string().uuid(),name:z.string(),version:z.number(),scheduleVersion:z.number(),revisionId:z.string().uuid(),
  specHash:z.string(),enabled:z.boolean(),nextDueAt:z.string().nullable(),approvalStatus:z.string().nullable(),
  expiresAt:z.string().nullable(),expired:z.boolean().nullable(),hasGrants:z.boolean(),
  spec:z.object({schedule,operation:z.string().optional(),objective:z.string(),acceptanceCriteria:z.array(z.string()),
    scope:z.record(z.string(),z.unknown()),latePolicy:z.string(),maxLatenessSeconds:z.number(),maxCatchUp:z.number().optional()})
});
export type Routine=z.infer<typeof routine>;
export function supported(r:Routine){
  const s=r.spec;
  return s.operation===historyOperation && s.objective===historyObjective && s.acceptanceCriteria.length===1 &&
    s.acceptanceCriteria[0]===historyCriterion && s.scope.read===true && Object.keys(s.scope).length===1;
}
export function localValue(date:Date){
  return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
}
export function instant(value:string){
  const d=new Date(value);
  if(!Number.isFinite(d.getTime()) || localValue(d)!==value) throw Error("Confira a data e o horário local.");
  return d.toISOString();
}
export function buildDraft(form:FormData,clientRequestId:string,existing?:Routine,options:{allowCoalescing?:true}={}){
  const field=(name:string)=>String(form.get(name)??"").trim();
  const kind=field("kind"),civil=["DAILY","WEEKLY","MONTHLY"].includes(kind);
  const weekdays=form.getAll("weekday").map(Number);
  if(kind==="WEEKLY"&&!weekdays.length) throw Error("Escolha um dia da semana.");
  const name=field("name");
  if(!name||!form.has("confirm")) throw Error("Informe o nome e confirme o acesso.");
  const timezone=civil?field("timezone"):"UTC";
  try{new Intl.DateTimeFormat("pt-BR",{timeZone:timezone});}catch{throw Error("Fuso inválido. Use um nome como America/New_York.");}
  const date=(k:"startAt"|"endAt")=>{
    const old=existing?.spec.schedule[k];
    return old && localValue(new Date(old))===field(k)?old:instant(field(k));
  };
  const startAt=date("startAt"),endAt=field("endAt")?date("endAt"):undefined;
  if(endAt && endAt<=startAt) throw Error("O término deve ocorrer depois do início.");
  if(kind==="ONCE" && Date.parse(startAt)<=Date.now()) throw Error("Escolha uma data futura.");
  const latePolicy=field("latePolicy");
  if(latePolicy!=="SKIP"&&latePolicy!=="CATCH_UP_BOUNDED"&&
    (latePolicy!=="COALESCE"||options.allowCoalescing!==true))throw Error("Escolha uma política de atraso disponível.");
  return {clientRequestId,name,confirmScope:true,...(existing?{expectedVersion:existing.version}:{}),
    spec:{operation:historyOperation,objective:historyObjective,acceptanceCriteria:[historyCriterion],scope:{read:true},
      latePolicy,maxLatenessSeconds:Number(field("lateness")),...(latePolicy==="CATCH_UP_BOUNDED"?{maxCatchUp:Number(field("limit"))}:{}),
      schedule:{schemaVersion:1,kind,startAt,timezone,...(endAt?{endAt}:{}),
        ...(kind==="INTERVAL"?{intervalMinutes:Number(field("interval"))}:{}),
        ...(civil?{localTime:field("time"),dstGapPolicy:field("gap"),dstFoldPolicy:"EARLIEST"}:{}),
        ...(kind==="WEEKLY"?{weekdays}:{}),
        ...(kind==="MONTHLY"?{dayOfMonth:Number(field("day")),monthDayPolicy:field("monthPolicy")}:{})}}};
}
