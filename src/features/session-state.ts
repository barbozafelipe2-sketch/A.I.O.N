export type SessionState =
  | { kind: "loading" | "anonymous" | "unavailable" }
  | { kind: "authenticated"; userId: string; csrfToken: string; exportEnabled?: boolean; missionProofEnabled?: boolean };

export async function readSession(response: Response): Promise<SessionState> {
  if (response.status === 401) return { kind: "anonymous" };
  if (response.status !== 200) return { kind: "unavailable" };
  try {
    const body = (await response.json()) as {
      data?: { user?: { id?: unknown }; csrfToken?: unknown; exportEnabled?: unknown; missionProofEnabled?: unknown };
    } | null;
    const id = body?.data?.user?.id;
    const token = body?.data?.csrfToken;
    if (typeof id !== "string" || !id.trim() || typeof token !== "string" || !token.trim()) {
      return { kind: "unavailable" };
    }
    return { kind: "authenticated", userId: id, csrfToken: token, ...(body?.data?.exportEnabled===true?{exportEnabled:true}:{}), ...(body?.data?.missionProofEnabled===true?{missionProofEnabled:true}:{}) };
  } catch {
    return { kind: "unavailable" };
  }
}
