import {handleHostedEvent} from "../../src/server/queue/hosted-queue.js";
import {readNativeChatWake} from "../../src/server/queue/native-chat-transport.js";

// Netlify acknowledges scheduling before running this handler. Authentication
// here protects execution, not the platform-level 202 acknowledgement.
export const config = { background: true };

export default async function aionChatBackground(req: Request) {
  const wake = await readNativeChatWake(req, process.env);
  if (!wake) return;
  try {
    const outcome = await handleHostedEvent("aion.chat.wake.v1", wake, process.env, "native");
    console.info("aion.chat.background.outcome", outcome);
  } catch {
    // Leave uncertain work for the same durable receipt reconciliation.
    // Never throw to ask the transport to replay a possibly started step.
    console.warn("AION_CHAT_BACKGROUND_FAILED");
  }
}
