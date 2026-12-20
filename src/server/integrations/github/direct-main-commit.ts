import { createHash } from "node:crypto";

const endpoint = "https://api.github.com/graphql";
const oid = /^[a-f0-9]{40}$/;
const repoName = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maxFileBytes = 256 * 1024;
const maxResponseBytes = 64 * 1024;
const mutation = "mutation AionMainCommit($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid parents(first: 2) { nodes { oid } } } } }";

type FileEdit = { readonly path: string; readonly text: string };
export type MainCommitRequest = {
  readonly operation: string;
  readonly repository: string;
  readonly expectedHead: string;
  readonly message: string;
  readonly edits: readonly FileEdit[];
};
type Scope = { readonly repository: string; readonly allowedFiles: ReadonlySet<string> };
type ApprovedCommit = { readonly operation: string; readonly repository: string; readonly expectedHead: string; readonly intentHash: string };
type CommitResult =
  | { readonly state: "NOT_DISPATCHED"; readonly reason: "INVALID_INTENT" | "NOT_AUTHORIZED" }
  | { readonly state: "UNCERTAIN"; readonly operation: string; readonly intentHash: string }
  | { readonly state: "COMMITTED"; readonly operation: string; readonly intentHash: string; readonly sha: string };

function validPath(path: string) {
  return path.length <= 240 && path.split("/").every(part => /^[A-Za-z0-9_.-]+$/.test(part) &&
    part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function operationTrailer(operation: string) { return "AION-Operation: " + operation; }

function prepare(req: MainCommitRequest, scope: Scope) {
  if (!uuid.test(req.operation) || !repoName.test(req.repository) || req.repository.toLowerCase() !== scope.repository.toLowerCase() ||
    !oid.test(req.expectedHead) || !req.message.trim() || req.message.length > 140 ||
    /[\r\n]/.test(req.message) || req.message.includes("\0") || req.edits.length < 1 || req.edits.length > 24) return null;
  const paths = new Set<string>();
  let bytes = 0;
  const additions: { path: string; contents: string }[] = [];
  for (const { path, text } of req.edits) {
    const key = path.toLowerCase();
    if (!validPath(path) || !scope.allowedFiles.has(path) || paths.has(key) || text.includes("\0")) return null;
    paths.add(key);
    const value = Buffer.from(text, "utf8");
    if (value.toString("utf8") !== text) return null;
    bytes += value.length;
    if (bytes > maxFileBytes) return null;
    additions.push({ path, contents: value.toString("base64") });
  }
  additions.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const input = { branch: { repositoryNameWithOwner: scope.repository, refName: "refs/heads/main" },
    expectedHeadOid: req.expectedHead, fileChanges: { additions }, message: { headline: req.message, body: operationTrailer(req.operation) },
    clientMutationId: req.operation };
  const binding = { operation: req.operation, repository: scope.repository, expectedHead: req.expectedHead,
    intentHash: createHash("sha256").update(JSON.stringify([1, input])).digest("hex") } as const;
  return { input, binding };
}

/** Build the exact binding shown to and approved by the owner. Callers also
 * check checked-out file types, review policy, and authenticate the approver. */
export function describeMainCommit(req: MainCommitRequest, scope: Scope): ApprovedCommit | null {
  return prepare(req, scope)?.binding ?? null;
}

/** A status check can confirm an accepted push even when its response timed out.
 * It cannot classify an absent commit as failed, and has no write dependency. */
export async function reconcileMainCommit(req: MainCommitRequest, scope: Scope, deps: {
  readonly recentMain: () => Promise<readonly { sha: string; parents: readonly { sha: string }[]; commit: { message: string } }[]>;
  readonly changedFiles: (sha: string) => Promise<readonly { filename: string; status: string }[]>;
  readonly readText: (sha: string, path: string) => Promise<string | null>;
}): Promise<string | null> {
  if (!prepare(req, scope)) return null;
  const message = req.message + "\n\n" + operationTrailer(req.operation);
  const matches = (await deps.recentMain()).filter(c => oid.test(c.sha) && c.sha !== req.expectedHead &&
    c.parents.length === 1 && c.parents[0]?.sha === req.expectedHead && c.commit.message.trimEnd() === message);
  if (matches.length !== 1) return null;
  const sha = matches[0]!.sha;
  const files = await deps.changedFiles(sha);
  if (files.length !== req.edits.length || !req.edits.every(edit =>
    files.some(file => file.filename === edit.path && file.status === "modified"))) return null;
  const checks = await Promise.all(req.edits.map(async edit => (await deps.readText(sha, edit.path)) === edit.text));
  return checks.every(Boolean) ? sha : null;
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.body || !response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw Error("GITHUB_COMMIT_RESPONSE_UNAVAILABLE");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done,value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxResponseBytes) throw Error("GITHUB_COMMIT_RESPONSE_TOO_LARGE");
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

/** Authenticated, mandatory one-time approval is a caller dependency.
 * A GraphQL failure after sending is not permission to retry a write. */
export async function commitApprovedMain(req: MainCommitRequest, scope: Scope, deps: {
  readonly token: string;
  readonly consumeApproval: (binding: ApprovedCommit) => Promise<boolean>;
  readonly request?: typeof fetch;
}): Promise<CommitResult> {
  const p = prepare(req, scope);
  if (!p || !/^[\x21-\x7e]{16,512}$/.test(deps.token))
    return { state: "NOT_DISPATCHED", reason: "INVALID_INTENT" };
  if (await deps.consumeApproval(p.binding) !== true)
    return { state: "NOT_DISPATCHED", reason: "NOT_AUTHORIZED" };
  const { operation, intentHash } = p.binding;
  try {
    const response = await (deps.request ?? fetch)(endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: "Bearer " + deps.token, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query: mutation, variables: { input: p.input } }) });
    const data = await readResponse(response) as { errors?: unknown; data?: { createCommitOnBranch?: {
      commit?: { oid?: unknown; parents?: { nodes?: Array<{ oid?: string }> } }
    } } };
    const c = data?.data?.createCommitOnBranch?.commit;
    const parents = c?.parents?.nodes;
    if (!data?.errors && typeof c?.oid === "string" && oid.test(c.oid) && c.oid !== p.input.expectedHeadOid &&
      Array.isArray(parents) && parents.length === 1 && parents[0]?.oid === p.input.expectedHeadOid)
      return { state: "COMMITTED", operation, intentHash, sha: c.oid };
  } catch { /* do not repeat; reconcile the approved operation instead */ }
  return { state: "UNCERTAIN", operation, intentHash };
}
