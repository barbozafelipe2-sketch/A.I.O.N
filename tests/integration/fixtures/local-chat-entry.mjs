import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { LocalChat } from "../../../src/features/chat/LocalChat.js";

const host = globalThis.document.getElementById("root");
if (!host) throw new Error("missing fixture root");

const transport = {
  async read(signal) {
    const res = await fetch("/api/v1/chat/messages", { signal });
    if (!res.ok) throw new Error("history unavailable");
    const data = await res.json();
    return { ...data, messages: data.messages.map(row => ({
      ...row, text: row.contentText ?? row.preview ?? "",
    })) };
  },
  async send(message, signal) {
    const res = await fetch("/api/v1/chat/messages", {
      signal, method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (res.status !== 202) throw new Error("unconfirmed");
    const receipt = await res.json();
    if (receipt.status !== "QUEUED" || typeof receipt.messageId !== "string" ||
        typeof receipt.taskId !== "string" || !Number.isSafeInteger(receipt.seq)) throw new Error("invalid receipt");
    return receipt;
  },
};

createRoot(host).render(createElement(LocalChat, { transport }));
