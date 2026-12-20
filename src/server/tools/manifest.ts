import {registeredToolDefinitions} from "../queue/tool-registry.js";
import {integrationReadInput} from "../integrations/hosted-read.js";
import {workspaceWriteInput} from "../integrations/workspace/hosted-write.js";
import {publicPageTarget} from "../../shared/contracts/public-page.js";
import {z} from "zod";

/** An inventory is not a grant. Sub-actions point to the existing canonical
 * executor and retain its policy, consent and durable accounting. */
export function toolManifest(){
  const registered=registeredToolDefinitions().map(tool=>({...tool,
    invocation:"REGISTERED" as const,
    availability:"TURN_POLICY_REQUIRED" as const}));
  const reads=integrationReadInput.options.map(schema=>({
    id:schema.shape.action.value,version:"1",description:"Read approved "+schema.shape.action.value+" resource",
    channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",inputSchema:schema,invocation:"BOUND_EXTERNAL_READ" as const,
    availability:"EXACT_CONSENT_REQUIRED" as const,executor:"aion_approved_external_read"
  }));
  const writes=workspaceWriteInput.options.map(schema=>({
    id:schema.shape.action.value,version:"1",description:"Perform approved "+schema.shape.action.value+" change",
    channel:"MISSION_STEP",risk:"EXTERNAL_WRITE",inputSchema:schema,invocation:"BOUND_MISSION_TOOL" as const,
    availability:"OWNER_APPROVAL_REQUIRED" as const,executor:"mission.workspace_write"
  }));
  return [...registered,...reads,...writes,
    {id:"web.search",version:"1",description:"Search public sources with durable cost and evidence",channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",
      inputSchema:z.object({query:z.string().min(3).max(240)}).strict(),invocation:"BOUND_EXTERNAL_READ",availability:"PUBLIC_QUERY_POLICY_REQUIRED",executor:"aion_approved_external_read"},
    {id:"web.readPage",version:"1",description:"Read an authorized public HTTPS page",channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",
      inputSchema:z.object({url:z.string().max(2048).refine(url=>publicPageTarget(url)?.href===url)}).strict(),invocation:"BOUND_EXTERNAL_READ",availability:"EXACT_CONSENT_REQUIRED",executor:"aion_approved_external_read"}];
}
export function toolManifestSummary(){
  return toolManifest().map(({inputSchema,...summary})=>{void inputSchema;return summary;});
}
