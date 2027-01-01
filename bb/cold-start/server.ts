// A message to a chat whose prompt cache is gone waits for a yes: the queued row shows
// the price, "Send now" sends it, removing the row costs nothing.
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { coldFacts, EVENT_TYPES, lastCacheRead, reasonText, sessionOf, shareOf, type Row } from "./cold.ts";

const RECHECK_MS = 30_000;

const CLAUDE = join(homedir(), ".claude");

/** warm-handoff gave up warming this chat, but its background work still runs: a clear would cut it off. */
async function workStillRuns(session: string): Promise<boolean> {
  const trace = await readFile(join(CLAUDE, "state/warm-handoff/trace.jsonl"), "utf8").catch(() => "");
  const last = trace.split("\n").filter((line) => line.includes(session)).at(-1) ?? "";
  return /context kept|cache kept warm|cache left to go cold/.test(last);
}

/** warm-handoff keeps a chat warm while its background work runs. */
async function keptWarmAt(rows: Row[]): Promise<number> {
  const session = sessionOf(rows);
  if (!session) return 0;
  const file = join(CLAUDE, "state/warm-handoff", `${session}.jsonl`);
  return lastCacheRead(await readFile(file, "utf8").catch(() => ""));
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    minTokens: { type: "string", label: "Ask from this many tokens", default: "50000" },
    language: { type: "select", label: "Language of the question", options: ["en", "ru"], default: "en" },
  });

  async function coldness(threadId: string, from?: string) {
    const minTokens = from ?? (await settings.get()).minTokens;
    const pages = await Promise.all(
      EVENT_TYPES.map((type) => bb.sdk.threads.events.list({ threadId, types: [type], order: "desc", limit: 1 })),
    );
    const rows = pages.flat() as unknown as Row[];
    return { rows, facts: coldFacts(rows, Date.now(), Number(minTokens) || 50_000, await keptWarmAt(rows)) };
  }

  bb.cli.register(
    defineCli({
      name: "cold-start",
      summary: "Get a thread ready for a message without paying for a cold chat",
      commands: {
        fresh: cliCommand({
          summary: "Clear a cold, idle chat before a message; print the line that tells its agent where the old conversation is",
          positionals: [{ name: "thread", description: "Thread id", required: true }],
          options: { "min-tokens": { type: "string", description: "Count the chat as large from this many tokens, for this call only" } },
          async run({ positionals: { thread: threadId }, options }) {
            const thread = await bb.sdk.threads.get({ threadId });
            const { rows, facts } = await coldness(threadId, options["min-tokens"]);
            if (thread.providerId !== "claude-code" || !facts) return { exitCode: 0, stdout: "Ready: send the message as it is." };
            const session = sessionOf(rows);
            if (thread.status !== "idle" || (session && (await workStillRuns(session)))) {
              return { exitCode: 0, stdout: "Ready: the chat is cold, but it is at work and stays as it is." };
            }
            await bb.sdk.threads.clearContext({ threadId });
            bb.log.info(`cleared before a message: ${threadId}, ${facts.tokens} tokens, idle ${Math.round(facts.idleMs / 60_000)} min`);
            const note = session ? join(CLAUDE, "handoffs", `warm-${session}.md`) : "";
            const source = note && existsSync(note) ? `the handoff note ${note}, and ` : "";
            return {
              exitCode: 0,
              stdout: `Add: This thread starts from a clean context. What was said here before: ${source}\`bb thread log ${threadId}\` (long: read its end first, and only what this request needs).`,
            };
          },
        }),
      },
    }),
  );

  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const byPerson = ctx.initiator === "user" && !ctx.originPluginId;
    const scheduled = ctx.queuedMessages.some((message) => message.sendAt != null);
    // Commands such as /clear and /warm-handoff are the way out of a cold chat.
    const command = ctx.input.text.trimStart().startsWith("/");
    if (!byPerson || scheduled || command || ctx.attempt !== "start-turn" || ctx.thread.providerId !== "claude-code") {
      return { action: "proceed" };
    }
    try {
      const { language } = await settings.get();
      const { facts } = await coldness(ctx.thread.id);
      if (!facts) return { action: "proceed" };
      // Asked again on every recheck; one line in the log is enough.
      const waiting = ctx.queuedMessages.some(
        ({ waitingOn }) => waitingOn?.kind === "plugin" && waitingOn.pluginId === bb.pluginId,
      );
      if (!waiting) bb.log.info(`asked: ${ctx.thread.id}, ${facts.tokens} tokens, idle ${Math.round(facts.idleMs / 60_000)} min`);
      // After /clear the recheck finds nothing to pay for and lets the message go.
      const rates = await readFile(join(CLAUDE, "state/limit-watch/percent.json"), "utf8").catch(() => "");
      return { action: "wait", reason: reasonText(facts, language, shareOf(rates, facts.model, facts.tokens)), recheckAt: Date.now() + RECHECK_MS };
    } catch (error) {
      // A fault here must never hold back a message.
      bb.log.warn(`check failed, message sent: ${String(error)}`);
      return { action: "proceed" };
    }
  });
}
