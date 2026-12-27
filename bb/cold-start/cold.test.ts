import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { coldFacts, reasonText, type Row } from "./cold.ts";
import plugin from "./server.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const size = (tokens: number, ago: number): Row => ({
  type: "thread/contextWindowUsage/updated", createdAt: NOW - ago, data: { contextWindowUsage: { snapshot: { usedTokens: tokens } } },
});
const request = (ago: number, ttl?: number): Row => ({
  type: "thread/tokenUsage/updated", createdAt: NOW - ago, data: { tokenUsage: { promptCacheTtlMs: ttl } },
});
const cleared = (ago: number): Row => ({
  type: "system/operation", createdAt: NOW - ago, data: { operation: "context_clear" },
});

test("asks only when the chat is large and past the life of its cache", () => {
  assert.deepEqual(coldFacts([size(171_000, 90 * MIN), request(90 * MIN)], NOW, 50_000), { tokens: 171_000, idleMs: 90 * MIN });
  assert.equal(coldFacts([size(171_000, 59 * MIN), request(59 * MIN)], NOW, 50_000), null);
  assert.equal(coldFacts([size(30_000, 90 * MIN), request(90 * MIN)], NOW, 50_000), null);
  assert.ok(coldFacts([size(171_000, 6 * MIN), request(6 * MIN, 5 * MIN)], NOW, 50_000));
  assert.equal(coldFacts([], NOW, 50_000), null);
});

test("a chat cleared after its last request is not cold, one that worked since is", () => {
  assert.equal(coldFacts([size(171_000, 90 * MIN), request(90 * MIN), cleared(80 * MIN)], NOW, 50_000), null);
  assert.ok(coldFacts([size(171_000, 90 * MIN), request(90 * MIN), cleared(100 * MIN)], NOW, 50_000));
});

test("reads the plain shape of the size too", () => {
  const plain = { ...size(0, 90 * MIN), data: { contextWindowUsage: { usedTokens: 80_000 } } };
  assert.equal(coldFacts([plain, request(90 * MIN)], NOW, 50_000)?.tokens, 80_000);
});

test("the text names the size and the idle time", () => {
  assert.match(reasonText({ tokens: 171_400, idleMs: 130 * MIN }, "ru"), /2 ч 10 мин.*171 тыс/);
  assert.match(reasonText({ tokens: 171_400, idleMs: 3000 * MIN }, "en"), /2 d 2 h.*171k/);
});

async function decide(ctx: object, list?: () => never) {
  const rows: Record<string, Row> = {};
  for (const row of [size(171_000, 0), request(0)]) rows[row.type] = { ...row, createdAt: Date.now() - 90 * MIN };
  const { bb, harness } = createFakePluginHost({
    pluginId: "cold-start",
    sdk: { threads: { events: { list: list ?? (async ({ types }: any) => (rows[types[0]] ? [rows[types[0]]] : [])) } } } as any,
  });
  let handler: any;
  const spied = new Proxy(bb, {
    get: (target: any, key) =>
      key === "experimental_hooks" ? { on: (_: string, h: unknown) => { handler = h; } } : target[key],
  });
  try {
    await plugin(spied);
    return await handler({
      initiator: "user", originPluginId: null, attempt: "start-turn", queuedMessages: [],
      input: { text: "привет" }, thread: { id: "thr_x", providerId: "claude-code" }, ...ctx,
    });
  } finally {
    await harness.lifecycle.dispose();
  }
}

test("a person's message to a cold chat waits, everything else goes", async () => {
  assert.equal((await decide({})).action, "wait");
  assert.equal((await decide({ queuedMessages: [{ sendAt: null }] })).action, "wait");
  for (const ctx of [
    { initiator: "agent" }, { initiator: "system" }, { originPluginId: "super-agent" }, { attempt: "join-turn" },
    { queuedMessages: [{ sendAt: 1 }] }, { input: { text: "/clear" } }, { thread: { id: "t", providerId: "codex" } },
  ]) assert.equal((await decide(ctx)).action, "proceed", JSON.stringify(ctx));
});

test("a fault in the check never holds a message", async () => {
  assert.equal((await decide({}, () => { throw new Error("no"); })).action, "proceed");
});
