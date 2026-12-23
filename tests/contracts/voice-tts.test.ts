import {createHash} from "node:crypto";
import {describe, expect, it, vi} from "vitest";
import {createNarrationHttp} from "../../netlify/functions/chat-narration.js";
import {issueCsrfToken} from "../../src/server/auth/session.js";
import {type AuthedRequest} from "../../src/server/http/handler.js";
import {loadNarrationText, narrationParts} from "../../src/server/voice/narration.js";

const scope = {
  userId: "5df9a1d9-1985-45ba-825a-766fefea8546", messageId: "5df9a1d9-1985-45ba-825a-766fefea8547",
  projectId: null, version: 1,
};
const origin = "https://aion.example";
const csrfSecret = "simulated-csrf-secret-only";
const sessionId = "5df9a1d9-1985-45ba-825a-766fefea8548";
const csrf = issueCsrfToken(csrfSecret, sessionId);
const authed = {
  principal: {userId: scope.userId, status: "ACTIVE"},
  session: {id: sessionId},
  rt: {authPool: {}, config: {appOrigin: origin, appEnv: "production", sessionSecret: csrfSecret, ownerGoogleSub: "synthetic-owner"}},
} as unknown as AuthedRequest;
const errorCode = async (response: Response) => (await response.json() as {error: {code: string}}).error.code;
const fakeAudio = () => new Response(new Uint8Array([0x49, 0x44, 0x33]), {headers: {"content-type": "audio/mpeg"}});
const configuredVoice="JBFqnCBsd6RMkjVDRZzb"; // Fixture only; production never substitutes this voice.
function fixture(deployContext = "production") {
  const audio = new Map<string, ArrayBuffer>();
  const claims = new Map<string, number>();
  const owner = vi.fn<typeof import("../../src/server/auth/identity.js").lookupOwner>().mockResolvedValue(
    {id: scope.userId, issuer: "https://accounts.google.com", sub: "synthetic-owner", status: "ACTIVE"});
  const readText = vi.fn<typeof loadNarrationText>().mockResolvedValue({kind: "TEXT", text: "Narração de teste."});
  const request = vi.fn<typeof fetch>().mockImplementation(async () => fakeAudio());
  const apiKey = vi.fn<() => string | undefined>().mockReturnValue("synthetic-provider-credential");
  const save = vi.fn(async (key: string, value: ArrayBuffer) => {audio.set(key, value);});
  const voice=vi.fn<()=>string|undefined>().mockReturnValue(configuredVoice);
  const authenticate=vi.fn<typeof import("../../src/server/http/handler.js").requireSession>().mockResolvedValue({authed});
  const handler = createNarrationHttp(deployContext, {authenticate, owner, readText, request, apiKey,voice,
    getCache: () => ({
      read: async key => audio.get(key) ?? null, save,
      async claim(key, now) {if (claims.has(key)) return false; claims.set(key, now); return true;},
      claimTime: async key => claims.get(key) ?? null, async release(key) {claims.delete(key);},
    }),
  });
  const call = (body: Record<string, unknown> = {}, requestOrigin = origin, presentedCsrf = csrf) => handler(new Request(origin + "/api/v1/chat/narration", {
    method: "POST", headers: {"content-type": "application/json", origin: requestOrigin, "x-csrf-token": presentedCsrf},
    body: JSON.stringify({messageId: scope.messageId, version: scope.version, projectId: scope.projectId, ...body}),
  }));
  return {call, owner, readText, request, apiKey, save,voice,authenticate};
}

describe("narração sob demanda", () => {
  it("gera em Flash, devolve MP3 privado e toca de novo sem chamar o provedor", async () => {
    const f = fixture();
    const first = await f.call();
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(first.headers.get("content-type")).toBe("audio/mpeg");
    f.apiKey.mockReturnValue(undefined);
    const cached = await f.call();
    expect(await cached.arrayBuffer()).toEqual(await first.arrayBuffer());
    expect(f.request).toHaveBeenCalledTimes(1);
    const [url, options] = f.request.mock.calls[0]!;
    expect(String(url)).toContain("/" + configuredVoice + "?");
    expect(JSON.parse(String(options?.body))).toEqual({text: "Narração de teste.", model_id: "eleven_flash_v2_5"});
    expect(f.readText).toHaveBeenCalledTimes(4);
  });

  it("não entrega áudio privado se a sessão ou proprietário for revogado durante a síntese", async()=>{
    const expired=fixture();
    expired.authenticate.mockResolvedValueOnce({authed}).mockResolvedValueOnce({response:new Response(null,{status:401})});
    expect((await expired.call()).status).toBe(401);
    expect(expired.request).toHaveBeenCalledTimes(1);
    const removed=fixture();
    removed.owner.mockResolvedValueOnce({id:scope.userId,issuer:"https://accounts.google.com",sub:"synthetic-owner",status:"ACTIVE"})
      .mockResolvedValueOnce(undefined);
    expect((await removed.call()).status).toBe(403);
    expect(removed.request).toHaveBeenCalledTimes(1);
  });

  it("deduplica cliques concorrentes antes de chamar a ElevenLabs", async () => {
    const f = fixture();
    let finished: (response: Response) => void = () => {};
    f.request.mockImplementationOnce(() => new Promise<Response>(resolve => {finished = resolve;}));
    const first = f.call();
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(1));
    expect((await f.call()).status).toBe(409);
    finished(fakeAudio());
    expect((await first).status).toBe(200);
    expect((await f.call()).status).toBe(200);
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it("não tenta de novo após erro ambíguo do provedor ou da gravação", async () => {
    for (const failSaving of [false, true]) {
      const f = fixture();
      if (failSaving) f.save.mockRejectedValueOnce(new Error("storage unavailable"));
      else f.request.mockRejectedValueOnce(new Error("connection lost"));
      const first = await f.call();
      expect(await errorCode(first)).toBe("NARRATION_UNCERTAIN");
      await f.call();
      expect(f.request).toHaveBeenCalledTimes(1);
    }
  });

  it("permite nova tentativa manual após rejeição explícita, sem retry externo", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(new Response(null, {status: 429}));
    expect(await errorCode(await f.call())).toBe("NARRATION_REJECTED");
    expect(f.request).toHaveBeenCalledTimes(1);
    expect((await f.call()).status).toBe(200);
  });

  it("não cobra em preview, sem chave, projeto inacessível, origem ou CSRF incorretos", async () => {
    const f = fixture();
    expect((await f.call({}, "https://outside.example")).status).toBe(403);
    expect((await f.call({}, origin, "bad")).status).toBe(403);
    expect((await f.call({text: "não aceita texto arbitrário"})).status).toBe(400);
    f.owner.mockResolvedValueOnce(undefined);
    expect((await f.call()).status).toBe(403);
    f.readText.mockResolvedValueOnce({kind: "NOT_FOUND"});
    expect((await f.call()).status).toBe(404);
    f.apiKey.mockReturnValue(undefined);
    expect((await f.call()).status).toBe(503);
    expect(f.request).not.toHaveBeenCalled();
    const preview = fixture("deploy-preview");
    expect((await preview.call()).status).toBe(503);
    expect(preview.request).not.toHaveBeenCalled();
  });

  it("lê só a resposta completa no escopo correto e concatena os segmentos verificados", async () => {
    const text = "A.I.O.N. fala";
    const query = vi.fn()
      .mockResolvedValueOnce({rows: [{version: 1, content_ref: null, content_text: "não usar", generation_id: "generation"}]})
      .mockResolvedValueOnce({rows: [{generation_id: "generation", status: "COMPLETE", segment_no: 1, content_text: text, content_ref: null,
        sha256: createHash("sha256").update(text).digest("hex")}]});
    expect(await loadNarrationText({query}, scope)).toEqual({kind: "TEXT", text: "hey-on fala"});
    expect(query.mock.calls[0]?.[1]).toEqual([scope.userId, scope.messageId, null, 1]);
    expect(query.mock.calls[0]?.[0]).toContain("m.status='COMPLETE'");
    expect(query.mock.calls[0]?.[0]).toContain("p.status='ACTIVE'");
  });

  it("rejeita resposta longa sem truncar e nunca tenta narrar referência privada", async () => {
    const query = vi.fn().mockResolvedValueOnce({rows: [{version: 1, content_ref: null, content_text: "a".repeat(6_001), generation_id: null}]})
      .mockResolvedValueOnce({rows: [{version: 1, content_ref: "private", content_text: null, generation_id: null}]});
    expect(await loadNarrationText({query}, scope)).toEqual({kind: "NARRATION_TOO_LONG"});
    expect(await loadNarrationText({query}, scope)).toEqual({kind: "NARRATION_TEXT_UNAVAILABLE"});
  });
  it("separa respostas longas sem cortar Unicode nem perder texto; limites permanecem finitos",()=>{
    const text=("Palavra 🦉 ").repeat(3000).trim(), parts=narrationParts(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    expect(parts.every(p=>Array.from(p).length<=6000)).toBe(true);
    expect(narrationParts("a".repeat(48001))).toEqual([]);
  });

  it("gera somente a parte solicitada, devolve contagem e reusa o cache",async()=>{
    const f=fixture();
    f.readText.mockResolvedValue({kind:"TEXT",text:"segunda parte",part:2,parts:3});
    expect((await f.call({part:0})).status).toBe(400);
    expect((await f.call({part:11})).status).toBe(400);
    const response=await f.call({part:2});
    expect(response.headers.get("x-aion-narration-part")).toBe("2");
    expect(response.headers.get("x-aion-narration-parts")).toBe("3");
    expect(f.readText).toHaveBeenCalledWith(expect.anything(),{...scope,part:2});
    expect((await f.call({part:2})).status).toBe(200);
    expect(f.request).toHaveBeenCalledTimes(1);
    const text=("a".repeat(6000)+"🦉fim");
    const query=vi.fn().mockResolvedValue({rows:[{version:1,content_ref:null,content_text:text,generation_id:null}]});
    expect(await loadNarrationText({query},{...scope,part:2})).toEqual({kind:"TEXT",text:"🦉fim",part:2,parts:2});
    expect(await loadNarrationText({query},{...scope,part:3})).toEqual({kind:"NARRATION_PART_NOT_FOUND"});
  });

});
