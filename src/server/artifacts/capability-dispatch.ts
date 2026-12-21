import type { AuthPool } from "../auth/identity.js";
import type { Runtime } from "../http/runtime.js";
import { grant, settings } from "../integrations/workspace/oauth.js";
import { prepareCodeReview, type Runner } from "../coding/runner.js";
import { composeImageSlot } from "../media/gateway-image.js";
import { renderImage, type ImageSlot } from "../media/image.js";
import { job } from "./capabilities.js";
import { deliverArtifact, type DrivePort } from "./drive.js";
import { composeDriveDelivery, type DriveTokenProvider } from "./drive-http.js";

/**
 * Hosted dispatch for F07 image and Drive jobs. The legacy Runner job
 * type remains parseable for compatibility, without a second hosted
 * dispatch path; Runner requests belong to the separate mission runtime.
 * The executors still enforce:
 *
 * - The job's owner is bound to the authenticated principal; a job naming
 *   anyone else is refused before any composition happens.
 * - Each adapter is composed per request from the trusted runtime. A null
 *   composition is the honest disabled state (homologation flag off,
 *   credential foundation absent, contract unverified) and surfaces as
 *   the matching *_DISABLED error — never a fake provider.
 * - The durable capability gate inside each adapter still owns the
 *   one-time authorization and reconciliation; dispatch adds no second
 *   settlement path.
 */

export interface CapabilityComposers {
  image(rt: Runtime): ImageSlot | null;
  runner(rt: Runtime): Runner | null;
  drive(pool: AuthPool, tokenProvider: DriveTokenProvider | null): DrivePort | null;
}

const defaultComposers: Pick<CapabilityComposers, "image" | "drive"> = {
  image: (rt) => composeImageSlot(rt),
  drive: (pool, tokenProvider) => composeDriveDelivery(pool, tokenProvider),
};

/** Drive token provider from the Fase 05 OAuth foundation: the owner's
 * stored, encrypted refresh credential for the drive service, minted per
 * call by the integrations layer. Null when that foundation is not
 * configured for this runtime — delivery then stays disabled. */
export function buildDriveTokenProvider(
  rt: Runtime,
  sessionId: string,
  userId: string,
): DriveTokenProvider | null {
  const { authPool } = rt;
  const { appOrigin, sessionSecret, ownerGoogleSub, oauthEncryptionKeys } = rt.config;
  if (!authPool || !sessionSecret || !ownerGoogleSub) return null;
  const config = settings("drive", appOrigin, oauthEncryptionKeys);
  if (!config) return null;
  const oauth = grant(authPool, userId, ownerGoogleSub, sessionId, sessionSecret, config);
  return () => oauth.access();
}

export type CapabilityDispatchResult =
  | { kind: "image"; bytes: Uint8Array; estimatedMicrousd?:number }
  | { kind: "drive"; value: { id: string; sha256: string; kind: string } }
  | { kind: "runner"; value: { pr: number; sha: string; checks: "PASSED" | "FAILED" | "NOT_RUN"; review: "APPROVED" | "CHANGES_REQUESTED"; diffHash: string } };

export async function dispatchCapabilityJob(
  deps: {
    rt: Runtime;
    userId: string;
    sessionId: string;
    composers?: CapabilityComposers;
    driveTokenProvider?: DriveTokenProvider | null;
  },
  input: unknown,
  signal: AbortSignal,
): Promise<CapabilityDispatchResult> {
  const req = job.parse(input);
  if (req.owner !== deps.userId) throw Error("CAPABILITY_OWNER_MISMATCH");
  const composers = deps.composers ?? defaultComposers;
  const { rt } = deps;
  if (req.kind === "image") {
    const slot = composers.image(rt);
    if (!slot) throw Error("IMAGE_DISABLED");
    const bytes = await renderImage(req, slot, signal);
    const estimatedMicrousd=slot.estimatedCostMicrousd?.(req.operation);
    return { kind: "image", bytes, ...(estimatedMicrousd!==undefined?{estimatedMicrousd}:{}) };
  }
  if (req.kind === "runner") {
    // Only trusted internal callers can explicitly inject a runner here.
    const adapter = deps.composers?.runner(rt);
    if (!adapter) throw Error("RUNNER_DISABLED");
    const value = await prepareCodeReview(req, adapter, signal);
    return { kind: "runner", value };
  }
  if (!rt.authPool) throw Error("DRIVE_DISABLED");
  const provider = deps.driveTokenProvider !== undefined
    ? deps.driveTokenProvider
    : buildDriveTokenProvider(rt, deps.sessionId, deps.userId);
  const port = composers.drive(rt.authPool, provider);
  if (!port) throw Error("DRIVE_DISABLED");
  const value = await deliverArtifact(rt.authPool, deps.userId, req, port, signal);
  return { kind: "drive", value };
}
