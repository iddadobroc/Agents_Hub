import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { parseComment, findBotId } from "../src/linear/parse.js";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { ingestIssue } from "../src/linear/sync.js";
import type { LinearIssue } from "../src/linear/client.js";

// Real comment heads observed on BOT tickets (bodies shortened).
const REAL = {
  claimBold: "**CLAIM** — Bot ID: grok-owner-founders-2 (Founders Bot 2). Starting UK 2A batch 05 (34 companies) at 11:55 Lisbon.",
  claimTitle: "**Claim — grok-owner-founders-2 (Founders Bot 2)**, 2026-11-19 11:14 Lisbon.\n\nStarting UK 2A batch 02 (34 acquired companies).",
  checkpoint: "CHECKPOINT 2/3 | Bot ID: grok-owner-founders-2 | rows 6–17 of 34 processed\n\n- R6 DivideBuy: ...",
  checkpointPlain: "Checkpoint 1 — grok-owner-founders-2, rows 1–5 done.\n- R1 supponor: ...",
  done: "**DONE — UK Wave 2A batch 02** | Bot ID: grok-owner-founders-2 (Founders Bot 2)\n\nCOUNTS | positions_added=44\n\n- Companies: 34/34 processed.",
};

describe("parseComment: existing Grok formats", () => {
  it("finds the bot id", () => {
    for (const body of Object.values(REAL)) expect(findBotId(body)).toBe("grok-owner-founders-2");
  });

  it("finishes a bot id crossing the 400-character boundary without scanning later mentions", () => {
    const id = "grok-owner-founders";
    for (const prefix of ["", "Bot ID: `"]) {
      const head = " ".repeat(393 - prefix.length) + prefix;
      expect(findBotId(head + id + "`")).toBe(id);
    }
    expect(findBotId(" ".repeat(393) + "grok-protocol.md")).toBeNull();
    expect(findBotId(" ".repeat(400) + id)).toBeNull();
    expect(findBotId(" ".repeat(393) + id + "\nBot ID: grok-other")).toBe(id);
  });

  it("maps CLAIM to a ticket-level claim", () => {
    for (const body of [REAL.claimBold, REAL.claimTitle]) {
      const { actions } = parseComment(body, { ticket: "BOT-3003" });
      expect(actions).toEqual([expect.objectContaining({ type: "claim", agent: "grok-owner-founders-2", entities: ["linear:bot-3003"] })]);
    }
  });

  it("maps checkpoints and DONE (with items count and release)", () => {
    expect(parseComment(REAL.checkpoint, { ticket: "BOT-1" }).actions[0].type).toBe("checkpoint");
    expect(parseComment(REAL.checkpointPlain, { ticket: "BOT-1" }).actions[0].type).toBe("checkpoint");
    const done = parseComment(REAL.done, { ticket: "BOT-1" }).actions;
    expect(done[0]).toMatchObject({ type: "done", items_done: 34 });
    expect(done[1]).toMatchObject({ type: "release", entities: "all" });
  });

  it("never takes a file or document name for a bot id", () => {
    expect(findBotId("Read orchestrator/grok-protocol.md before starting")).toBeNull();
    expect(findBotId("see grok-protocol and grok-chat-setup-account1")).toBeNull();
    expect(findBotId("Protocol updated in grok-protocol.md | Bot ID: grok-owner-founders")).toBe("grok-owner-founders");
  });

  it("never takes a ticket id for a bot id", () => {
    expect(findBotId("**DONE** — parks filed in BOT-3002, see BOT-3004 rules")).toBeNull();
    expect(findBotId("CHECKPOINT 2 | see BOT-3004 | Bot ID: grok-colleague")).toBe("grok-colleague");
    expect(findBotId("Bot ID: BOT-3014")).toBeNull();
    expect(parseComment("**DONE** batch per BOT-3004", { ticket: "BOT-1" }).actions).toEqual([]);
  });

  it("reads markers after a 'Bot ID:' first line and alongside hub blocks (real BOT-3010 comments)", () => {
    const claim = 'Bot ID: grok-owner-founders\n**CLAIM** — Bot ID: grok-owner-founders (account owner-2). Assignee verified.\n\n```hub\n{"type":"claim","entities":["dealroom:company:1207ffd3-e60e-42ce-b0ff-37c64ed73a48"]}\n```';
    const done = 'Bot ID: grok-owner-founders\n**DONE — [TEST] Abiel founders** | Bot ID: grok-owner-founders\n\nCOUNTS: founders 6\n\n```hub\n{"type":"usage","items_done":1}\n```';
    const c = parseComment(claim, { ticket: "BOT-3010" }).actions;
    expect(c.map((a) => a.type)).toEqual(["claim"]); // the entity claim block, no extra ticket-level claim
    const d = parseComment(done, { ticket: "BOT-3010" }).actions;
    expect(d.map((a) => a.type)).toEqual(["usage", "done", "release"]); // block first: indexes stay stable
    expect(d[2]).toMatchObject({ entities: "all" });
    expect((d[1] as any).body).not.toContain("```hub");
  });

  it("ignores ordinary comments and hub directives", () => {
    expect(parseComment("Looks good, thanks", { ticket: "BOT-1" }).actions).toEqual([]);
    expect(parseComment("**HUB DIRECTIVE #3** → `grok-x`\n\ndo X", { ticket: "BOT-1" }).actions).toEqual([]);
  });
});

describe("parseComment: hub blocks", () => {
  it("parses usage, claim and ack blocks, with the agent defaulting to the comment's bot id", () => {
    const body = [
      "Usage | Bot ID: grok-colleague-1",
      "```hub",
      JSON.stringify([
        { type: "usage", total_tokens: 1234567, items_done: 12 },
        { type: "claim", entities: ["dealroom:investor:gmjp"] },
        { type: "ack", directive: 7 },
      ]),
      "```",
    ].join("\n");
    const { actions, errors } = parseComment(body, { ticket: "BOT-3005" });
    expect(errors).toEqual([]);
    expect(actions.map((a) => a.type)).toEqual(["usage", "claim", "ack"]);
    expect(actions.every((a) => a.agent === "grok-colleague-1")).toBe(true);
  });

  it("reports invalid blocks", () => {
    const { errors } = parseComment("```hub\n{not json}\n```", { ticket: "BOT-1", fallbackAgent: "grok-x" });
    expect(errors[0]).toMatch(/Invalid hub block/);
    expect(parseComment('```hub\n{"type":"usage","agent":"grok-x"}\n```', { ticket: "BOT-1" }).errors[0]).toMatch(/token count/);
  });
});

describe("ingestIssue", () => {
  let db: Db;
  let hub: Hub;
  beforeEach(async () => { db = await openDb({ dir: "memory://" }); hub = new Hub(db); });
  afterEach(async () => { await db.close(); });

  const issue = (over: Partial<LinearIssue> = {}): LinearIssue => ({
    linear_id: "uuid-1", identifier: "BOT-3003", title: "Add missing founders batch 05", url: "https://linear.app/x",
    updated_at: new Date().toISOString(), description: null, status: "In Progress", status_type: "started", team: "BOT",
    assignee: "Owner One", assignee_email: "owner@example.com", parent: "BOT-3001", labels: ["grok-owner-founders-2", "add"], comments: [], ...over,
  });

  it("routes free-form comments to a Cursor bot (cursor-*) by its exclusive label", async () => {
    const now = new Date().toISOString();
    const comments = [{ id: "g1", body: "Checkpoint 1 - rows 1-5 done.", created_at: now, author: "owner-1", author_email: "owner-1@example.com" }];
    await ingestIssue(hub, issue({ labels: ["cursor-owner-neon", "add"], comments }));
    const agent = (await hub.agentByName("cursor-owner-neon@owner-1"))!;
    expect(agent.kind).toBe("cursor");
    expect(findBotId("**DONE** | Bot ID: cursor-owner-neon")).toBe("cursor-owner-neon");
    expect(agent.account).toBe("owner-1@example.com");
  });

  it("registers the bot, records claim/checkpoint/usage once, and releases on done", async () => {
    const now = new Date().toISOString();
    const comments = [
      { id: "c1", body: REAL.claimBold, created_at: now, author: "owner-2", author_email: "owner-2@example.com" },
      { id: "c2", body: REAL.checkpoint, created_at: now, author: "owner-2", author_email: "owner-2@example.com" },
      { id: "c3", body: '```hub\n{"type":"usage","total_tokens":5000,"items_done":5}\n```', created_at: now, author: "owner-2", author_email: "owner-2@example.com" },
    ];
    expect((await ingestIssue(hub, issue({ comments }))).applied).toBe(3);
    expect((await ingestIssue(hub, issue({ comments }))).applied).toBe(0); // idempotent

    const agent = (await hub.agentByName("grok-owner-founders-2@owner-2"))!;
    expect(agent.kind).toBe("grok");
    expect(agent.account).toBe("owner-2@example.com");
    expect(await hub.tokensToday(agent.id)).toBe(5000);
    expect((await hub.activeClaims({ ticket: "BOT-3003" }))[0].entity_key).toBe("linear:bot-3003");

    await ingestIssue(hub, issue({ comments: [{ id: "c4", body: REAL.done, created_at: now, author: "owner-2", author_email: "owner-2@example.com" }] }));
    expect(await hub.activeClaims({ ticket: "BOT-3003" })).toEqual([]);
    expect((await hub.ticket("BOT-3003")).title).toContain("founders");
  });

  it("keeps same-named bots on different accounts apart and scopes fleet status to my accounts", async () => {
    const mine = new Hub(db, null, { myAccounts: ["owner@example.com", "owner-2@example.com"] });
    const c = (id: string, body: string, at: string, email: string, name: string) => ({ id, body, created_at: at, author: name, author_email: email });
    await ingestIssue(mine, issue({ identifier: "BOT-100", assignee_email: "owner@example.com", comments: [
      c("a1", "Checkpoint 1 — grok-owner-founders, rows 1–5 done.", new Date().toISOString(), "owner@example.com", "Owner One"),
    ] }));
    await ingestIssue(mine, issue({ identifier: "BOT-200", assignee: "owner-2", assignee_email: "owner-2@example.com", comments: [
      c("b1", "**CLAIM** — Bot ID: grok-owner-founders (Founders Bot 1). Starting.", new Date().toISOString(), "owner-2@example.com", "owner-2"),
      c("b2", '```hub\n{"type":"usage","agent":"grok-owner-founders","total_tokens":900}\n```', new Date().toISOString(), "owner-2@example.com", "owner-2"),
    ] }));
    // A colleague's bot on a colleague's ticket.
    await ingestIssue(mine, issue({ identifier: "BOT-999", assignee: "Colleague Pires", assignee_email: "colleague@example.com", labels: ["grok-colleague"],
      comments: [c("r1", "CHECKPOINT 1 | Bot ID: grok-colleague", new Date().toISOString(), "colleague@example.com", "Colleague Pires")] }));

    const one = (await mine.agentByName("grok-owner-founders@owner"))!;
    const two = (await mine.agentByName("grok-owner-founders@owner-2"))!;
    expect(one.id).not.toBe(two.id);
    expect(one.account).toBe("owner@example.com");
    expect(two.account).toBe("owner-2@example.com");
    expect(two.linear_label).toBe("grok-owner-founders");
    expect(await mine.tokensToday(two.id)).toBe(900);
    expect(await mine.tokensToday(one.id)).toBe(0);
    expect((await mine.activeClaims({ ticket: "BOT-200" }))[0].agent).toBe("grok-owner-founders@owner-2");

    const fs = await mine.fleetStatus(24, "mine");
    expect(fs.agents.map((a: any) => a.name).sort()).toEqual(["grok-owner-founders@owner", "grok-owner-founders@owner-2"]);
    expect((await mine.fleetStatus(24, "all")).agents.map((a: any) => a.name)).toContain("grok-colleague@colleague");
    expect((await mine.feed({ scope: "mine", limit: 50 })).every((e) => e.ticket !== "BOT-999")).toBe(true);
    expect((await mine.activeTickets(24, "mine")).map((t) => t.ticket).sort()).toEqual(["BOT-100", "BOT-200"]);

    const roster = await mine.roster();
    const r2 = roster.bots.find((b: any) => b.name === "grok-owner-founders@owner-2");
    expect(r2).toMatchObject({ label: "grok-owner-founders", account: "owner-2@example.com" });
    expect(r2.recent_tickets[0].ticket).toBe("BOT-200");
  });

  it("posts directives to idle bots too; holds them only while Owner has stopped the bot", async () => {
    const posted: { ticket: string; body: string }[] = [];
    const h = new Hub(db, { async postComment(ticket, body) { posted.push({ ticket, body }); return "x" + posted.length; } });
    const two = await h.ensureAgent("grok-owner-founders@owner-2", { linear_label: "grok-owner-founders" });
    // Idle bot, correction about a finished ticket: posted there right away (Owner, 23 Nov).
    const d0 = await h.issueDirective({ from: null, toAgentId: two.id, ticket: "BOT-198", text: "Fix the title.", kind: "correction" });
    expect(d0.delivery).toBe("posted");
    expect(posted.map((p) => p.ticket)).toEqual(["BOT-198"]);
    posted.length = 0;
    await h.ackDirective(two, d0.id);
    // Owner stopped the bot: the directive is held.
    await h.updateAgent(two.id, { status: "paused" });
    const d = await h.issueDirective({ from: null, toAgentId: two.id, ticket: "BOT-199", text: "Re-check dates.", kind: "correction" });
    expect(d.delivery).toBe("held");
    expect(posted).toEqual([]);
    // A pause notice still goes out even though the bot is paused.
    const p = await h.issueDirective({ from: null, toAgentId: two.id, ticket: "BOT-199", text: "Paused. Stop.", kind: "pause" });
    expect(p.delivery).toBe("posted");
    posted.length = 0;
    await h.ackDirective(two, p.id);
    await h.updateAgent(two.id, { status: "active" });
    // Owner restarts the bot on BOT-200: its live claim delivers the held directive there.
    await ingestIssue(h, issue({ identifier: "BOT-200", assignee_email: "owner-2@example.com", comments: [
      { id: "k0", body: "**CLAIM** — Bot ID: grok-owner-founders (Founders Bot 1). Starting batch.", created_at: new Date().toISOString(), author: "owner-2", author_email: "owner-2@example.com" },
    ] }));
    expect(posted).toHaveLength(1);
    expect(posted[0].ticket).toBe("BOT-200");
    expect(posted[0].body).toContain("→ `grok-owner-founders` (account owner-2)");
    expect(posted[0].body).toContain("(About BOT-199.) Re-check dates.");
    expect(posted[0].body).toContain('"agent":"grok-owner-founders"');
    // Now that it is working, a new directive is posted straight away on its ticket.
    const d2 = await h.issueDirective({ from: null, toAgentId: two.id, ticket: "BOT-200", text: "Shorter checkpoints." });
    expect(d2.delivery).toBe("posted");
    expect(posted).toHaveLength(2);
    // The bot acks with its bare Bot ID from the owner-2 Linear user → resolves to the same agent.
    await ingestIssue(h, issue({ identifier: "BOT-200", comments: [
      { id: "k1", body: `Ack | Bot ID: grok-owner-founders\n\`\`\`hub\n{"type":"ack","directive":${d.id}}\n\`\`\``, created_at: new Date().toISOString(), author: "owner-2", author_email: "owner-2@example.com" },
    ] }));
    expect((await h.openDirectives(two)).map((x) => x.id)).toEqual([d2.id]);
  });

  it("keeps a directive open when the same Bot ID acks from the other account, and says so", async () => {
    const h = new Hub(db, { async postComment() { return "x"; } });
    const two = await h.ensureAgent("grok-owner-enhancement@owner-2", { linear_label: "grok-owner-enhancement" });
    const d = await h.issueDirective({ from: null, toAgentId: two.id, ticket: "BOT-201", text: "Test." });
    await ingestIssue(h, issue({ identifier: "BOT-201", comments: [
      { id: "w1", body: `Ack | Bot ID: grok-owner-enhancement\n\`\`\`hub\n{"type":"ack","directive":${d.id}}\n\`\`\``, created_at: new Date().toISOString(), author: "Owner One", author_email: "owner@example.com" },
    ] }));
    expect((await h.openDirectives(two)).map((x) => x.id)).toEqual([d.id]);
    const alert = (await h.feed({ ticket: "BOT-201", types: ["alert"] }))[0];
    expect(alert.agent).toBe("grok-owner-enhancement@owner");
    expect(alert.body).toContain("ignored");
  });

  it("replays old claims without re-opening leases, and keeps comment times", async () => {
    const twoDaysAgo = new Date(Date.now() - 48 * 3600e3).toISOString();
    const recent = new Date(Date.now() - 3600e3).toISOString();
    await ingestIssue(hub, issue({ identifier: "BOT-300", comments: [
      { id: "o1", body: REAL.claimBold, created_at: twoDaysAgo, author: "owner-2", author_email: "owner-2@example.com" },
    ] }));
    expect(await hub.activeClaims({ ticket: "BOT-300" })).toEqual([]);
    const ev = (await hub.feed({ ticket: "BOT-300" }))[0];
    expect(new Date(ev.ts).toISOString()).toBe(twoDaysAgo);

    // A recent CLAIM on a ticket that is already Done: nothing stays open.
    await ingestIssue(hub, issue({ identifier: "BOT-301", status: "Done", status_type: "completed", comments: [
      { id: "o2", body: REAL.claimBold, created_at: recent, author: "owner-2", author_email: "owner-2@example.com" },
    ] }));
    expect(await hub.activeClaims({ ticket: "BOT-301" })).toEqual([]);
  });

  it("never posts to Linear while replaying old comments", async () => {
    const posted: string[] = [];
    const h = new Hub(db, { async postComment(_t, b) { posted.push(b); return "x"; } });
    const holder = (await h.createAgent({ name: "claude-holder" })).agent;
    await h.claim(holder, ["linear:bot-400"], { ticket: "BOT-400" });
    const old = new Date(Date.now() - 2 * 3600e3).toISOString();
    await ingestIssue(h, issue({ identifier: "BOT-400", comments: [
      { id: "h1", body: REAL.claimBold, created_at: old, author: "owner-2", author_email: "owner-2@example.com" },
    ] }));
    expect(posted).toEqual([]);
    // The same conflict on a live comment is answered on the ticket.
    await ingestIssue(h, issue({ identifier: "BOT-400", comments: [
      { id: "h2", body: REAL.claimBold, created_at: new Date().toISOString(), author: "owner-2", author_email: "owner-2@example.com" },
    ] }));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("held by");
  });

  it("combines items from the bot with tokens reported by its account orchestrator", async () => {
    const now = () => new Date().toISOString();
    const by2 = (id: string, body: string) => ({ id, body, created_at: now(), author: "owner-2", author_email: "owner-2@example.com" });
    // The bot can't see its tokens: items only.
    await ingestIssue(hub, issue({ identifier: "BOT-500", comments: [
      by2("u1", 'CHECKPOINT 2 | Bot ID: grok-owner-founders\n```hub\n{"type":"usage","items_done":10}\n```'),
    ] }));
    // The account orchestrator reports per-bot tokens from the usage view, on another ticket, same Linear user.
    await ingestIssue(hub, issue({ identifier: "BOT-501", comments: [
      by2("u2", 'Usage report | Bot ID: grok-owner\n```hub\n[{"type":"usage","agent":"grok-owner-founders","total_tokens":200000},{"type":"usage","agent":"grok-owner-founders-2","total_tokens":50000}]\n```'),
    ] }));
    // A later items report replaces the earlier one for the day.
    await ingestIssue(hub, issue({ identifier: "BOT-500", comments: [
      by2("u3", 'CHECKPOINT 3 | Bot ID: grok-owner-founders\n```hub\n{"type":"usage","items_done":20}\n```'),
    ] }));
    const f1 = (await hub.agentByName("grok-owner-founders@owner-2"))!;
    expect(await hub.tokensToday(f1.id)).toBe(200000);
    const row = (await hub.fleetStatus(24, "all")).agents.find((a: any) => a.name === "grok-owner-founders@owner-2");
    expect(row.items_reported_window).toBe(20);
    expect(row.tokens_per_item).toBe(10000);
    expect(await hub.tokensToday((await hub.agentByName("grok-owner-founders-2@owner-2"))!.id)).toBe(50000);
    expect(parseComment('```hub\n{"type":"usage","agent":"grok-x"}\n```', { ticket: "BOT-1" }).errors[0]).toMatch(/token count, share_pct or items_done/);
  });

  it("records per-bot weekly-quota shares and account usage from the Grok orchestrator", async () => {
    const mine = new Hub(db, null, { myAccounts: ["owner@example.com", "owner-2@example.com"] });
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400e3).toISOString().slice(0, 10);
    const by1 = (id: string, body: string, at = new Date().toISOString()) => ({ id, body, created_at: at, author: "Owner One", author_email: "owner@example.com" });
    // Bot: items only.
    await ingestIssue(mine, issue({ identifier: "BOT-600", assignee_email: "owner@example.com", comments: [
      by1("s1", 'CHECKPOINT | Bot ID: grok-owner-founders\n```hub\n{"type":"usage","items_done":16}\n```'),
    ] }));
    // Orchestrator (account 1): per-bot shares for yesterday and today, plus the account status.
    await ingestIssue(mine, issue({ identifier: "BOT-601", assignee_email: "owner@example.com", comments: [
      by1("s2", `Usage | Bot ID: grok-owner\n\`\`\`hub\n[{"type":"usage","agent":"grok-owner-founders","share_pct":8,"day":"${yesterday}"},` +
        `{"type":"usage","agent":"grok-owner-founders","share_pct":4,"day":"${today}"},` +
        `{"type":"account_usage","weekly_used_pct":100,"resets_at":"2026-11-23T12:31:00Z","on_demand_usd":370.78}]\n\`\`\``,
        new Date(Date.now() - 3600e3).toISOString()),
    ] }));
    // Later report: today's share updated, on-demand grew → alert.
    await ingestIssue(mine, issue({ identifier: "BOT-601", assignee_email: "owner@example.com", comments: [
      by1("s3", `Usage | Bot ID: grok-owner\n\`\`\`hub\n[{"type":"usage","agent":"grok-owner-founders","share_pct":5,"day":"${today}"},` +
        `{"type":"account_usage","weekly_used_pct":100,"on_demand_usd":395.10}]\n\`\`\``),
    ] }));

    const fs = await mine.fleetStatus(24, "mine");
    const f1 = fs.agents.find((a: any) => a.name === "grok-owner-founders@owner");
    expect(f1.share_pct_today).toBe(5);
    expect(f1.share_pct_per_item).toBeCloseTo((f1.share_pct_window) / 16, 3);
    expect(fs.accounts).toHaveLength(1);
    expect(fs.accounts[0]).toMatchObject({ account: "owner@example.com", weekly_used_pct: 100, on_demand_usd: 395.1 });
    expect((await mine.feed({ types: ["alert"], limit: 5 }))[0].body).toContain("$370.78 to $395.10");
    expect((await mine.roster()).account_usage[0].account).toBe("owner@example.com");
    expect(parseComment('```hub\n{"type":"usage","agent":"grok-x","share_pct":140}\n```', { ticket: "BOT-1" }).errors[0]).toMatch(/between 0 and 100/);
    expect(parseComment('```hub\n{"type":"account_usage","agent":"grok-x"}\n```', { ticket: "BOT-1" }).errors[0]).toMatch(/weekly_used_pct/);
  });

  it("releases every claim when the ticket is closed", async () => {
    const a = (await hub.createAgent({ name: "claude-x" })).agent;
    await hub.claim(a, ["dealroom:company:1"], { ticket: "BOT-3003" });
    await ingestIssue(hub, issue({ status: "Done", status_type: "completed" }));
    expect(await hub.activeClaims({ ticket: "BOT-3003" })).toEqual([]);
  });
});

describe("Grok usage reports", () => {
  const ACC = "owner-2@example.com";
  const issue = (comments: LinearIssue["comments"]): LinearIssue => ({
    linear_id: "u1", identifier: "BOT-3009", title: "Agents Hub usage – grok-owner", url: "https://linear.app/x/issue/BOT-3009", updated_at: new Date().toISOString(),
    description: null, status: "In Progress", status_type: "started", team: "BOT", assignee: "owner-2", assignee_email: ACC, parent: null, labels: [], comments,
  });

  it("reads Grok's key: value block (the 20 Nov 11:16 comment) with a zoned reset time and 'not shown'", () => {
    const body = "Bot ID: grok-owner\n```hub\naccount_usage:\n  account: owner-2\n  weekly_used_pct: 53.3\n  resets_at: 2026-11-25T14:08 Europe/Lisbon\n  on_demand_usd: not shown (managed by admin)\nshare_pct_today_2026-11-20:  # note\n  grok-owner-founders: 5\n```";
    const r = parseComment(body, { ticket: "BOT-3009" });
    expect(r.errors).toEqual([]);
    expect(r.actions).toEqual([{ type: "account_usage", agent: "grok-owner", weekly_used_pct: 53.3, resets_at: "2026-11-25T14:08:00.000Z",
      on_demand_usd: undefined, note: undefined, period_start: undefined, on_demand_resets_at: undefined, as_of: undefined }]);
  });

  it("stores the extended block: period, on-demand reset, weekly and daily shares; an edit updates the numbers", async () => {
    const db = await openDb({ dir: "memory://" });
    const hub = new Hub(db, null, { myAccounts: [ACC] });
    const block = (pct: number) => "Bot ID: grok-owner\n```hub\n" + [
      `{"type":"account_usage","weekly_used_pct":${pct},"period_start":"2026-11-18","resets_at":"2026-11-25T14:08:00+00:00","on_demand_usd":0,"on_demand_resets_at":"2026-12-14","as_of":"2026-11-20T11:54:00+00:00"}`,
      '{"type":"usage","agent":"grok-owner-founders","share_pct":21,"period":"week"}',
      '{"type":"usage","agent":"grok-owner-founders","share_pct":5,"day":"2026-11-20"}',
    ].join("\n") + "\n```";
    const c = { id: "c-usage", body: block(59), created_at: "2026-11-20T11:54:00.000Z", updated_at: "2026-11-20T11:54:00.500Z", author: "owner-2", author_email: ACC };
    await ingestIssue(hub, issue([c]));
    let [u] = await hub.accountUsage();
    expect(u).toMatchObject({ weekly_used_pct: 59, on_demand_usd: 0, period_start: "2026-11-18", ticket: "BOT-3009", comment_id: "c-usage" });
    const [w] = await db.query<{ share: number; ps: string }>(`SELECT share_pct::float8 AS share, to_char(period_start,'YYYY-MM-DD') AS ps FROM bot_week_share`);
    expect(w).toEqual({ share: 21, ps: "2026-11-18" });

    // Grok edits the comment to fix the number: the hub takes the new value.
    await ingestIssue(hub, issue([{ ...c, body: block(61), updated_at: "2026-11-20T12:10:00.000Z" }]));
    [u] = await hub.accountUsage();
    expect(u.weekly_used_pct).toBe(61);
    expect((await db.query(`SELECT 1 FROM account_usage`)).length).toBe(1);
    await db.close();
  });
});

describe("manual_action blocks with structured fields", () => {
  it("renders instructions given as a list of objects and keeps plain-string links", () => {
    const block = {
      type: "manual_action", title: "Clear placeholder website", owner: "alex",
      instructions: [{ slug: "example-co", url: "https://app.dealroom.co/companies/example-co", action: "clear website field" }],
      links: ["https://app.dealroom.co/companies/example-co", "https://linear.app/x/issue/BOT-1"],
      urls: ["https://app.dealroom.co/companies/sample-co", "https://app.dealroom.co/companies/example-co"],
    };
    const r = parseComment("Bot ID: grok-owner2-founders-3\n```hub\n" + JSON.stringify(block) + "\n```", { ticket: "BOT-1" });
    expect(r.errors).toEqual([]);
    const a = r.actions[0] as any;
    expect(a.context).not.toContain("[object Object]");
    expect(a.context).toContain("1. slug: example-co");
    expect(a.links.map((l: any) => l.url)).toEqual([
      "https://app.dealroom.co/companies/example-co", "https://linear.app/x/issue/BOT-1", "https://app.dealroom.co/companies/sample-co",
    ]);
  });
});
