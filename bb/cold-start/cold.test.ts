import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { coldFacts, lastCacheRead, reasonText, sessionOf, shareOf, type Row } from "./cold.ts";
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

test("a chat kept warm by warm-handoff is not cold until that request's hour is over too", () => {
  const spend = (ago: number, read: number, written: number) =>
    JSON.stringify({ timestamp: new Date(NOW - ago).toISOString(), message: { usage: { cache_read_input_tokens: read, cache_creation_input_tokens: written } } });
  const rows = [size(171_000, 90 * MIN), request(90 * MIN)];
  assert.equal(coldFacts(rows, NOW, 50_000, lastCacheRead(`${spend(36 * MIN, 171_000, 300)}\n`)), null);
  assert.equal(coldFacts([size(171_000, 200 * MIN), request(200 * MIN)], NOW, 50_000, lastCacheRead(spend(70 * MIN, 171_000, 300)))?.idleMs, 70 * MIN);
  // A request that missed the cache, and a broken line, warm nothing.
  assert.ok(coldFacts(rows, NOW, 50_000, lastCacheRead(`${spend(36 * MIN, 0, 171_000)}\n{cut`)));
  assert.equal(sessionOf([{ ...request(0), data: { providerThreadId: "ab-1" } }]), "ab-1");
  assert.equal(sessionOf([{ ...request(0), data: { providerThreadId: "../x" } }]), null);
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

test("the text names the share of the limit where it was measured", () => {
  const rates = JSON.stringify({ window: "d7", percent_per_mtok: { "claude-opus-5-6": { cw1h: 0.25 } } });
  const sized = { ...size(0, 90 * MIN), data: { contextWindowUsage: { snapshot: { usedTokens: 200_000, model: "claude-opus-5-6[1m]" } } } };
  const facts = coldFacts([sized, request(90 * MIN)], NOW, 50_000)!;
  assert.match(reasonText(facts, "ru", shareOf(rates, facts.model, facts.tokens)), /200 тыс\. токенов, это около 0,050% недельного лимита\. Send now/);
  assert.match(reasonText(facts, "en", shareOf(rates.replace("d7", "h5"), facts.model, facts.tokens)), /about 0\.050% of the 5-hour limit/);
  for (const share of [shareOf("", facts.model, 1), shareOf(rates, undefined, 200_000), shareOf(rates, "other", 200_000)]) assert.equal(share, null);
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

async function fresh(idleMin: number, thread: object = {}) {
  const cleared: string[] = [];
  const at = Date.now() - idleMin * MIN;
  const rows: Record<string, Row> = {};
  for (const row of [size(171_000, 0), request(0)]) {
    rows[row.type] = { ...row, createdAt: at, data: { ...row.data, providerThreadId: "no-such-session" } };
  }
  const { bb, harness } = createFakePluginHost({
    pluginId: "cold-start",
    sdk: { threads: {
      get: async () => ({ id: "thr_x", providerId: "claude-code", status: "idle", ...thread }),
      clearContext: async ({ threadId }: any) => { cleared.push(threadId); },
      events: { list: async ({ types }: any) => (rows[types[0]] ? [rows[types[0]]] : []) },
    } } as any,
  });
  const spied = new Proxy(bb, { get: (target: any, key) => (key === "experimental_hooks" ? { on: () => {} } : target[key]) });
  try {
    await plugin(spied);
    return { ...(await harness.runCli(["fresh", "thr_x"])), cleared };
  } finally {
    await harness.lifecycle.dispose();
  }
}

test("fresh clears a cold idle chat and says where the old conversation is", async () => {
  const cold = await fresh(90);
  assert.deepEqual(cold.cleared, ["thr_x"]);
  assert.match(cold.stdout ?? "", /^Add: .*bb thread log thr_x/);
});

test("fresh leaves a warm, a working and a foreign chat alone", async () => {
  for (const run of [await fresh(10), await fresh(90, { status: "active" }), await fresh(90, { providerId: "codex" })]) {
    assert.deepEqual(run.cleared, []);
    assert.match(run.stdout ?? "", /^Ready/);
  }
});
