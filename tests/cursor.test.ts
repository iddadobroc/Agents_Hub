import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { Chat } from "../src/chat/chat.js";
import { CursorBridge, type CursorBot } from "../src/cursor/bridge.js";

const A1 = "owner@example.com";
const NEON: CursorBot = {
  id: "cursor-owner-neon", label: "Neon", display: "Neon Bot", model: "gemini-4-neon", params: { reasoning_effort: "high" },
  usageModel: "gemini-4-neon-high", protocolTicket: "DEV-2", account: A1,
};

/** Minimal fake of the Cursor Cloud Agents API. */
function fakeCursor() {
  const agents = new Map<string, any>();
  const runs = new Map<string, any>();
  const calls: { method: string; path: string; body?: any }[] = [];
  let n = 0;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.cursor.com", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method!, path, body });
    let m: RegExpMatchArray | null;
    if (init.method === "GET" && path.startsWith("/v1/agents?")) return reply(200, { items: [...agents.values()] });
    if (init.method === "POST" && path === "/v1/agents") {
      const id = `bc-${++n}`, runId = `run-${n}`;
      const a = { id, name: body.name, status: "ACTIVE", url: `https://cursor.com/agents/${id}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), latestRunId: runId, repos: body.repos };
      agents.set(id, a);
      runs.set(runId, { id: runId, agentId: id, status: "RUNNING", createdAt: a.createdAt, updatedAt: a.updatedAt });
      return reply(201, { agent: a, run: runs.get(runId) });
    }
    if ((m = path.match(/^\/v1\/agents\/([^/]+)\/runs$/)) && init.method === "POST") {
      const a = agents.get(m[1]);
      if (body.delivery === "steer") return reply(202, { delivery: a.status === "ACTIVE" ? "steered" : "queued", runId: a.latestRunId });
      if (a.status === "ACTIVE") return reply(409, { code: "agent_busy" });
      const runId = `run-${++n}`;
      runs.set(runId, { id: runId, agentId: a.id, status: "RUNNING", createdAt: new Date().toISOString() });
      a.status = "ACTIVE"; a.latestRunId = runId; a.updatedAt = new Date().toISOString();
      return reply(201, { run: runs.get(runId) });
    }
    if ((m = path.match(/^\/v1\/agents\/([^/]+)\/runs$/))) return reply(200, { items: [...runs.values()].filter((r) => r.agentId === m![1]) });
    if ((m = path.match(/^\/v1\/agents\/([^/]+)\/runs\/([^/]+)$/))) return reply(200, runs.get(m[2]));
    if ((m = path.match(/^\/v1\/agents\/([^/]+)\/usage$/))) {
      return reply(200, { runs: [...runs.values()].filter((r) => r.agentId === m![1]).map((r) => ({ id: r.id, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 890, cacheWriteTokens: 0, totalTokens: 1000 }, cost: { rawCostCents: 250 } })) });
    }
    if ((m = path.match(/^\/v0\/agents\/([^/]+)\/conversation$/))) return reply(200, { messages: [{ type: "user_message", text: agents.get(m[1])?.prompt ?? "" }] });
    if ((m = path.match(/^\/v1\/agents\/([^/]+)$/))) return agents.has(m[1]) ? reply(200, agents.get(m[1])) : reply(404, { code: "not_found" });
    return reply(404, {});
  }) as unknown as typeof fetch;
  return { agents, runs, calls, fetchImpl };
}

let db: Db, hub: Hub, chat: Chat, api: ReturnType<typeof fakeCursor>, bridge: CursorBridge;
beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  hub = new Hub(db, { async postComment() { return "c1"; } }, { myAccounts: [A1] });
  chat = new Chat(hub);
  api = fakeCursor();
  bridge = new CursorBridge(hub, chat, { apiKey: "k", bots: [NEON], since: new Date(0), fetchImpl: api.fetchImpl, repoUrl: "https://origin.example/repo" });
  await bridge.setup();
  chat.cursor = bridge;
  hub.directiveForward = (to, id, c) => bridge.forwardDirective(to, id, c);
});
afterEach(async () => { await db.close(); });

describe("Cursor bridge", () => {
  it("registers Neon as a chat participant and a hub agent of the account", async () => {
    expect((await chat.channels()).find((c) => c.account === NEON.id)).toMatchObject({ label: "Neon", transport: "cursor" });
    expect(await chat.resolveRecipients(["neon"])).toEqual([NEON.id]);
    expect((await hub.agentByName("cursor-owner-neon@owner"))).toMatchObject({ kind: "cursor", account: A1 });
  });

  it("starts a new agent from Owner's message, steers the next one while it runs, posts the reply and usage", async () => {
    const m1 = (await chat.post({ author: "owner", kind: "human", text: "Start BOT-1 please.", recipients: [NEON.id] }))!;
    expect(m1.deliveries[NEON.id]).toMatchObject({ status: "posted", via: "cursor new agent", agent_id: "bc-1" });
    const create = api.calls.find((c) => c.method === "POST" && c.path === "/v1/agents")!;
    expect(create.body.model).toEqual({ id: "gemini-4-neon", params: [{ id: "reasoning_effort", value: "high" }] });
    expect(create.body.prompt.text).toMatch(/Bot ID `cursor-owner-neon`[\s\S]*DEV-2[\s\S]*HUB CHAT #\d+\*\* · Owner → Neon[\s\S]*Start BOT-1/);
    expect(create.body.repos).toEqual([{ url: "https://origin.example/repo" }]);

    const m2 = (await chat.post({ author: "claude", kind: "claude", text: "Also skip row 3.", recipients: [NEON.id] }))!;
    expect(m2.deliveries[NEON.id]).toMatchObject({ status: "posted", via: "cursor steer", agent_id: "bc-1" });

    // "everyone" messages never reach a Cursor bot.
    const m3 = (await chat.post({ author: "owner", kind: "human", text: "FYI all" }))!;
    expect(m3.deliveries[NEON.id]).toBeUndefined();

    // The run finishes: its reply comes back into the chat as Neon's message, usage lands on Neon.
    const run = api.runs.get("run-1");
    Object.assign(run, { status: "FINISHED", result: "@claude done, 2 parked.", updatedAt: new Date().toISOString() });
    api.agents.get("bc-1").status = "IDLE";
    await bridge.poll();
    const msgs = await chat.list();
    const reply = msgs.find((m) => m.author === NEON.id)!;
    expect(reply).toMatchObject({ author_kind: "grok", source: "cursor", recipients: ["claude"] });
    expect(reply.text).toMatch(/^done, 2 parked\./);
    await bridge.poll(); // once per run
    expect((await chat.list()).filter((m) => m.author === NEON.id)).toHaveLength(1);
    const [u] = await db.query<{ total_tokens: number; cost_usd: string; model: string }>(`SELECT total_tokens::int, cost_usd, model FROM usage WHERE source = 'cursor_api'`);
    expect(u).toMatchObject({ total_tokens: 1000, model: "gemini-4-neon-high" });
    expect(Number(u.cost_usd)).toBe(2.5);

    // Idle and recent: the next message is a follow-up on the same agent, not a new one.
    const m4 = (await chat.post({ author: "owner", kind: "human", text: "Now rows 18-33.", recipients: [NEON.id] }))!;
    expect(m4.deliveries[NEON.id]).toMatchObject({ via: "cursor follow-up", agent_id: "bc-1" });
    expect(api.calls.filter((c) => c.method === "POST" && c.path === "/v1/agents")).toHaveLength(1);
  });

  it("does not let a Grok start a paid agent, and holds messages while Neon is paused", async () => {
    await chat.setChannel({ account: A1, label: "Grok1", ticket: "BOT-1001" });
    const g = (await chat.post({ author: A1, kind: "grok", text: "@neon take BOT-5", recipients: [NEON.id] }))!;
    expect(g.deliveries[NEON.id]).toMatchObject({ status: "failed" });
    expect(api.calls.some((c) => c.path === "/v1/agents" && c.method === "POST")).toBe(false);

    await chat.setDeliver(NEON.id, false);
    const d = (await chat.post({ author: "owner", kind: "human", text: "go", recipients: [NEON.id] }))!;
    expect(d.deliveries[NEON.id]).toMatchObject({ status: "queued", reason: "Neon paused" });
  });

  it("steers a directive into the running agent and attributes agents Owner started by hand", async () => {
    api.agents.set("bc-9", { id: "bc-9", name: "Batch 48", status: "ACTIVE", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), latestRunId: "run-9", prompt: "Neon Bot, start BOT-2" });
    api.runs.set("run-9", { id: "run-9", agentId: "bc-9", status: "RUNNING", createdAt: new Date().toISOString() });
    await bridge.poll();
    const [row] = await db.query<{ bot: string }>(`SELECT bot FROM cursor_agents WHERE agent_id = 'bc-9'`);
    expect(row.bot).toBe(NEON.id);

    const neon = (await hub.agentByName("cursor-owner-neon@owner"))!;
    const r = await hub.issueDirective({ from: null, toAgentId: neon.id, ticket: "BOT-2", text: "Skip row 4.", kind: "correction" });
    expect(r).toMatchObject({ cursor_agent: "bc-9" });
    const steer = api.calls.find((c) => c.path === "/v1/agents/bc-9/runs" && c.body?.delivery === "steer")!;
    expect(steer.body.prompt.text).toMatch(/HUB DIRECTIVE #\d+[\s\S]*Skip row 4/);
  });
});

describe("Cursor plan pools", () => {
  it("counts only product 'cursor' events, at their charged cents", async () => {
    const { poolCents } = await import("../src/cursor/bridge.js");
    expect(poolCents({ model: "grok-bot-default", product: "grok-bot", chargedCents: 500, tokenUsage: { totalCents: 500 } })).toBeNull();
    expect(poolCents({ model: "gemini-4-neon-high", product: "cursor", chargedCents: 7828, tokenUsage: { totalCents: 6225 } })).toBe(7828);
    expect(poolCents({ model: "grok-4.7", tokenUsage: { totalCents: 303 } })).toBe(303);
  });

  it("classifies models, computes % from the pool size, and calibrates from the % Cursor shows", async () => {
    const { poolOf } = await import("../src/cursor/bridge.js");
    expect(poolOf("grok-4.7-high-fast")).toBe("cursor");
    expect(poolOf("composer-2.5")).toBe("cursor");
    expect(poolOf("gemini-4-neon-high")).toBe("other");
    const neon = (await hub.agentByName("cursor-owner-neon@owner"))!;
    await hub.recordUsage({ agentId: neon.id, periodStart: new Date(), periodEnd: new Date(), total: 1000, costUsd: 14.72, model: "gemini-4-neon-high", source: "cursor_api", sourceRef: "cursor-run:r1" });
    const b = new CursorBridge(hub, chat, { apiKey: "k", bots: [NEON], fetchImpl: api.fetchImpl, poolSizes: { other: 147.2 } });
    let s = await b.summary();
    expect(s.pools.find((p) => p.key === "other")).toMatchObject({ cost_usd: 14.72, size_usd: 147.2, pct: 10, bot_cost: { Neon: 14.72 } });
    expect(s.pools.find((p) => p.key === "cursor")).toMatchObject({ pct: null, size_usd: null });
    expect(await b.calibrate("other", 10.4)).toBeCloseTo(141.54, 1);
    s = await b.summary();
    expect(s.pools.find((p) => p.key === "other")!.pct).toBe(10.4);
    expect(await b.calibrate("cursor", 5)).toBeNull(); // no cost yet in that pool
  });

  it("reports an admin key without the read:* scope instead of failing", async () => {
    const f = (async () => new Response(JSON.stringify({ code: "error", message: "Team API key missing required scope: read:*" }), { status: 401 })) as unknown as typeof fetch;
    const b = new CursorBridge(hub, chat, { apiKey: "k", adminKey: "a", bots: [NEON], fetchImpl: f });
    await b.adminPoll();
    const s = await b.summary();
    expect(s.admin).toMatchObject({ ok: false, error: "Team API key missing required scope: read:*" });
    expect(s.source).toBe("cloud_agents");
  });
});
