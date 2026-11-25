import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";

let db: Db;
let hub: Hub;
const posted: { ticket: string; body: string }[] = [];

beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  posted.length = 0;
  hub = new Hub(db, { async postComment(ticket, body) { posted.push({ ticket, body }); return "c_" + posted.length; } });
});
afterEach(async () => { await db.close(); });

describe("agents", () => {
  it("creates an agent with a token and resolves it", async () => {
    const { agent, token } = await hub.createAgent({ name: "claude-test" });
    expect(agent.kind).toBe("claude");
    expect(token).toMatch(/^ahub_/);
    const found = await hub.agentByToken(token!);
    expect(found?.id).toBe(agent.id);
    expect(await hub.agentByToken("ahub_wrong")).toBeNull();
  });

  it("auto-registers Linear-only bots without a token", async () => {
    const a = await hub.ensureAgent("grok-davide-founders-2");
    expect(a.kind).toBe("grok");
    const again = await hub.ensureAgent("GROK-davide-founders-2");
    expect(again.id).toBe(a.id);
  });
});

describe("claims", () => {
  it("grants, renews, and reports conflicts per entity", async () => {
    const a = (await hub.createAgent({ name: "grok-a" })).agent;
    const b = (await hub.createAgent({ name: "claude-b" })).agent;

    const r1 = await hub.claim(a, ["dealroom:company:1", "Dealroom:Company:2"], { ticket: "bot-1" });
    expect(r1.granted.map((g) => g.entity_key)).toEqual(["dealroom:company:1", "dealroom:company:2"]);
    expect(r1.conflicts).toEqual([]);

    const r2 = await hub.claim(b, ["dealroom:company:2", "dealroom:company:3"], { ticket: "BOT-2" });
    expect(r2.granted.map((g) => g.entity_key)).toEqual(["dealroom:company:3"]);
    expect(r2.conflicts).toHaveLength(1);
    expect(r2.conflicts[0]).toMatchObject({ entity_key: "dealroom:company:2", held_by: "grok-a", ticket: "BOT-1" });

    const r3 = await hub.claim(a, ["dealroom:company:1"]);
    expect(r3.granted[0].renewed).toBe(true);

    const conflicts = await hub.feed({ types: ["conflict"] });
    expect(conflicts).toHaveLength(1);
  });

  it("frees a claim after release and after expiry", async () => {
    const a = (await hub.createAgent({ name: "grok-a" })).agent;
    const b = (await hub.createAgent({ name: "grok-b" })).agent;
    await hub.claim(a, ["x:1", "x:2"]);
    expect(await hub.release(a, ["x:1"])).toEqual(["x:1"]);
    expect((await hub.claim(b, ["x:1"])).granted).toHaveLength(1);

    await db.query(`UPDATE claims SET expires_at = now() - interval '1 minute' WHERE entity_key = 'x:2'`);
    const r = await hub.claim(b, ["x:2"]);
    expect(r.granted).toHaveLength(1);
    expect(r.conflicts).toHaveLength(0);
  });
});

describe("usage & budgets", () => {
  it("throttles an agent over budget and posts a directive to its ticket", async () => {
    // A Linear-only bot (no hub token) that is working on BOT-9: the budget directive is posted on that ticket.
    const a = (await hub.createAgent({ name: "grok-a", daily_token_budget: 1000, withToken: false })).agent;
    await hub.addEvent({ agentId: a.id, ticket: "BOT-9", type: "checkpoint", body: "5/34 done" });
    const now = new Date();
    await hub.recordUsage({ agentId: a.id, periodStart: new Date(now.getTime() - 3600e3), periodEnd: now, input: 600, output: 200, source: "self_report", sourceRef: "r1" });
    expect((await hub.agentById(a.id))!.status).toBe("active");

    await hub.recordUsage({ agentId: a.id, periodStart: now, periodEnd: now, input: 300, output: 100, source: "self_report", sourceRef: "r2" });
    expect((await hub.agentById(a.id))!.status).toBe("throttled");
    expect(posted).toHaveLength(1);
    expect(posted[0].ticket).toBe("BOT-9");
    expect(posted[0].body).toContain("HUB DIRECTIVE");

    const dirs = await hub.openDirectives(a);
    expect(dirs[0].kind).toBe("budget");
    expect(await hub.ackDirective(a, dirs[0].id)).toBe(true);
  });

  it("dedupes usage reports by source_ref and links external actors later", async () => {
    const now = new Date();
    await hub.recordUsage({ agentId: null, externalActor: "anthropic:user:bot@x.co", periodStart: now, periodEnd: now, total: 50, source: "anthropic_admin", sourceRef: "k1" });
    await hub.recordUsage({ agentId: null, externalActor: "anthropic:user:bot@x.co", periodStart: now, periodEnd: now, total: 70, source: "anthropic_admin", sourceRef: "k1" });
    const a = (await hub.createAgent({ name: "claude-x" })).agent;
    await hub.linkExternalId(a.id, "anthropic:user:bot@x.co");
    expect(await hub.tokensToday(a.id)).toBe(70);
    expect((await hub.agentByExternalId("anthropic:user:bot@x.co"))?.id).toBe(a.id);
  });
});

describe("memory & briefing", () => {
  it("returns ticket memory, claims, directives and other agents in one briefing", async () => {
    const a = (await hub.createAgent({ name: "grok-a" })).agent;
    const b = (await hub.createAgent({ name: "claude-b" })).agent;
    await hub.remember(b, "bot-5", "trap", "Two companies share the domain acme.io");
    await hub.remember(b, "global", "rule", "Never merge entities");
    await hub.claim(b, ["dealroom:company:7"], { ticket: "BOT-5" });
    await hub.issueDirective({ from: b, toAgentId: a.id, ticket: "BOT-5", text: "Use the founder's own LinkedIn", kind: "correction" });

    const br = await hub.briefing(a, "BOT-5");
    expect(br.ticket_memory[0].value).toContain("acme.io");
    expect(br.global_memory[0].key).toBe("rule");
    expect(br.active_claims_on_ticket[0].agent).toBe("claude-b");
    expect(br.open_directives_for_you).toHaveLength(1);
    expect(br.other_agents_active_last_6h).toContain("claude-b");
  });

  it("produces a fleet status with tokens per item", async () => {
    const a = (await hub.createAgent({ name: "grok-a" })).agent;
    const now = new Date();
    await hub.recordUsage({ agentId: a.id, periodStart: now, periodEnd: now, total: 10000, itemsDone: 4, source: "self_report" });
    const fs = await hub.fleetStatus();
    const row = fs.agents.find((x: any) => x.name === "grok-a");
    expect(row.tokens_per_item).toBe(2500);
  });
});
