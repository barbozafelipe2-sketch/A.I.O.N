import {createSkillRegistry} from "./registry.js";
import {nativeSkillRouteEnabled} from "./catalog-flags.js";
type Review={skillId:string;approved:boolean;sourceSha256:string|null};
const privateIds=new Set(["guardiao-de-segredo","prompt-injection-defense"]);
const existing:Record<string,{capability:string;reason:string}>={
  "pesquisa-rapida":{capability:"web.publicSearch",reason:"Pesquisa pública do chat; exige configuração e permissão do turno."},
  "pesquisa-profunda":{capability:"web.publicSearch + cognitive mission",reason:"Missão e busca existentes; não garante todas as fontes previstas pela skill."},
  "fonte-viva":{capability:"web.publicPage",reason:"Leitura de fonte pública e navegador configurado; acesso depende do site."},
  "source-verification-fact-checking":{capability:"public search evidence",reason:"Fontes e trechos verificáveis; juízo completo depende da análise do modelo."},
  "wide-research":{capability:"public research mission",reason:"Usa busca e missão existentes; não é executor independente de pesquisa ampla."},
  "automacao-de-agenda":{capability:"calendar.list / calendar.create",reason:"Conexão Google e aprovação de escrita específicas."},
  "automacao-de-e-mail":{capability:"gmail.list / gmail.send",reason:"Conexão Google e aprovação específica de envio."},
  "automacao-de-documentos":{capability:"mission.artifact / Workspace",reason:"Geração privada e escrita autorizada quando o provedor está configurado."},
  "auditoria-de-entregavel":{capability:"artifact verification",reason:"Verificação de bytes e recibo existentes; não substitui auditoria de critérios."},
  "knowledge-organization":{capability:"memory consolidation",reason:"Consolidação privada e confirmação explícita de síntese; não importa a skill Olympus."},
  "secret-scanning":{capability:"guardiao-de-segredo",reason:"Use o Guardião privado; não há cópia ou execução externa de ferramenta."},
  "herdeiro-silencioso":{capability:"mission recovery",reason:"Checkpoints e retomada existentes; handoff completo da skill não foi implementado."},
  "self-healing-automation":{capability:"queue reconciliation",reason:"Recuperação/reconciliação de tarefas existentes; não executa reparos arbitrários."},
  "ai-image-direction-character-consistency":{capability:"mission.image",reason:"Geração de imagem condicionada ao slot/provedor e autorização; consistência não garantida."},
  "tdd":{capability:"mission.runner",reason:"Fluxo de Runner exige executor real, repositório e autorização; não garante cobertura de TDD."},
  "revisor-implacavel":{capability:"mission.runner",reason:"Revisão de código condicionada ao worker, repositório e permissão."},
  "diagnosing-bugs":{capability:"mission.runner",reason:"Diagnóstico via fluxo de código quando o worker está disponível."},
  "security-audit":{capability:"mission.runner / secret scanner",reason:"Ferramentas existentes de revisão; não constitui auditoria de segurança integral."},
  "webapp-testing":{capability:"mission.runner",reason:"Testes dependem de worker e ambiente apropriados; sem garantia de navegador de testes."},
  "sandbox-de-execucao":{capability:"mission.runner",reason:"Worker isolado exigido; não há sandbox genérico independente."},
};
export function describeSkillCoverage(reviews:readonly Review[],env:Record<string,string|undefined>=process.env){
  return createSkillRegistry().list().map(record=>{
    const native=reviews.find(x=>x.skillId===record.id);
    const sourceUrl=record.source?"https://github.com/"+record.source.repository+"/blob/"+record.source.revision+"/"+record.source.path:null;
    if(native){
      const privateRoute=privateIds.has(record.id),enabled=nativeSkillRouteEnabled("POST",privateRoute,env);
      return {id:record.id,title:record.title,group:record.group,originStatus:record.originStatus,sourceUrl,
        mode:"NATIVE" as const,state:!enabled||!native.sourceSha256?"UNAVAILABLE":native.approved?"APPROVED":"REVIEW_REQUIRED",
        capability:"native:"+record.id,reason:!enabled?"Adaptador desativado neste ambiente.":!native.sourceSha256?"Origem não vinculada.":native.approved?"Aprovação ativa; execução ainda verifica escopo e sessão.":"Revisão e aprovação da versão pelo titular necessárias.",privateRoute};
    }
    if(existing[record.id])return {id:record.id,title:record.title,group:record.group,originStatus:record.originStatus,sourceUrl,mode:"WORKFLOW" as const,
      state:"CONDITIONAL",...existing[record.id],privateRoute:false};
    return {id:record.id,title:record.title,group:record.group,originStatus:record.originStatus,sourceUrl,mode:"REFERENCE" as const,
      state:"NOT_IMPLEMENTED",capability:null,reason:"Catálogo de referência; nenhum adaptador nativo ou fluxo específico registrado.",privateRoute:false};
  });
}
