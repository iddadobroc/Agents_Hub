import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { createApp } from "../src/app.js";

let db: Db;
let hub: Hub;
let app: ReturnType<typeof createApp>;
const posted: string[] = [];

beforeAll(async () => {
  db = await openDb({ dir: "memory://" });
  hub = new Hub(db, { async postComment(_t, body) { posted.push(body); return "c1"; } });
  app = createApp({ hub, baseUrl: "http://localhost:8787" });
});
afterAll(async () => { await db.close(); });

async function connect(token: string) {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost:8787/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r: any = await c.callTool({ name, arguments: args });
  return { ...JSON.parse(r.content[0].text), _isError: r.isError };
};

describe("MCP end to end", () => {
  it("rejects missing or wrong tokens", async () => {
    const res = await app.fetch(new Request("http://localhost:8787/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(401);
  });

  it("refuses non-local hosts", async () => {
    const res = await app.fetch(new Request("http://evil.example/", {}));
    expect(res.status).toBe(403);
  });

  it("coordinates two workers and an orchestrator", async () => {
    const claude = await connect((await hub.createAgent({ name: "claude-worker" })).token!);
    const grok = await connect((await hub.createAgent({ name: "grok-worker" })).token!);
    const orch = await connect((await hub.createAgent({ name: "claude-orchestrator", role: "orchestrator" })).token!);

    const workerTools = (await claude.listTools()).tools.map((t) => t.name);
    expect(workerTools).toContain("claim");
    expect(workerTools).not.toContain("fleet_status");
    expect((await orch.listTools()).tools.map((t) => t.name)).toContain("fleet_status");

    const c1 = await call(claude, "claim", { entity_keys: ["dealroom:company:acme"], ticket: "BOT-1" });
    expect(c1.granted).toHaveLength(1);
    const c2 = await call(grok, "claim", { entity_keys: ["dealroom:company:acme", "dealroom:company:beta"], ticket: "BOT-1" });
    expect(c2.conflicts[0].held_by).toBe("claude-worker");
    expect(c2.granted.map((g: any) => g.entity_key)).toEqual(["dealroom:company:beta"]);

    await call(claude, "remember", { scope: "BOT-1", key: "acme-domain", value: "acme.io belongs to Acme Ltd (UK), not Acme Inc", kind: "warning" });
    const done = await call(claude, "post_update", { ticket: "BOT-1", type: "done", body: "Acme founders added", entity_keys: ["dealroom:company:acme"], items_done: 1 });
    expect(done.released).toEqual(["dealroom:company:acme"]);
    await call(claude, "report_usage", { total_tokens: 40000, items_done: 1, ticket: "BOT-1" });

    const dir = await call(orch, "issue_directive", { ticket: "BOT-1", to_agent: "grok-worker", kind: "correction", text: "Re-check founders' dates against Companies House." });
    // grok-worker has a hub token: it reads directives through MCP, so nothing is posted to Linear.
    expect(dir.delivery).toBe("hub");
    expect(dir.linear_posted).toBe(false);
    expect(posted).toEqual([]);

    const brief = await call(grok, "get_briefing", { ticket: "BOT-1" });
    expect(brief.ticket_memory[0].kind).toBe("warning");
    expect(brief.open_directives_for_you[0].id).toBe(dir.id);
    expect(brief.other_agents_active_last_6h).toContain("claude-worker");
    expect((await call(grok, "ack_directive", { id: dir.id })).acked).toBe(true);

    const fleet = await call(orch, "fleet_status", {});
    const cw = fleet.agents.find((a: any) => a.name === "claude-worker");
    expect(cw.tokens_today).toBe(40000);
    expect(cw.tokens_per_item).toBe(40000);

    const paused = await call(orch, "set_agent", { agent: "grok-worker", status: "paused", reason: "test" });
    expect(paused.agent.status).toBe("paused");
    const blocked = await call(await connect((await hub.rotateToken((await hub.agentByName("grok-worker"))!.id))), "claim", { entity_keys: ["x:1"] });
    expect(blocked._isError).toBe(true);

    const rev = await call(orch, "record_review", {
      summary: "1 sample, correct.", samples: [{ agent: "claude-worker", ticket: "BOT-1", entity: "dealroom:company:acme", verdict: "correct" }], tokens_used: 12000,
    });
    expect(rev.review_id).toBeGreaterThan(0);

    const page = await app.fetch(new Request("http://localhost:8787/overview"));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("claude-worker");
    for (const p of ["/", "/tickets", "/tickets/BOT-1", "/claims", "/usage", "/directives", "/reviews", "/memory", "/agents"]) {
      const r = await app.fetch(new Request("http://localhost:8787" + p));
      expect(r.status, p).toBe(200);
    }
  });
});
