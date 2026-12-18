export const workspacePaths = {
  chat: "/chat", projects: "/projects", missions: "/missions", routines: "/routines",
  memory: "/memory", library: "/library", alerts: "/notifications", settings: "/settings", help: "/help",
} as const;

export type WorkspacePage = keyof typeof workspacePaths;

export function workspacePage(location: {pathname:string;search:string}): WorkspacePage {
  if (["connected", "cancelled", "error", "settings"].includes(new URLSearchParams(location.search).get("github") ?? "")) {
    return "settings";
  }
  const path = location.pathname.replace(/\/$/, "");
  for (const page of Object.keys(workspacePaths) as WorkspacePage[]) {
    if (workspacePaths[page] === path) return page;
  }
  // Do not interpret unsupported IDs as authorized project/conversation routes.
  return "chat";
}

export function workspaceLoginHref(location: {pathname:string}): string {
  const page = workspacePage({pathname: location.pathname, search: ""});
  return page === "chat" ? "/api/auth/google/start" : "/api/auth/google/start?return=" + encodeURIComponent(workspacePaths[page]);
}
