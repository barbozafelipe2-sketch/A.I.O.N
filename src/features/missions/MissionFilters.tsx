import {missionGroups,missionInGroup,type MissionGroup} from "./mission-progress.js";

const labels:Record<MissionGroup,string>={
  all:"Todas",active:"Em andamento",waiting:"Aguardando",complete:"Concluídas",interrupted:"Interrompidas",
};
export function MissionFilters({value,onChange,items,disabled=false}:{
  value:MissionGroup;onChange:(value:MissionGroup)=>void;items:readonly {status:string}[];disabled?:boolean
}){
  return <fieldset className="space-y-2" disabled={disabled}>
    <legend className="text-sm font-medium">Filtrar missões desta lista</legend>
    <div className="flex flex-wrap gap-2">
      {missionGroups.map(group=><button type="button" key={group} aria-pressed={group===value} onClick={()=>onChange(group)}
        className={"min-h-11 rounded-lg border px-3 py-2 text-sm "+(group===value?"border-sky-300 bg-sky-950":"border-slate-600 bg-slate-950")}>
        {labels[group]} · {items.filter(item=>missionInGroup(item.status,group)).length}
      </button>)}
    </div>
  </fieldset>;
}
