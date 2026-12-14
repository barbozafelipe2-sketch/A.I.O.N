import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";

const status=z.enum(["ACTIVE","ARCHIVED"]);
export const projectMode=z.enum(["BUSINESS","CREATIVE","CODE","PERSONAL"]);
export type ProjectMode=z.infer<typeof projectMode>;
const name=z.string().trim().min(1).max(120);
const slug=z.string().trim().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const desc=z.string().trim().max(1000).nullable();
export const createProjectInput=z.object({name,slug,description:desc.optional(),mode:projectMode.optional()}).strict();
export const patchProjectInput=z.object({
  expectedVersion:z.number().int().min(1).max(2147483646),
  fields:z.object({name:name.optional(),description:desc.optional(),status:status.optional(),mode:projectMode.optional()}).strict().refine(v=>Object.keys(v).length>0)
}).strict();
export const listProjectInput=z.object({status:status.optional(),mode:projectMode.optional(),afterSlug:slug.optional(),limit:z.number().int().min(1).max(100).default(30)}).strict();
type Project={id:string;name:string;slug:string;description:string|null;status:z.infer<typeof status>;mode:ProjectMode;version:number;created_at:Date;updated_at:Date};
const columns="id,name,slug,description,status,mode,version,created_at,updated_at";

export function projectRepository(pool:AuthPool,ownerId:string){
  const owner=z.string().uuid().parse(ownerId);
  return {
    async create(raw:unknown){
      const x=createProjectInput.parse(raw);
      const {rows:[project]}=await pool.query<Project>(
        "INSERT INTO projects(user_id,name,slug,description,status,mode) VALUES($1,$2,$3,$4,'ACTIVE',$5) ON CONFLICT(user_id,slug) DO NOTHING RETURNING "+columns,
        [owner,x.name,x.slug,x.description??null,x.mode??"PERSONAL"]);
      return project??null;
    },
    async get(projectId:string){
      const {rows:[project]}=await pool.query<Project>("SELECT "+columns+" FROM projects WHERE user_id=$1 AND id=$2",[owner,z.string().uuid().parse(projectId)]);
      return project??null;
    },
    async list(raw:unknown={}){
      const q=listProjectInput.parse(raw);
      const {rows}=await pool.query<Project>("SELECT "+columns+" FROM projects WHERE user_id=$1 AND ($2::text IS NULL OR status=$2) AND ($3::text IS NULL OR slug>$3) AND ($5::text IS NULL OR mode=$5) ORDER BY slug LIMIT $4",
        [owner,q.status??null,q.afterSlug??null,q.limit+1,q.mode??null]);
      const items=rows.slice(0,q.limit);
      return {items,nextCursor:rows.length>q.limit?items.at(-1)?.slug??null:null};
    },
    async patch(projectId:string,raw:unknown){
      const id=z.string().uuid().parse(projectId),x=patchProjectInput.parse(raw),f=x.fields;
      const {rows:[project]}=await pool.query<Project>(
        "UPDATE projects SET name=COALESCE($4::text,name),description=CASE WHEN $5::boolean THEN $6::text ELSE description END,status=COALESCE($7::text,status),mode=COALESCE($8::text,mode),version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2 AND version=$3 RETURNING "+columns,
        [owner,id,x.expectedVersion,f.name??null,Object.hasOwn(f,"description"),f.description??null,f.status??null,f.mode??null]);
      if(project)return {kind:"UPDATED",project} as const;
      const owned=await pool.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2",[owner,id]);
      return {kind:owned.rows.length?"STALE":"NOT_FOUND"} as const;
    }
  };
}
