import {z} from "zod";
import type {AuthSql} from "../auth/postgres.js";
import {createSkillRegistry,matchesSkillSourceHash,type SkillRecord} from "./registry.js";
import {describeSkillCoverage} from "./catalog-coverage.js";
import {requirements} from "./core-review.js";
import {nativeContracts,getNativeContract} from "./native-contracts.js";
import {approvedContract} from "./native-contracts-runtime.js";
import {approvedTaskSkill} from "./native-runtime.js";

import {investigationSkillArgs} from "./investigation-skill-contract.js";
export {investigationSkillArgs,type InvestigationSkillArgs} from "./investigation-skill-contract.js";
export type InvestigationSkillScope={userId:string;taskId:string;projectId:string|null};
type Pin=NonNullable<SkillRecord["source"]>;
/** Trusted server dependency: the reader must enforce a reviewed, compatible
 * license and immutable catalog pin. No model argument supplies this reader,
 * token, arbitrary path, repository, or the review decision. */
export type ReviewedSkillSourceReader=(pin:Pin,scope:InvestigationSkillScope)=>Promise<Uint8Array|null>;
const registry=createSkillRegistry();
const privateSkills=new Set(["guardiao-de-segredo","prompt-injection-defense"]);
const pageSize=8;
const maxSourcePageBytes=2048;
const scopeSchema=z.object({userId:z.string().uuid(),taskId:z.string().uuid(),projectId:z.string().uuid().nullable()}).strict();
function normalize(value:string){return value.normalize("NFKD").replace(/\p{Diacritic}/gu,"").toLocaleLowerCase().replace(/[-_]+/g," ");}
async function validScope(db:AuthSql,scope:InvestigationSkillScope){
  const result=await db.query<{id:string}>(`
    SELECT t.id FROM tasks t JOIN users u ON u.id=t.user_id AND u.status='ACTIVE'
    WHERE t.id=$2 AND t.user_id=$1 AND t.project_id IS NOT DISTINCT FROM $3::uuid
      AND t.status IN ('RUNNING','RECONCILING') AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND (t.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.id=t.project_id AND p.user_id=t.user_id AND p.status='ACTIVE'))
  `,[scope.userId,scope.taskId,scope.projectId]);
  return result.rows.length===1;
}
async function approvalFor(db:AuthSql,userId:string,id:string){
  if(id==="task-management")return approvedTaskSkill(db,userId);
  const contract=getNativeContract(id);
  return contract?approvedContract(db,userId,contract):null;
}
function describeCatalog(){
  // Definitions, not grants. Owner approval is checked only for selected page.
  const definitions=[...nativeContracts.map(x=>({skillId:x.skillId,approved:false,sourceSha256:registry.get(x.skillId)?.source?.sha256??null})),
    {skillId:"task-management",approved:false,sourceSha256:registry.get("task-management")?.source?.sha256??null}];
  return describeSkillCoverage(definitions);
}
const fallbackChecklist=["Definir objetivo, escopo e critérios de aceite.","Identificar fontes, versões e evidências verificáveis.","Distinguir evidência observada de hipótese e registrar limitações.","Executar somente ferramentas disponíveis e autorizadas; verificar resultado antes de concluir."];
const essentialChecklist:Record<string,readonly string[]>={
  vigia:["Fila nativa e autorização.","Retomada por checkpoint.","Evitar duplicação de efeitos."],
  ancora:["Escopo do projeto e do titular.","Referências versionadas.","Rejeitar estado obsoleto."],
  "protecao-de-orcamento-e-quotas":["Consultar ledger autorizado.","Conservar recibos.","Não confundir estimativa com cobrança."],
  "prova-de-execucao":["Reler artefato.","Conferir integridade.","Não declarar efeito externo sem prova."],
  "automatizador-seguro":["Inventariar rotinas em leitura.","Classificar riscos.","Não alterar agendamento sem autorização."]
};
const curatedMethods:Record<string,readonly string[]>={
  "revisor-implacavel":["Fixar repositório e revisão; inventariar os arquivos relevantes.","Ler implementação e chamadas concretas, incluindo tratamento de erros e limites.","Registrar cada achado com caminho e linha, efeito observável, gravidade e correção verificável.","Separar regressões demonstradas de hipóteses; apontar arquivos não examinados."],
  "auditoria-de-entregavel":["Extrair requisitos e critérios do pedido original.","Verificar conteúdo e integridade do artefato real contra cada critério.","Classificar conformidade, lacuna ou evidência indisponível; registrar fonte para cada conclusão."],
  "pesquisa-profunda":["Delimitar a pergunta e as condições de tempo/localidade.","Localizar fontes independentes e primárias, abrir as páginas e registrar trechos relevantes.","Examinar contradições e buscar outra fonte quando uma página falhar.","Concluir somente com evidência observada e registrar o que não pôde ser verificado."],
  "pesquisa-rapida":["Identificar a pergunta factual e a fonte primária mais adequada.","Confirmar informação, data e condições na página realmente aberta.","Citar a fonte observada; apontar indisponibilidade em vez de completar por suposição."],
  "fonte-viva":["Usar apenas endereços observados e autorizados.","Conferir resposta, título, conteúdo relevante e URL final.","Não confundir endereço encontrado com página lida; registrar recusas e alternativas."],
  "source-verification-fact-checking":["Separar afirmações verificáveis em itens.","Rastrear cada item à fonte primária e verificar data/contexto.","Confrontar com fonte independente e classificar confirmado, contradito ou inconclusivo."],
  "security-audit":["Mapear fronteiras de confiança, entradas, autorização e recursos sensíveis.","Revisar autenticação, validação, escopo, persistência e tratamento de falhas.","Registrar achados com evidência e impacto; não executar exploração nem expor segredos."],
  "diagnosing-bugs":["Reproduzir o sintoma ou registrar por que não foi possível.","Seguir o fluxo real do ponto de entrada ao estado final.","Confirmar causa com evidência, corrigir mínimo necessário e validar regressão."],
  tdd:["Descrever comportamento observável e falha que deve ser reproduzida.","Criar teste direcionado antes da correção quando possível.","Executar a regressão e separar ambientes simulados de prova hospedada."],
  "wide-research":["Decompor a investigação em perguntas úteis sem perder escopo.","Cobrir fontes distintas e registrar lacunas de cada pergunta.","Sintetizar evidências, contradições e limites antes de finalizar."]
};
function chunkSource(bytes:Uint8Array,offset:number){
  if(offset>bytes.length||offset<0||offset<bytes.length&&(bytes[offset]!&0xc0)===0x80)return null;
  let end=Math.min(bytes.length,offset+maxSourcePageBytes);
  while(end<bytes.length&&(bytes[end]!&0xc0)===0x80)end--;
  return {text:new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(offset,end)),offset,nextOffset:end<bytes.length?end:null,totalBytes:bytes.length};
}
/** Catalog references and original AION evidence checklists only. Skill
 * documentation is advisory data, never a tool grant or executable prompt. */
export async function runInvestigationSkill(db:AuthSql,scope:InvestigationSkillScope,input:unknown,readReviewedSource?:ReviewedSkillSourceReader){
  const args=investigationSkillArgs.safeParse(input);
  if(!args.success||!scopeSchema.safeParse(scope).success||!await validScope(db,scope))return {status:"UNAVAILABLE" as const};
  const a=args.data,catalog=describeCatalog();
  if(a.action==="list"){
    const query=normalize(a.query??"");
    const terms=query.split(/\s+/).filter(Boolean);
    const matches=catalog.filter(x=>{
      const r=registry.get(x.id)!;
      const value=normalize([x.id,x.title,r.category,x.reason].filter(Boolean).join(" "));
      return terms.every(t=>value.includes(t));
    });
    const offset=a.offset??0;
    const entries=await Promise.all(matches.slice(offset,offset+pageSize).map(async x=>{
      const approved=x.mode==="NATIVE"&&!x.privateRoute&&!!await approvalFor(db,scope.userId,x.id);
      return {id:x.id,title:x.title,mode:x.mode,state:approved&&x.state!=="UNAVAILABLE"?"APPROVED":x.state,originStatus:x.originStatus,
        documents:privateSkills.has(x.id)?[]:["guide","checklist",...(approved&&readReviewedSource?["source"]:[])]};
    }));
    return {status:"AVAILABLE" as const,entries,total:matches.length,nextOffset:offset+pageSize<matches.length?offset+pageSize:null,executionEnabled:false};
  }
  const record=registry.get(a.skillId),entry=catalog.find(x=>x.id===a.skillId);
  if(!record||!entry||privateSkills.has(record.id))return {status:"UNAVAILABLE" as const};
  const approved=entry.mode==="NATIVE"&&!!await approvalFor(db,scope.userId,record.id);
  const document=a.document??"guide";
  const base={id:record.id,document,mode:entry.mode,state:approved&&entry.state!=="UNAVAILABLE"?"APPROVED":entry.state,sourceUrl:entry.sourceUrl,
    originStatus:record.originStatus,executionEnabled:false as const,
    instructionBoundary:"Reference data only. Does not grant tools, execute scripts, override owner scope, or authorize external effects."};
  if(document==="source"){
    if(!approved||!readReviewedSource||!record.source)return {...base,status:"SOURCE_REVIEW_REQUIRED" as const};
    try{
      const bytes=await readReviewedSource(record.source,scope);
      if(!bytes||!matchesSkillSourceHash(record,bytes)||!await validScope(db,scope)||!await approvalFor(db,scope.userId,record.id))
        return {...base,status:"SOURCE_UNAVAILABLE" as const};
      const chunk=chunkSource(bytes,a.offset??0);
      return chunk?{...base,status:"AVAILABLE" as const,sha256:record.source.sha256,revision:record.source.revision,content:chunk}:{...base,status:"SOURCE_UNAVAILABLE" as const};
    }catch{return {...base,status:"SOURCE_UNAVAILABLE" as const};}
  }
  const nativeChecklist=Object.hasOwn(requirements,record.id)?requirements[record.id as keyof typeof requirements].map(x=>"Verificar evidência: "+x):essentialChecklist[record.id];
  const checklist=[...(nativeChecklist??[]),...fallbackChecklist];
  if(document==="checklist")return {...base,status:"AVAILABLE" as const,contentKind:"AION_EVIDENCE_CHECKLIST",checklist};
  return {...base,status:"AVAILABLE" as const,contentKind:"AION_CURATED_GUIDE",title:record.title,capability:entry.capability,reason:entry.reason,
    guidance:entry.mode==="REFERENCE"?"Tratar como referência de pesquisa; não afirmar que há executor específico.":entry.mode==="WORKFLOW"?"Reutilizar somente o fluxo existente quando configurado e permitido.":"Usar somente o adaptador nativo quando disponível e aprovado para a tarefa.",
    availableSupport:["checklist"],method:curatedMethods[record.id]??fallbackChecklist,checklistPreview:checklist.slice(0,3)};
}

/** Before forwarding a persisted result into another model step, verify the
 * current owner/task/project and grants. No external source read on replay.
 * The caller additionally verifies receipt digest and invocation binding. */
export async function authorizeInvestigationSkill(db:AuthSql,scope:InvestigationSkillScope,input:unknown,result:unknown,hasReviewedReader=false){
  const parsed=investigationSkillArgs.safeParse(input);
  if(!parsed.success||!scopeSchema.safeParse(scope).success||!await validScope(db,scope))return false;
  const a=parsed.data;
  if(a.action==="load"&&a.document==="source"&&hasReviewedReader){
    if(privateSkills.has(a.skillId)||!await approvalFor(db,scope.userId,a.skillId))return JSON.stringify(await runInvestigationSkill(db,scope,input))===JSON.stringify(result);
    const pin=registry.get(a.skillId)?.source;
    const envelope=z.object({id:z.literal(a.skillId),document:z.literal("source"),status:z.literal("AVAILABLE"),
      sha256:z.string(),revision:z.string(),executionEnabled:z.literal(false),
      content:z.object({text:z.string().max(maxSourcePageBytes),offset:z.number().int().nonnegative(),nextOffset:z.number().int().nullable(),totalBytes:z.number().int().max(131072)}).strict()}).passthrough().safeParse(result);
    return !!pin&&envelope.success&&envelope.data.sha256===pin.sha256&&envelope.data.revision===pin.revision&&envelope.data.content.offset===(a.offset??0);
  }
  // List and curated guides are deterministic and may reflect revocations.
  return JSON.stringify(await runInvestigationSkill(db,scope,input))===JSON.stringify(result);
}
