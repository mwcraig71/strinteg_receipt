import { createGatewayFetch, everyApp, listMembers, providerBaseUrl, type EveryAppUser } from "@every-app/sdk/server";
import { handle } from "./app.ts";
import { handleEmail } from "./inbound.ts";
import { handleMessage } from "./queue.ts";
import type { Claude } from "./reader.ts";

/** Posts to the Messages API through the Gateway's Anthropic provider; the Gateway adds the key.
 *  Null only in local dev with no ANTHROPIC_API_KEY in .dev.vars: reads then return a canned example. */
function claudeFor(env: ReceiptsEnv, background: boolean): Claude | null {
  const f = createGatewayFetch({ env, optional: true, ...(background ? { for: { background: true } } : {}) });
  if (!f) return null;
  return (body) => f(`${providerBaseUrl("anthropic")}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
}

// Display names from the Gateway's member list, cached per Worker isolate.
const NAME_CACHE_MS = 10 * 60e3;
let names: { at: number; byId: Map<string, string> } = { at: 0, byId: new Map() };
async function nameFor(user: EveryAppUser, env: ReceiptsEnv): Promise<string | null> {
  if (Date.now() - names.at > NAME_CACHE_MS || !names.byId.has(user.id)) {
    try {
      const { members } = await listMembers({ env });
      names = { at: Date.now(), byId: new Map(members.map((m) => [m.id, (m.name || "").trim()])) };
    } catch (err) {
      console.warn("listMembers failed:", (err as Error).message);
    }
  }
  return names.byId.get(user.id) || null;
}

// everyApp() verifies the Gateway's signed identity before any route runs.
const app = everyApp<ReceiptsEnv>(async (request, env, _ctx, user) =>
  handle(request, env, user, { claude: () => claudeFor(env, false), nameFor: (u) => nameFor(u, env) }),
);

export default {
  ...app,
  // Reads run here, a few at a time, with no person behind them: Gateway calls say so.
  async queue(batch: MessageBatch<{ id: string }>, env: ReceiptsEnv) {
    for (const msg of batch.messages) {
      const retryIn = await handleMessage(env, claudeFor(env, true), msg.body.id);
      if (retryIn) msg.retry({ delaySeconds: retryIn }); else msg.ack();
    }
  },
  // Email Routing delivers receipts+<code>@… here. Anyone can send mail, so it's untrusted input.
  async email(message: ForwardableEmailMessage, env: ReceiptsEnv) {
    try {
      await handleEmail(env, { from: message.from, to: message.to, raw: message.raw });
    } catch (err) {
      console.error("inbound", err);
      message.setReject("The receipt app couldn't take this message. Try again later.");
    }
  },
};
