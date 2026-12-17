import {describe,expect,it} from "vitest";
import {heldReceiptNotice} from "../../src/features/chat/held-receipt-notice.js";
describe("held receipt recovery feedback",()=>{
  it.each(["WORKER_LEASE_ACTIVE","RECEIPT_REVIEW_REQUIRED","DISPATCH_PAUSED","DISABLED","RECOVERY_ERROR","unknown"])(
    "does not imply a resend or a recovered response for %s",outcome=>{
      expect(heldReceiptNotice(outcome)).toMatch(/Nenhuma mensagem foi reenviada/);
      expect(heldReceiptNotice(outcome)).not.toMatch(/foi processado/);
    },
  );
  it("distinguishes checking a settled receipt from a completed reply",()=>{
    expect(heldReceiptNotice("RECEIPT_PROCESSED")).toMatch(/recibo anterior foi processado/);
    expect(heldReceiptNotice("LOCK_FREE")).toMatch(/trava já está livre/);
  });
});
