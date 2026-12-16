import {describe,expect,it} from "vitest";
import {chatScrollAfterUpdate,isChatNearBottom} from "../../src/features/chat/chat-scroll-policy.js";
describe("chat scroll policy",()=>{
  const base={following:false,scrollHeight:1500,scrollTop:320,prepended:false,anchorDelta:null};
  it("follows the tail only while the user is near the bottom",()=>{
    expect(isChatNearBottom(1000,1500,480)).toBe(true);
    expect(isChatNearBottom(320,1500,480)).toBe(false);
    expect(chatScrollAfterUpdate({...base,following:true})).toBe(1500);
    expect(chatScrollAfterUpdate(base)).toBeNull();
  });
  it("keeps the same visible anchor after older messages are inserted, even if new text arrived below",()=>{
    expect(chatScrollAfterUpdate({...base,prepended:true,anchorDelta:105})).toBe(425);
    expect(chatScrollAfterUpdate({...base,prepended:true})).toBeNull();
  });
});
