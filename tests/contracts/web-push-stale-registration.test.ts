import { expect,it,vi } from "vitest";
import { createHash,generateKeyPairSync } from "node:crypto";
import type { AuthPool } from "../../src/server/auth/identity.js";
import { configuredWebPush,drainWebPush,sweepWebPush } from "../../src/server/notifications/web-push.js";

it("revokes only the exact unreadable web push binding without making any network request", async () => {
  // A sweep requires a real, locally valid VAPID configuration. Generate a
  // disposable key instead of casting an incomplete object to Config.
  const {privateKey}=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const config=configuredWebPush({AION_WEB_PUSH_ENABLED:"1",AION_WEB_PUSH_VAPID_JWK:JSON.stringify(privateKey.export({format:"jwk"})),
    AION_WEB_PUSH_ENDPOINT_KEY:Buffer.alloc(32).toString("base64url"),AION_WEB_PUSH_CONTACT:"mailto:fixture@example.invalid"});
  if(!config)throw Error("FIXTURE_VAPID_CONFIG_INVALID");
  const vapidKeyHash=createHash("sha256").update(config.publicKey).digest("hex");
  const registered={user_id:"owner",device_id:"device",notification_id:"notice",payload_hash:"digest",
    response_ref:JSON.stringify({sessionId:"123e4567-e89b-12d3-a456-426614174000",sealed:"invalid",vapidKeyHash})};
  const query=vi.fn().mockResolvedValueOnce({rows:[registered]}).mockResolvedValueOnce({rows:[]});
  const push=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("must not send"));
  try{
    expect(await sweepWebPush({query} as unknown as AuthPool,"owner",config)).toBe(true);
    expect(query.mock.calls[0]?.[0]).toContain("interval '24 hours'");
    expect(query.mock.calls[0]?.[0]).toContain("AND NOT EXISTS");
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenNthCalledWith(1,expect.stringContaining("d.response_ref::jsonb->>'vapidKeyHash' END)=$5"),
      ["https://accounts.google.com","owner","AION_WEB_PUSH_DEVICE_V1","AION_WEB_PUSH_DELIVERY_V1",vapidKeyHash]);
    expect(query).toHaveBeenNthCalledWith(2,expect.stringContaining("response_ref=$4 AND payload_hash=$5 AND status='ACTIVE'"),
      ["owner","AION_WEB_PUSH_DEVICE_V1","device",registered.response_ref,registered.payload_hash]);
    expect(push).not.toHaveBeenCalled();
  }finally{push.mockRestore();}
});

it("drains a bounded backlog only when the existing maintenance deadline permits it",async()=>{
  const step=vi.fn(async()=>true);
  await drainWebPush(()=>true,step);
  expect(step).toHaveBeenCalledTimes(3);
  step.mockClear();
  await drainWebPush(()=>false,step);
  expect(step).not.toHaveBeenCalled();
  step.mockResolvedValueOnce(false);
  await drainWebPush(()=>true,step);
  expect(step).toHaveBeenCalledTimes(1);
});
