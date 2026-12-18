/**
 * Mission Control with demo data: `npm run demo` (port 8790 by default, DEMO_PORT to change it).
 *
 * A throwaway hub for screenshots and first looks: an empty embedded database in a temp folder, filled with made-up
 * agents, tickets, usage, chat and decisions for a fictional owner ("Alex"). It reads no .env, calls no Linear, Cursor or
 * Claude API and never runs Claude, so it is safe next to a real hub (different port, different database).
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const port = Number(process.env.DEMO_PORT || 8790);
const dir = mkdtempSync(path.join(os.tmpdir(), "agents-hub-demo-"));
// Before the hub's modules load: no .env from this folder (dotenv reads the working directory), demo identity only.
process.chdir(dir);
Object.assign(process.env, {
  PORT: String(port), HUB_BASE_URL: `http://localhost:${port}`, OWNER_HANDLE: "alex", OWNER_NAME: "Alex", OWNER_BOT_PREFIX: "grok-alex",
  MY_ACCOUNTS: "alex@example.com,alex-2@example.com", LINEAR_API_KEY: "", LINEAR_WORKSPACE: "", CURSOR_API_KEY: "", DATABASE_URL: "",
  HUB_TIMEZONE: "Europe/London",
});

const { serve } = await import("@hono/node-server");
const { openDb } = await import("../src/db/client.js");
const { Hub } = await import("../src/core/hub.js");
const { Chat } = await import("../src/chat/chat.js");
const { createApp } = await import("../src/app.js");
const { saveLimits } = await import("../src/usage/claude-limits.js");
const { fileDecision } = await import("../src/core/decisions.js");

const A1 = "alex@example.com", A2 = "alex-2@example.com";
const db = await openDb({ dir: path.join(dir, "pglite") });
const hub = new Hub(db, null, { myAccounts: [A1, A2] });
const chat = new Chat(hub);
const now = Date.now();
const ago = (min: number) => new Date(now - min * 60e3);
const day = (d: Date) => d.toISOString().slice(0, 10);

// ── Tickets (DEMO-*) ──
const tickets: [string, string, string][] = [
  ["DEMO-1", "Agents Hub – chat, account 1", "In Progress"], ["DEMO-2", "Agents Hub – chat, account 2", "In Progress"],
  ["DEMO-3", "Agents Hub – chat, Dot", "In Progress"], ["DEMO-4", "Agents Hub – chat, Scout", "In Progress"],
  ["DEMO-110", "Fintech founders · batch 03 (30 companies)", "In Progress"], ["DEMO-111", "Fintech founders · batch 04 (30 companies)", "In Progress"],
  ["DEMO-112", "Climate founders · batch 01 (25 companies)", "In Progress"], ["DEMO-105", "Duplicate profiles · wave 2", "Done"],
  ["DEMO-120", "Investor portfolio check · pilot", "Done"], ["DEMO-130", "Funding rounds · fintech 2026", "In Progress"],
  ["DEMO-131", "Funding rounds · climate 2026", "Done"], ["DEMO-140", "Missing HQ locations · batch 07", "In Progress"],
  ["DEMO-150", "Final review · fintech founders", "In Progress"], ["DEMO-160", "Website clean-up · batch 02", "In Progress"],
];
for (const [identifier, title, status] of tickets) {
  await hub.upsertTicket({ identifier, title, status, team: "DEMO", assignee: "Alex", assignee_email: A1, updated_at: ago(30) });
}

// ── Bots ──
const labels: Record<string, string> = {};
type Bot = { name: string; label: string; display: string; account: string | null; role?: "orchestrator" };
const bot = async (b: Bot) => {
  labels[b.label] = b.display;
  const { agent } = await hub.createAgent({ name: b.name, role: b.role ?? "worker", linear_label: b.label, withToken: false });
  if (b.account) await hub.noteAccount(b.name, b.account, ago(600).toISOString());
  return agent;
};
const ev = (agent: { id: number }, min: number, type: any, ticket: string | null, body: string) =>
  hub.addEvent({ agentId: agent.id, ticket, type, body, ts: ago(min), source: "linear" });

const g1 = await bot({ name: `grok-alex@${A1}`, label: "grok-alex", display: "Grok orchestrator", account: A1, role: "orchestrator" });
const g2 = await bot({ name: `grok-alex2@${A2}`, label: "grok-alex2", display: "Grok orchestrator", account: A2, role: "orchestrator" });
const f1 = await bot({ name: `grok-alex-founders@${A1}`, label: "grok-alex-founders", display: "Founders Bot 1", account: A1 });
const f2 = await bot({ name: `grok-alex-founders-2@${A1}`, label: "grok-alex-founders-2", display: "Founders Bot 2", account: A1 });
const e1 = await bot({ name: `grok-alex-enhancement@${A1}`, label: "grok-alex-enhancement", display: "Enhancement Bot", account: A1 });
const r1 = await bot({ name: `grok-alex-funding-rounds@${A1}`, label: "grok-alex-funding-rounds", display: "Funding Rounds Bot", account: A1 });
const p1 = await bot({ name: `grok-alex-investor-portfolio@${A1}`, label: "grok-alex-investor-portfolio", display: "Investor Portfolio Bot", account: A1 });
const f21 = await bot({ name: `grok-alex2-founders@${A2}`, label: "grok-alex2-founders", display: "Founders Bot 1", account: A2 });
const f22 = await bot({ name: `grok-alex2-founders-2@${A2}`, label: "grok-alex2-founders-2", display: "Founders Bot 2", account: A2 });
const e2 = await bot({ name: `grok-alex2-enhancement@${A2}`, label: "grok-alex2-enhancement", display: "Enhancement Bot", account: A2 });
const r2 = await bot({ name: `grok-alex2-funding-rounds@${A2}`, label: "grok-alex2-funding-rounds", display: "Funding Rounds Bot", account: A2 });
const neon = await bot({ name: "cursor-alex-neon", label: "cursor-alex-neon", display: "Neon Bot", account: A1 });
const g47 = await bot({ name: "cursor-alex-grok", label: "cursor-alex-grok", display: "Grok 4.7 Bot", account: A1 });
const astra = await bot({ name: "cursor-alex-astra", label: "cursor-alex-astra", display: "Astra Reviewer", account: A1 });
const dot = await bot({ name: "gpt-alex-dot", label: "gpt-alex-dot", display: "Dot Bot", account: A1 });
const scout = await bot({ name: "scout", label: "scout", display: "Scout", account: A1 });
const cw = await bot({ name: "claude-founders-1", label: "claude-founders-1", display: "Founders Worker", account: null });
await db.query(`INSERT INTO kv (key, value) VALUES ('linear:bot_labels', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(labels)]);

// What each one is doing (latest event = the card's line); claims make a bot "working".
await ev(f1, 4, "checkpoint", "DEMO-110", "CHECKPOINT 3 (12/30): 9 founders verified with LinkedIn, 2 duplicates logged for the Enhancement Bot");
await hub.claim(f1, ["dealroom:company:northwind-pay", "dealroom:company:lumen-ledger"], { ticket: "DEMO-110", source: "linear" });
await ev(f2, 38, "checkpoint", "DEMO-112", "CHECKPOINT 2 (15/25): 13 founders linked, woman-founder tag only with an explicit source");
await ev(e1, 55, "done", "DEMO-105", "DONE — 18 pairs: 11 merged (same domain), 7 left for the final review");
await ev(r1, 95, "checkpoint", "DEMO-130", "CHECKPOINT 1 (10/40): 8 rounds verified, 2 duplicates deleted (old values logged)");
await ev(p1, 900, "done", "DEMO-120", "DONE — pilot investor: 263 portfolio companies compared, 6 links added");
await ev(f21, 2, "checkpoint", "DEMO-111", "CHECKPOINT 4 (18/30): 14 founders linked, 2 skipped (identity unclear)");
await hub.claim(f21, ["dealroom:company:greenloop"], { ticket: "DEMO-111", source: "linear" });
await ev(f22, 70, "checkpoint", "DEMO-140", "CHECKPOINT 2 (40/60): 37 HQs written from registry evidence, 3 flagged");
await ev(e2, 25, "checkpoint", "DEMO-160", "CHECKPOINT 1 (12/50): 10 dead domains marked inactive, 2 rebrands moved to aliases");
await ev(r2, 40, "done", "DEMO-131", "DONE — 32 rounds checked, 5 retyped as Growth Equity (non VC), 1 flagged");
await ev(neon, 9, "checkpoint", "DEMO-130", "Batch B (20/40): rounds verified against press releases, investors matched");
await hub.claim(neon, ["dealroom:company:solace-energy"], { ticket: "DEMO-130", source: "linear" });
await ev(g47, 130, "done", "DEMO-160", "DONE — 25 websites fixed, 3 left empty (no own site)");
await ev(astra, 15, "note", "DEMO-150", "Second-opinion sample: 10 founders checked, 1 title corrected (CTO → co-founder & advisor)");
await ev(dot, 48, "checkpoint", "DEMO-140", "CHECKPOINT (12/25): HQ cities from company websites, 2 left for a human");
await ev(scout, 20, "note", "DEMO-150", "Hard cases sorted: 4 rule-decidable, 3 left for the final review");
await ev(cw, 12, "checkpoint", "DEMO-150", "Final review check: 2 cases trimmed (single option), 5 remain");
await ev(g1, 6, "note", "DEMO-1", "Usage report posted"); await ev(g2, 14, "note", "DEMO-2", "Usage report posted");

// ── Usage: Grok weekly quota and on-demand, per-bot shares, Cursor cost, items, Claude plan ──
const weekStart = day(new Date(now - 4 * 86400e3)), resets = new Date(now + 3 * 86400e3).toISOString();
await hub.recordAccountUsage({ account: A1, reportedAt: ago(6), weeklyUsedPct: 46, resetsAt: resets, onDemandUsd: 120, periodStart: weekStart, sourceRef: "demo-a1" });
await hub.recordAccountUsage({ account: A2, reportedAt: ago(14), weeklyUsedPct: 71, resetsAt: resets, onDemandUsd: 64, periodStart: weekStart, sourceRef: "demo-a2" });
const shares: [{ id: number }, number[]][] = [
  [f1, [3, 4, 5, 4, 3]], [f2, [2, 3, 2, 3, 2]], [e1, [1, 2, 1, 2, 1]], [r1, [1, 1, 2, 1, 1]], [g1, [0.5, 0.5, 0.5, 0.5, 0.5]],
  [f21, [5, 6, 5, 6, 4]], [f22, [3, 4, 4, 3, 3]], [e2, [2, 2, 3, 2, 2]], [r2, [1, 2, 1, 2, 1]], [g2, [0.5, 0.5, 0.5, 0.5, 0.5]],
];
for (const [a, perDay] of shares) {
  for (const [i, s] of perDay.entries()) await hub.recordDailyShare(a.id, s, day(new Date(now - (4 - i) * 86400e3)));
  await hub.recordWeekShare(a.id, perDay.reduce((x, y) => x + y, 0), weekStart);
}
for (const [a, n] of [[f1, 12], [f2, 15], [e1, 18], [r1, 10], [f21, 18], [f22, 40], [e2, 12], [r2, 32], [dot, 12]] as [{ id: number }, number][]) {
  await hub.recordDailyItems(a.id, n);
}
for (const [a, tokens, cost] of [[neon, 2.4e6, 3.1], [g47, 1.1e6, 0.0], [astra, 0.6e6, 4.2]] as [{ id: number }, number, number][]) {
  await hub.recordUsage({ agentId: a.id, periodStart: ago(240), periodEnd: ago(10), total: tokens, costUsd: cost, source: "cursor_api", sourceRef: `demo-${a.id}` });
}
await saveLimits(db, {
  five_hour: { used_pct: 34, resets_at: new Date(now + 2.5 * 3600e3).toISOString(), status: "allowed" },
  seven_day: { used_pct: 58, resets_at: new Date(now + 3 * 86400e3).toISOString(), status: "allowed" },
  credits: null, checked_at: ago(3).toISOString(), source: "probe",
});
await db.query(`INSERT INTO chat_runs (model, started_at, finished_at, ok) SELECT 'claude-opus-5-5', now() - (g || ' minutes')::interval, now() - (g || ' minutes')::interval + interval '1 minute', true FROM generate_series(10, 300, 25) g`);

// ── Chat channels and messages ──
await chat.setChannel({ account: A1, label: "Grok1", ticket: "DEMO-1", transport: "linear" });
await chat.setChannel({ account: A2, label: "Grok2", ticket: "DEMO-2", transport: "linear" });
await chat.setChannel({ account: "cursor-alex-neon", label: "Neon", transport: "cursor" });
await chat.setChannel({ account: "cursor-alex-grok", label: "Grok47", transport: "cursor" });
await chat.setChannel({ account: "cursor-alex-astra", label: "Astra", transport: "cursor" });
await chat.setChannel({ account: "gpt-alex-dot", label: "Dot", ticket: "DEMO-3", transport: "linear-bot" });
await chat.setChannel({ account: "scout", label: "Scout", ticket: "DEMO-4", transport: "linear-app" });
const say = (min: number, author: string, kind: string, to: string[], text: string, delivered: string[] = to) =>
  db.query(`INSERT INTO chat_messages (author, author_kind, recipients, text, ts, deliveries) VALUES ($1,$2,$3::jsonb,$4,$5,$6::jsonb)`,
    [author, kind, JSON.stringify(to), text, ago(min).toISOString(),
     JSON.stringify(Object.fromEntries(delivered.filter((d) => d !== "claude" && d !== "alex").map((d) => [d, { status: "posted", at: ago(min).toISOString() }])))]);
await say(42, "alex", "human", ["claude"], "@claude how are the fintech founders batches going?");
await say(41, "claude", "claude", ["alex"], "Batch 03 is at 12/30 and batch 04 at 18/30, no conflicts between the two accounts. One trap added to the parent ticket (advisors listed as founders).");
await say(30, A2, "grok", ["claude"], "@claude Re #2: DEMO-130 has two rounds 5 months apart with the same investors and amount. Question: same round?");
await say(29, "claude", "claude", [A2], "Re #3: yes, same announcement → one round. Keep the sourced one, merge the missing investors, delete the other and log its old values.");
await say(18, "alex", "human", ["cursor-alex-astra"], "@astra second opinion on DEMO-150: sample 10 founders, report anything wrong to Claude.");
await say(15, "cursor-alex-astra", "grok", ["claude"], "@claude Re #5: 10 founders sampled on DEMO-150, 9 correct. One title fixed (CTO → co-founder & advisor), old value in the write log.");
await say(8, "alex", "human", ["cursor-alex-neon"], "@neon start DEMO-130 batch B now");
await say(7, "cursor-alex-neon", "grok", ["alex"], "Re #7: started DEMO-130 batch B (40 rounds). First checkpoint in ~30 min.");
await say(3, A1, "grok", ["alex"], "@alex DEMO-110 batch 03 at 12/30. Founders Bot 2 finishes DEMO-112 tonight; Investor Portfolio Bot is free for new work.");

// ── Decisions queue ──
await fileDecision(hub, {
  askedBy: "claude-orchestrator", ticket: "DEMO-150", title: "Northwind Pay: two profiles, different registry numbers",
  context: "Same name and city, but two registry numbers and two websites. Could be a parent and its subsidiary.",
  options: [{ key: "keep", label: "Keep both, add a parent link" }, { key: "merge", label: "Merge into the older profile" }, { key: "human", label: "Ask the data team" }],
  recommended: "keep", category: "duplicates", links: [{ label: "DEMO-150", url: "https://example.com/DEMO-150" }],
});
await fileDecision(hub, {
  askedBy: `grok-alex-funding-rounds@${A1}`, account: A1, ticket: "DEMO-130", title: "Solace Energy: $40M facility, debt or equity?",
  context: "Press release says 'up to $40M' from a bank and a climate fund. Only one source.",
  options: [{ key: "debt", label: "Lending capital (up to)" }, { key: "wait", label: "Wait for a second source" }], recommended: "debt", category: "funding",
});
await fileDecision(hub, {
  askedBy: "claude-orchestrator", title: "Account 2 has free quota after DEMO-111", context: "Founders Bot 2 on account 2 finishes tonight. Options for its next batch.",
  options: [{ key: "climate", label: "Climate founders batch 02" }, { key: "hq", label: "Missing HQ batch 08" }, { key: "none", label: "Leave it idle" }], recommended: "climate", category: "routing",
});
await fileDecision(hub, {
  askedBy: "claude-orchestrator", kind: "task", owner: "engineers", title: "Website field can't be emptied through the connector",
  context: "3 profiles keep a placeholder website; the write tool rejects an empty value.", followUp: "Re-run the clean-up on DEMO-160",
});

// Memory and a review, for the other pages.
await hub.remember(null, "global", "advisors-not-founders", "An advisor or board member is a founder only with explicit 'founded by' wording.", "warning");
await hub.remember(null, "DEMO-130", "same-round", "Two rounds with the same investors and amount within 6 months: one round, keep the sourced one.", "decision");
await hub.recordReview({ agent: null, model: "claude-opus-5-5", summary: "6 tickets closed, 14 samples, 1 correction (Founders Bot 2: advisor listed as founder).",
  samples: [{ ticket: "DEMO-105", ok: true }, { ticket: "DEMO-131", ok: true }], actions: [{ kind: "correction", to: "grok-alex-founders-2" }] });

// ── Serve, with stand-ins for the parts that would call Claude or Cursor ──
const runner = {
  state: { enabled: true, running: false, startedAt: null, lastRunAt: ago(29).toISOString(), lastError: null, lastCostUsd: null, lastModel: "claude-opus-5-5",
    defaultModel: "claude-opus-5-5", lastEffort: "high", defaultEffort: "high", runsLastHour: 2, paused: false },
  setPaused(p: boolean) { this.state.paused = p; }, notify() {}, kick() {},
};
const cycleStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
const cursor = {
  summary: async () => ({
    error: null, source: "runs", cycle_start: cycleStart.toISOString(),
    cycle_end: new Date(Date.UTC(cycleStart.getUTCFullYear(), cycleStart.getUTCMonth() + 1, 1)).toISOString(),
    pools: [
      { key: "other", label: "Other models", bots: ["Neon", "Astra"], cost_usd: 61.4, size_usd: 200, pct: 30.7, bot_cost: { Neon: 38.2, Astra: 23.2 } },
      { key: "cursor", label: "Cursor models", bots: ["Grok47"], cost_usd: 12.9, size_usd: 100, pct: 12.9, bot_cost: { Grok47: 12.9 } },
    ],
    admin: null,
    bots: [
      { id: "cursor-alex-neon", label: "Neon", display: "Neon Bot", deliver: true, agent: { id: "demo-1", status: "ACTIVE", url: "", updated_at: ago(9) } },
      { id: "cursor-alex-grok", label: "Grok47", display: "Grok 4.7 Bot", deliver: true, agent: { id: "demo-2", status: "IDLE", url: "", updated_at: ago(130) } },
      { id: "cursor-alex-astra", label: "Astra", display: "Astra Reviewer", deliver: true, agent: { id: "demo-3", status: "IDLE", url: "", updated_at: ago(15) } },
    ],
  }),
  calibrate: async () => null, stopRunning: async () => null,
};
const standby = { opts: { bot: "cursor-alex-astra" }, label: async () => "Astra", mode: async () => "auto", out: async () => null, active: async () => false, setMode: async () => {} };

const app = createApp({
  hub, chat, baseUrl: `http://localhost:${port}`, runner: runner as any, cursor: cursor as any, standby: standby as any,
  onDemand: { defaults: { limit_usd: 1000, warn_pct: 80, stop_pct: 95 }, accounts: [A1, A2] },
  checker: { state: { enabled: false, running: null, queue: [], waiting: null, today: 0, last: null } } as any,
});
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => console.log(`Agents Hub demo on http://localhost:${port} (temporary data in ${dir})`));
const stop = async () => { await db.close(); try { rmSync(dir, { recursive: true, force: true }); } catch { /* still in use */ } process.exit(0); };
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
