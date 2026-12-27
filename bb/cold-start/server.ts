// A message to a chat whose prompt cache is gone waits for a yes: the queued row shows
// the price, "Send now" sends it, removing the row costs nothing.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { coldFacts, EVENT_TYPES, reasonText, type Row } from "./cold.ts";

const RECHECK_MS = 30_000;

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    minTokens: { type: "string", label: "Ask from this many tokens", default: "50000" },
    language: { type: "select", label: "Language of the question", options: ["en", "ru"], default: "en" },
  });

  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const byPerson = ctx.initiator === "user" && !ctx.originPluginId;
    const scheduled = ctx.queuedMessages.some((message) => message.sendAt != null);
    // Commands such as /clear and /warm-handoff are the way out of a cold chat.
    const command = ctx.input.text.trimStart().startsWith("/");
    if (!byPerson || scheduled || command || ctx.attempt !== "start-turn" || ctx.thread.providerId !== "claude-code") {
      return { action: "proceed" };
    }
    try {
      const { minTokens, language } = await settings.get();
      const pages = await Promise.all(
        EVENT_TYPES.map((type) =>
          bb.sdk.threads.events.list({ threadId: ctx.thread.id, types: [type], order: "desc", limit: 1 }),
        ),
      );
      const facts = coldFacts(pages.flat() as unknown as Row[], Date.now(), Number(minTokens) || 50_000);
      if (!facts) return { action: "proceed" };
      // Asked again on every recheck; one line in the log is enough.
      const waiting = ctx.queuedMessages.some(
        ({ waitingOn }) => waitingOn?.kind === "plugin" && waitingOn.pluginId === bb.pluginId,
      );
      if (!waiting) bb.log.info(`asked: ${ctx.thread.id}, ${facts.tokens} tokens, idle ${Math.round(facts.idleMs / 60_000)} min`);
      // After /clear the recheck finds nothing to pay for and lets the message go.
      return { action: "wait", reason: reasonText(facts, language), recheckAt: Date.now() + RECHECK_MS };
    } catch (error) {
      // A fault here must never hold back a message.
      bb.log.warn(`check failed, message sent: ${String(error)}`);
      return { action: "proceed" };
    }
  });
}
