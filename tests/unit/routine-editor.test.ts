import {describe,expect,it} from "vitest";
import {buildDraft} from "../../src/features/routines/editor.js";
import {commands} from "../../src/server/routines/manage.js";

function form(kind:string){
  const f=new FormData();
  for(const [key,value] of Object.entries({kind,name:"Audit",confirm:"on",startAt:"2090-01-10T09:00",
    timezone:"America/New_York",time:"09:00",day:"31",monthPolicy:"LAST_DAY",gap:"SKIP",
    lateness:"1800",limit:"2",latePolicy:"CATCH_UP_BOUNDED",interval:"60"})) f.set(key,value);
  f.append("weekday","1");f.append("weekday","5");
  return f;
}
describe("Routine editor",()=>{
  for(const kind of ["ONCE","INTERVAL","DAILY","WEEKLY","MONTHLY"]){
    it("matches server admission for "+kind,()=>{
      const input=buildDraft(form(kind),crypto.randomUUID());
      expect(commands.create.parse(input).spec.schedule.kind).toBe(kind);
      expect(input.spec.scope).toEqual({read:true});
    });
  }
  it("requires confirmation, valid dates and selected weekdays",()=>{
    const f=form("WEEKLY");
    f.delete("weekday");
    expect(()=>buildDraft(f,crypto.randomUUID())).toThrow();
    f.append("weekday","2");f.delete("confirm");
    expect(()=>buildDraft(f,crypto.randomUUID())).toThrow();
    f.set("confirm","on");f.set("endAt","2088-01-01T10:00");
    expect(()=>buildDraft(f,crypto.randomUUID())).toThrow();
  });
});
