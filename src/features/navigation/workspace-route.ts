export const workspacePaths = {
  chat: "/chat", projects: "/projects", missions: "/missions", routines: "/routines",
  memory: "/memory", library: "/library", alerts: "/notifications", settings: "/settings", help: "/help",
} as const;

export type WorkspacePage = keyof typeof workspacePaths;

export function workspaceProjectId(pathname:string):string|null {
  return /^\/projects\/([a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\/?$/i.exec(pathname)?.[1]?.toLowerCase()??null;
}

export function workspacePage(location: {pathname:string;search:string}): WorkspacePage {
  if (["connected", "cancelled", "error", "settings"].includes(new URLSearchParams(location.search).get("github") ?? "")) {
    return "settings";
  }
  const path = location.pathname.replace(/\/$/, "");
  for (const page of Object.keys(workspacePaths) as WorkspacePage[]) {
    if (workspacePaths[page] === path) return page;
  }
  if(workspaceProjectId(path))return "projects";
  // A recognized route only identifies a destination, never grants access.
  return "chat";
}

export function workspaceLoginHref(location: {pathname:string}): string {
  const page = workspacePage({pathname: location.pathname, search: ""});
  return page === "chat" ? "/api/auth/google/start" : "/api/auth/google/start?return=" + encodeURIComponent(workspacePaths[page]);
}
