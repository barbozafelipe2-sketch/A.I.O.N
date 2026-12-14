import { expect,it,vi } from "vitest";
import type { AuthPool } from "../../src/server/auth/identity.js";
import { sweepWebPush } from "../../src/server/notifications/web-push.js";

it("revokes only the exact unreadable web push binding without making any network request", async () => {
  const registered={user_id:"owner",device_id:"device",notification_id:"notice",payload_hash:"digest",
    response_ref:JSON.stringify({sessionId:"123e4567-e89b-12d3-a456-426614174000",sealed:"invalid"})};
  const query=vi.fn().mockResolvedValueOnce({rows:[registered]}).mockResolvedValueOnce({rows:[]});
  const push=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("must not send"));
  try{
    const config={key:Buffer.alloc(32)} as Parameters<typeof sweepWebPush>[2];
    await sweepWebPush({query} as unknown as AuthPool,"owner",config);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenNthCalledWith(2,expect.stringContaining("response_ref=$4 AND payload_hash=$5 AND status='ACTIVE'"),
      ["owner","AION_WEB_PUSH_DEVICE_V1","device",registered.response_ref,registered.payload_hash]);
    expect(push).not.toHaveBeenCalled();
  }finally{push.mockRestore();}
});
