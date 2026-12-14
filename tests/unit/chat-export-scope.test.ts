import { describe, expect, it, vi } from "vitest";
import { chatExport, consumeChatExport } from "../../src/server/artifacts/chat-export.js";
import type { AuthPool } from "../../src/server/auth/identity.js";
import { readChatSegments } from "../../src/server/chat/segments.js";
import { produce, produceChatJsonExport } from "../../src/server/artifacts/delivery.js";
vi.mock("../../src/server/artifacts/delivery.js",()=>({produce:vi.fn(),produceChatJsonExport:vi.fn()}));
vi.mock("../../src/server/artifacts/flags.js",()=>({exportEnabled:()=>true}));
vi.mock("../../src/server/chat/segments.js",()=>({readChatSegments:vi.fn()}));
const project="8bb547ca-99cf-4380-97ad-9e2b7c25b30f";
const m={id:"message",task_id:"task",version:4,generation_id:"generation"};
const pool=(query:ReturnType<typeof vi.fn>)=>({query}) as unknown as AuthPool;

describe("chat export project scoping",()=>{
  it("queues and reads only the explicit project and preserves existing account keys",async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[m]}).mockResolvedValue({rows:[]});
    await chatExport(pool(query),"owner",m.id,"pdf",true,project);
    expect(query.mock.calls[0]?.[1]).toEqual(["owner",m.id,project]);
    expect(query.mock.calls[0]?.[0]).toContain("p.status='ACTIVE'");
    expect(JSON.parse(query.mock.calls[1]?.[1][3])).toMatchObject({projectId:project});
    expect(query.mock.calls[2]?.[1]).toEqual(["owner","F07:owner:"+project+":message:4:pdf","task",project]);
    query.mockReset().mockResolvedValueOnce({rows:[m]}).mockResolvedValue({rows:[]});
    await chatExport(pool(query),"owner",m.id,"pdf",false);
    expect(query.mock.calls[1]?.[1]).toEqual(["owner","F07:owner:message:4:pdf","task",null]);
  });
  it("does not enqueue when the message lookup finds no match in the requested scope",async()=>{
    const query=vi.fn().mockResolvedValue({rows:[]});
    expect(await chatExport(pool(query),"owner",m.id,"pdf",true,project)).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });
  it("retains project scope from queue through segment read and artifact creation",async()=>{
    vi.mocked(readChatSegments).mockResolvedValueOnce({kind:"PAGE",status:"COMPLETE",after:1,hasMore:false,generationId:m.generation_id,segments:[{segmentNo:1,text:"texto",sha256:"fixture",bytes:5}]});
    const query=vi.fn()
      .mockResolvedValueOnce({rows:[{id:"outbox",user_id:"owner",aggregate_id:"artifact",delivery_count:1,payload:{message:m.id,kind:"pdf",version:m.version,generation:m.generation_id,projectId:project}}]})
      .mockResolvedValueOnce({rows:[m]}).mockResolvedValueOnce({rows:[m]}).mockResolvedValueOnce({rows:[]});
    await consumeChatExport(pool(query),"subject");
    expect(readChatSegments).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({projectId:project}));
    expect(produce).toHaveBeenCalledWith(expect.anything(),"owner",expect.objectContaining({taskRef:m.task_id,value:["texto"]}),project);
    expect(query.mock.calls[2]?.[1]).toEqual(["owner",m.id,project,m.version,m.generation_id]);
  });
  it("routes an intact long JSON export through the verified project renderer",async()=>{
    const text="ação".repeat(9000);
    vi.mocked(readChatSegments).mockResolvedValueOnce({kind:"PAGE",status:"COMPLETE",after:1,hasMore:false,generationId:m.generation_id,segments:[{segmentNo:1,text,sha256:"fixture",bytes:Buffer.byteLength(text)}]});
    const query=vi.fn().mockResolvedValueOnce({rows:[{id:"outbox",user_id:"owner",aggregate_id:"artifact",delivery_count:1,payload:{message:m.id,kind:"json",version:m.version,generation:m.generation_id,projectId:project}}]})
      .mockResolvedValueOnce({rows:[m]}).mockResolvedValueOnce({rows:[m]}).mockResolvedValueOnce({rows:[]});
    await consumeChatExport(pool(query),"subject");
    expect(produceChatJsonExport).toHaveBeenCalledWith(expect.anything(),"owner",expect.objectContaining({taskRef:m.task_id}),{messageId:m.id,text},project);
    expect(query.mock.calls[3]?.[0]).toContain("published_at=now()");
  });
});
