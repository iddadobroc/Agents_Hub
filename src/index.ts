import { serve } from "@hono/node-server";
import { config } from "./config.js";
import { openDb } from "./db/client.js";
import { Hub } from "./core/hub.js";
import { createApp } from "./app.js";
import { LinearClient } from "./linear/client.js";
import { LinearPoller } from "./linear/sync.js";
import { importClaudeCodeUsage } from "./usage/claude-code-local.js";
import { Chat } from "./chat/chat.js";
import { TicketRouter } from "./chat/assign.js";
import { ClaudeRunner, findClaudeExe } from "./chat/runner.js";
import { Standby, isStandbyMode } from "./chat/standby.js";
import { LimitsProbe } from "./usage/claude-limits.js";
import { DeliveryChecker } from "./review/delivery-check.js";
import { checkOnDemand } from "./core/ondemand.js";
import { CursorBridge } from "./cursor/bridge.js";
import { NOT_BOT_RE } from "./linear/parse.js";
import net from "node:net";
import path from "node:path";

// One hub at a time: if something already answers on the port, stop here — before touching the database
// (a second process opening the embedded database corrupts it).
const portBusy = await new Promise<boolean>((resolve) => {
  const s = net.connect({ host: "127.0.0.1", port: config.port }, () => { s.destroy(); resolve(true); });
  s.on("error", () => resolve(false));
  s.setTimeout(1500, () => { s.destroy(); resolve(false); });
});
if (portBusy) {
  console.error(`Agents Hub is already running on port ${config.port}: not starting a second one.`);
  process.exit(1);
}

const db = await openDb({ url: config.databaseUrl, dir: config.pgliteDir });
const backupDir = path.join(path.dirname(path.resolve(config.pgliteDir)), "backups");
const backup = async (why: string) => {
  if (!db.backup) return;
  try { console.log(`[backup] ${why}: ${await db.backup(backupDir, 12)}`); } catch (e) { console.error("[backup] failed:", (e as Error).message); }
};
await backup("startup");
setInterval(() => void backup("every 6h"), 6 * 3600e3);
const linear = config.linear.apiKey ? new LinearClient(config.linear.apiKey) : null;
const hub = new Hub(db, linear ? { postComment: (ticket, body, parentId) => linear.createComment(ticket, body, parentId) } : null, { myAccounts: config.myAccounts });
// Bots created by mistake from a file name in a comment ("grok-protocol.md"): removed if they never did anything.
for (const n of await hub.pruneNonBots((l) => NOT_BOT_RE.test(l))) console.log(`[agents] removed non-bot ${n}`);

// Chat between the owner, Claude and the Grok orchestrators (one Linear channel ticket per Grok account).
const chat = new Chat(hub);
hub.chatIngest = (ticket, c) => chat.ingestLinearComment(ticket, c, config.myAccounts);
for (const [i, account] of config.myAccounts.entries()) {
  // Labels follow MY_ACCOUNTS order (Grok1, Grok2…); ticket and pause state are kept once set.
  await db.query(`INSERT INTO chat_channels (account, label) VALUES ($1, $2) ON CONFLICT (account) DO NOTHING`, [account, `Grok${i + 1}`]);
}
for (const ch of await chat.channels()) {
  const wh = config.webhooks(ch.label);
  if (wh) { chat.webhooks[ch.account] = wh; console.log(`[chat] ${ch.label} wake-up webhook configured`); }
}
// Linear-only bots with a chat channel (ChatGPT Dot): messages go to their channel ticket, replies come back by Bot ID.
for (const b of config.linearBots) {
  const app = b.email && b.mention ? { id: b.id, email: b.email, mention: b.mention, ticket: b.ticket } : null;
  await chat.setChannel({ account: b.id, label: b.label, ticket: b.ticket, transport: app ? "linear-app" : "linear-bot" });
  if (app) {
    hub.linearApps.push(app);
    // Counts as one of the owner's bots, so it shows in the "mine" scope.
    if (config.myAccounts[0]) await hub.noteAccount(app.id, config.myAccounts[0], new Date(0).toISOString());
  }
  console.log(`[chat] ${b.label} (${b.id}) channel on ${b.ticket}`);
}
// Cursor Cloud Agents (Neon, Grok 4.7): chat channel, replies, usage and directive steering through the API.
const cursor = config.cursor.apiKey ? new CursorBridge(hub, chat, { ...config.cursor }) : null;
if (cursor) {
  await cursor.setup();
  chat.cursor = cursor;
  hub.directiveForward = (to, id, comment) => cursor.forwardDirective(to, id, comment);
  cursor.start(config.cursor.pollSeconds);
  console.log(`[cursor] Cloud Agents bridge on: ${config.cursor.bots.map((b) => b.label).join(", ")}`);
}
// Tickets the owner gives a bot in the chat get their assignee + bot label set in Linear.
const router = linear
  ? new TicketRouter(hub, linear, { teamKeys: config.linear.teamKeys, cursorBots: config.cursor.bots.map((b) => ({ id: b.id, display: b.display, label: b.label, account: b.account })) })
  : null;
chat.router = router;
const claudeExe = findClaudeExe();
const limits = new LimitsProbe(db, { exe: claudeExe, dir: path.join(process.cwd(), "data", "probe") });
const runner = new ClaudeRunner(hub, chat, {
  exe: claudeExe, cwd: process.cwd(), model: config.chat.model, effort: config.chat.effort,
  maxRunsPerHour: config.chat.maxRunsPerHour, maxGrokRepliesPerHour: config.chat.maxGrokRepliesPerHour, timeoutMs: config.chat.timeoutMs,
});
// Standby orchestrator: a Cursor bot (default: the one labelled "Astra") answers for Claude while Claude is out of usage.
const standbyBot = config.standby.bot || config.cursor.bots.find((b) => b.label.toLowerCase() === "astra")?.id || "";
const standby = cursor && standbyBot ? new Standby(hub, chat, {
  bot: standbyBot, protocolTicket: config.cursor.bots.find((b) => b.id === standbyBot)?.protocolTicket, defaultMode: isStandbyMode(config.standby.mode) ? config.standby.mode : "auto", maxGrokPerHour: config.standby.maxGrokPerHour,
}) : null;
if (standby) {
  runner.standby = standby;
  standby.onBack = () => runner.kick("decision");
  console.log(`[standby] ${standbyBot} answers for Claude when Claude is out of usage (mode ${await standby.mode()})`);
}
chat.onMessage = (m) => runner.notify(m);
const checker = new DeliveryChecker(hub, { exe: claudeExe, cwd: process.cwd(), myAccounts: config.myAccounts, ...config.deliveryChecks });
await checker.start();
console.log(`[review] delivery checks ${checker.state.enabled ? "on (Opus 5.5)" : "off"}`);

const poller = linear ? new LinearPoller(hub, linear, config.linear.teamKeys, config.linear.pollSeconds, config.linearBackfillHours) : null;
if (poller) poller.chatPollSec = config.linear.chatPollSeconds;
poller?.start();

// Local Claude Code usage: import now and every 10 minutes. Budget sweep every 5 minutes (lifts throttles at UTC midnight).
const importCc = async () => {
  try {
    const r = await importClaudeCodeUsage(hub);
    if (r.rows) console.log(`[usage] imported ${r.rows} Claude Code usage rows from ${r.files} transcripts`);
  } catch (e) {
    console.error("[usage] Claude Code import failed:", (e as Error).message);
  }
};
void importCc();
setInterval(importCc, 10 * 60e3);
setInterval(() => void hub.budgetSweep().catch((e) => console.error("[budget]", e.message)), 5 * 60e3);
// On-demand budget of both Grok accounts: warning, then automatic stop of the bots (src/core/ondemand.ts).
const onDemandCheck = () => void checkOnDemand(hub, chat, config.onDemand, config.myAccounts).catch((e) => console.error("[ondemand]", e.message));
setTimeout(onDemandCheck, 30e3);
setInterval(onDemandCheck, 2 * 60e3);

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  poller?.stop();
  runner.stop();
  checker.stop();
  await backup("shutdown");
  await db.close();
  process.exit(0);
};

const app = createApp({
  cursor: cursor ?? undefined,
  hub,
  chat,
  runner,
  standby: standby ?? undefined,
  limits,
  checker,
  onDemand: { defaults: config.onDemand, accounts: config.myAccounts },
  baseUrl: config.baseUrl,
  linearStatus: () => ({ enabled: Boolean(poller), lastRun: poller?.lastRun ?? null }),
  syncNow: async () => { await poller?.tick(); },
  shutdown: () => { setTimeout(() => void shutdown(), 100); },
});

// Bind to loopback only: the hub is a personal, local tool.
serve({ fetch: app.fetch, port: config.port, hostname: "127.0.0.1" }, (info) => {
  console.log(`Agents Hub on http://localhost:${info.port}  (MCP: http://localhost:${info.port}/mcp)`);
  console.log(`Linear sync: ${poller ? `on (${config.linear.teamKeys.join(", ")}, every ${config.linear.pollSeconds}s)` : "off — set LINEAR_API_KEY in .env"}`);
});

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
