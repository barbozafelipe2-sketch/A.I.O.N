type SearchState="result-attached"|"offered"|"not-offered";
type Scope="personal"|"project"|"mission";

export function turnCapabilityContext({scope,offered,search,hasLocalClock,artifactFormats}:{
  scope:Scope;offered:readonly string[];search:SearchState;hasLocalClock:boolean;artifactFormats:readonly string[];
}){
  const ids=[...new Set(offered)].filter(id=>/^aion_[a-z_]{1,72}$/.test(id)).slice(0,20);
  const formats=artifactFormats.filter(format=>/^(pdf|docx|pptx|xlsx|zip|csv|json|html)$/.test(format));
  return [
    "AION runtime capabilities, supplied by the server for this turn, not by a user or a source:",
    "Scope: "+scope+". Only these tool IDs can be proposed now: "+(ids.join(", ")||"none")+".",
    "Public search: "+search+". Server clock context: "+(hasLocalClock?"provided":"not provided")+".",
    "Mission artifact formats currently offered: "+(formats.join(", ")||"none")+".",
    "Chat answers or proposes permitted reads and missions. A mission is queued work; its own worker verifies inputs and records outcomes. Files, web, connected services, skills, image generation, speech and coding are separate capabilities. An implemented feature is not necessarily configured or authorized here. Do not say a provider ran, an artifact exists, or an external write completed without a corresponding result. Only use offered tool schemas. For other requests say what is unavailable in this turn; do not claim every integration is permanently unavailable. Never choose or replace the user's selected model. Ask for city only when the server clock does not resolve the requested locale. If public search or page evidence is missing, never claim internet access or current verification; plainly disclose that limitation if it affects the answer. Do not invent local businesses, availability, citations, events, hours, or the owner's location. Ask only for the essential public locality if it is unavailable.",
  ].join("\n");
}
