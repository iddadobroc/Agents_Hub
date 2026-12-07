/**
 * Rebuild the hub database from Linear and settings (when the embedded database is lost or damaged and no
 * backup in data\backups is usable). Run with the hub STOPPED:  npm run rebuild -- [hours=72]
 *  1. moves data\pglite aside (data\pglite-old-<time>) and creates a fresh database;
 *  2. sets the chat channels (from MY_ACCOUNTS; CHANNEL_<LABEL>=BOT-xxxx and PAUSED_<LABEL>=1 in the environment);
 *  3. re-creates the claude-orchestrator agent and writes its token to .mcp.json;
 *  4. rebuilds the chat history from the channel tickets (no re-posting, no wake-ups, no Claude replies);
 *  5. on the next hub start, Linear is re-read from <hours> ago (agents, tickets, events, claims, usage).
 * Memory entries are not on Linear: re-add them on the Memory page.
 */
import { existsSync, renameSync } from "node:fs";
import path from "node:path";
import { config } from "../src/config.js";
import { openDb } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { connectFolder } from "../src/core/connect.js";
import { LinearClient } from "../src/linear/client.js";
import { json } from "../src/core/util.js";
import { OWNER } from "../src/core/owner.js";

const hours = Number(process.argv[2] ?? 72);
const dir = config.pgliteDir;
if (existsSync(dir)) {
  const old = `${dir}-old-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  renameSync(dir, old);
  console.log(`moved ${dir} → ${old}`);
}
const db = await openDb({ url: config.databaseUrl, dir });
const hub = new Hub(db, null, { myAccounts: config.myAccounts });

// 2. channels
const labels: Record<string, string> = {};
for (const [i, account] of config.myAccounts.entries()) {
  const label = `Grok${i + 1}`;
  labels[label.toLowerCase()] = account;
  const ticket = process.env[`CHANNEL_${label.toUpperCase()}`] || null;
  const paused = process.env[`PAUSED_${label.toUpperCase()}`] === "1";
  await db.query(`INSERT INTO chat_channels (account, label, ticket, deliver) VALUES ($1,$2,$3,$4)`, [account, label, ticket, !paused]);
  console.log(`channel ${label}: ${account} ticket=${ticket ?? "-"} ${paused ? "paused" : "active"}`);
}

// 3. orchestrator agent + token in .mcp.json
console.log("orchestrator:", await connectFolder(hub, { name: "claude-orchestrator", role: "orchestrator", dir: ".", baseUrl: config.baseUrl }));

// 4. chat history from channel tickets
const channels = await db.query<{ account: string; label: string; ticket: string | null }>(`SELECT account, label, ticket FROM chat_channels WHERE ticket IS NOT NULL`);
const nameToId = (n: string) => {
  const t = n.trim().toLowerCase();
  if (t === OWNER || t === "you") return OWNER;
  if (t === "claude") return "claude";
  return labels[t] ?? null;
};
if (config.linear.apiKey) {
  const lc = new LinearClient(config.linear.apiKey);
  for (const ch of channels) {
    const [issue] = await lc.issuesWithComments([ch.ticket!], new Date(0));
    const comments = [...(issue?.comments ?? [])].sort((a, b) => a.created_at.localeCompare(b.created_at));
    let n = 0;
    for (const c of comments) {
      const mirror = c.body.match(/^\s*\*\*HUB CHAT #\d+\*\* · (.+?) → (.+?)\n\n([\s\S]*?)\n\n_Agents Hub chat/);
      let row: { author: string; kind: string; recipients: string[]; text: string; deliveries: unknown; source: string; ref: string | null } | null = null;
      if (mirror) {
        const author = nameToId(mirror[1]) ?? OWNER;
        const recipients = mirror[2].trim() === "everyone" ? [] : mirror[2].split(",").map(nameToId).filter(Boolean) as string[];
        row = { author, kind: author === "claude" ? "claude" : "human", recipients, text: mirror[3].trim(),
          deliveries: { [ch.account]: { status: "posted", comment_id: c.id } }, source: author === "claude" ? "mcp" : "hub", ref: null };
      } else if (c.author_email === ch.account) {
        const m = c.body.match(new RegExp(`^@(claude|${OWNER})\\s+`, "i"));
        row = { author: ch.account, kind: "grok", recipients: m ? [m[1].toLowerCase()] : [], text: m ? c.body.slice(m[0].length) : c.body,
          deliveries: {}, source: "linear", ref: `linear:${c.id}` };
      } else if (/^\s*_Agents Hub:/.test(c.body)) {
        // A hub notice edited after a bug: keep it as a note so it is never read as a new message.
        row = { author: OWNER, kind: "system", recipients: [], text: c.body.replace(/_/g, ""), deliveries: { [ch.account]: { status: "posted", comment_id: c.id } }, source: "hub", ref: null };
      }
      if (!row) continue;
      if (mirror || row.kind === "system") await db.query(`INSERT INTO own_comments (comment_id, ticket) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [c.id, ch.ticket]);
      await db.query(
        `INSERT INTO chat_messages (ts, author, author_kind, recipients, text, deliveries, source, source_ref) VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7,$8)`,
        [c.created_at, row.author, row.kind, json(row.recipients), row.text, json(row.deliveries), row.source, row.ref],
      );
      n++;
    }
    console.log(`chat history: ${n} messages from ${ch.ticket}`);
  }
}

// 5. re-read Linear on next start
const cursor = new Date(Date.now() - hours * 3600e3).toISOString();
await db.query(`INSERT INTO kv (key, value) VALUES ('linear:cursor', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [cursor]);
await db.query(`INSERT INTO kv (key, value) VALUES ('linear:chat_cursor', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [new Date().toISOString()]);
await db.close();
console.log(`done: next hub start re-reads Linear from ${cursor}. Remember to re-add memory entries if needed.`);
