import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { Chat } from "../src/chat/chat.js";
import { ClaudeRunner, chatToolsFor, OWNER_EXTRA_TOOLS } from "../src/chat/runner.js";
import { ingestIssue } from "../src/linear/sync.js";
import { createApp } from "../src/app.js";
import type { LinearIssue } from "../src/linear/client.js";

const A1 = "owner@example.com", A2 = "owner-2@example.com";
let db: Db, hub: Hub, chat: Chat;
let posted: { ticket: string; body: string }[];

beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  posted = [];
  hub = new Hub(db, { async postComment(ticket, body) { posted.push({ ticket, body }); return "c" + posted.length; } }, { myAccounts: [A1, A2] });
  chat = new Chat(hub);
  hub.chatIngest = (t, c) => chat.ingestLinearComment(t, c, [A1, A2]);
  await chat.setChannel({ account: A1, label: "Grok1", ticket: "BOT-1001", deliver: false });
  await chat.setChannel({ account: A2, label: "Grok2", ticket: "BOT-1002", deliver: true });
});
afterEach(async () => { await db.close(); });

const channelIssue = (identifier: string, comments: LinearIssue["comments"]): LinearIssue => ({
  linear_id: "u-" + identifier, identifier, title: "Agents Hub – chat", url: "https://linear.app/x", updated_at: new Date().toISOString(),
  description: null, status: "In Progress", status_type: "started", team: "BOT", assignee: "owner-2", assignee_email: A2,
  parent: null, labels: ["recurring-job", "grok-owner"], comments,
});

describe("chat delivery", () => {
  it("posts to active Grok channels and queues for a paused account until it is resumed", async () => {
    const m = (await chat.post({ author: "owner", kind: "human", text: "Start BOT-3010 with Founders Bot 1." }))!;
    expect(posted).toHaveLength(1);
    expect(posted[0].ticket).toBe("BOT-1002");
    expect(posted[0].body).toMatch(new RegExp(`^\\*\\*HUB CHAT #${m.id}\\*\\* · Owner → everyone`));
    expect(m.deliveries[A2].status).toBe("posted");
    expect(m.deliveries[A1]).toMatchObject({ status: "queued", reason: "Grok1 paused" });

    expect(await chat.setDeliver(A1, true)).toBe(1);
    expect(posted.at(-1)!.ticket).toBe("BOT-1001");
    expect((await chat.list()).at(-1)!.deliveries[A1].status).toBe("posted");
  });

  it("holds a review digest until Owner's next message to that Grok, without a wake-up of its own", async () => {
    const wakes: unknown[] = [];
    chat = new Chat(hub, async (_wh, payload) => { wakes.push(payload); });
    chat.webhooks[A2] = { url: "https://example.test/wake", auth: "bearer" };
    chat.wakeDelayMs = 0;
    const digest = (await chat.post({ author: "claude", kind: "claude", text: "Digest: Founders Bot 1 added an advisor as founder.", recipients: await chat.resolveRecipients(["grok2"]), hold: true }))!;
    expect(digest.deliveries[A2]).toMatchObject({ status: "held" });
    expect(posted).toHaveLength(0);
    expect(wakes).toHaveLength(0);

    await chat.post({ author: "owner", kind: "human", text: "Start BOT-3006.", recipients: await chat.resolveRecipients(["grok2"]) });
    expect(posted.map((p) => p.body.split("\n")[0])).toEqual([`**HUB CHAT #${digest.id}** · Claude → Grok2`, expect.stringMatching(/Owner → Grok2/)]);
    expect(wakes).toHaveLength(1); // only Owner's message wakes the Grok
  });

  it("a Linear-only bot (Dot) gets only messages that name it, and its replies are recognised by the Bot ID line", async () => {
    await chat.setChannel({ account: "gpt-owner-dot", label: "Dot", ticket: "BOT-1003", transport: "linear-bot" });
    await chat.post({ author: "owner", kind: "human", text: "Morning everyone." });
    expect(posted.map((p) => p.ticket)).toEqual(["BOT-1002"]); // Grok2 only: Dot is not in "everyone"
    const m = (await chat.post({ author: "owner", kind: "human", text: "Dot, start BOT-3020.", recipients: await chat.resolveRecipients(["dot"]) }))!;
    expect(posted.at(-1)!.ticket).toBe("BOT-1003");
    expect(m.deliveries["gpt-owner-dot"]).toMatchObject({ status: "posted" });
    // Dot posts as the owner's Linear user: the Bot ID line makes it Dot's message, not the owner's.
    const reply = await chat.ingestLinearComment("BOT-1003", { id: "d1", body: "Bot ID: gpt-owner-dot\n@claude BOT-3020 claimed, starting row 1.", created_at: new Date().toISOString(), author_email: A1 }, [A1, A2]);
    expect(reply).toMatchObject({ author: "gpt-owner-dot", author_kind: "grok", recipients: ["claude"], text: "BOT-3020 claimed, starting row 1." });
    const owner = await chat.ingestLinearComment("BOT-1003", { id: "d2", body: "Thanks, go on.", created_at: new Date().toISOString(), author_email: A1 }, [A1, A2]);
    expect(owner).toMatchObject({ author: "owner", author_kind: "human" });
  });

  it("sends a held message on Send now", async () => {
    const m = (await chat.post({ author: "claude", kind: "claude", text: "Digest.", recipients: await chat.resolveRecipients(["grok2"]), hold: true }))!;
    expect(await chat.sendHeld(m.id)).toBe(1);
    expect((await chat.list()).find((x) => x.id === m.id)!.deliveries[A2].status).toBe("posted");
  });

  it("never sends system notes to Linear", async () => {
    const m = (await chat.post({ author: "owner", kind: "system", text: "Grok1 paused." }))!;
    expect(posted).toEqual([]);
    expect(m.deliveries).toEqual({});
    await chat.setDeliver(A1, true);
    expect(posted).toEqual([]);
  });

  it("addresses only the chosen participants", async () => {
    await chat.post({ author: "claude", kind: "claude", text: "Owner only.", recipients: await chat.resolveRecipients(["owner"]) });
    expect(posted).toHaveLength(0);
    await chat.post({ author: "owner", kind: "human", text: "Grok2 only.", recipients: await chat.resolveRecipients(["grok2"]) });
    expect(posted.map((p) => p.ticket)).toEqual(["BOT-1002"]);
    await expect(chat.resolveRecipients(["grok9"])).rejects.toThrow(/Unknown chat participant/);
  });
});

describe("webhook wake-ups", () => {
  it("wakes the Grok routine right after posting, never for queued messages, and records failures", async () => {
    const calls: { url: string; payload: any }[] = [];
    let fail = false;
    const c2 = new Chat(hub, async (wh, payload) => { calls.push({ url: wh.url, payload }); if (fail) throw new Error("HTTP 500"); });
    c2.wakeDelayMs = 0;
    c2.webhooks[A2] = { url: "https://hooks.example/grok2", key: "k", auth: "bearer" };
    c2.webhooks[A1] = { url: "https://hooks.example/grok1", key: "k" };

    const m = (await c2.post({ author: "claude", kind: "claude", text: "Start BOT-3010 with grok-owner-founders now." }))!;
    expect(calls).toHaveLength(1); // Grok1 is paused: queued, not woken
    expect(calls[0]).toMatchObject({ url: "https://hooks.example/grok2", payload: { event: "hub_chat_message", ticket: "BOT-1002", message_id: m.id, from: "Claude" } });
    expect(m.deliveries[A2]).toMatchObject({ status: "posted", wake: "ok" });
    expect(m.deliveries[A1].status).toBe("queued");

    fail = true;
    const m2 = (await c2.post({ author: "owner", kind: "human", text: "again", recipients: [A2] }))!;
    expect(m2.deliveries[A2]).toMatchObject({ status: "posted", wake: "failed", wake_error: "HTTP 500" });
  });

  it("builds the request for each auth style", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => { seen.push({ url: String(url), headers: init.headers }); return new Response("ok"); }) as any;
    try {
      const { callWebhook } = await import("../src/chat/chat.js");
      await callWebhook({ url: "https://h/x", key: "s1" }, {});
      await callWebhook({ url: "https://h/x", key: "s2", auth: "header:X-Grok-Key" }, {});
      await callWebhook({ url: "https://h/x?a=1", key: "s3", auth: "query:token" }, {});
    } finally { globalThis.fetch = orig; }
    expect(seen[0].headers.authorization).toBe("Bearer s1");
    expect(seen[1].headers["X-Grok-Key"]).toBe("s2");
    expect(seen[2].url).toBe("https://h/x?a=1&token=s3");
  });
});

describe("Linear → chat", () => {
  it("turns Grok orchestrator comments on its channel ticket into chat messages, with @mentions", async () => {
    const mine = (await chat.post({ author: "owner", kind: "human", text: "Hi Grok2" }))!;
    const now = new Date().toISOString();
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "m1", body: posted[0].body, created_at: now, author: "Owner One", author_email: A1 }, // our own mirror: skipped
      { id: "g1", body: "@claude Founders Bot 1 started BOT-3010.", created_at: now, author: "owner-2", author_email: A2 },
      { id: "g2", body: "Status: 3 bots idle.", created_at: now, author: "owner-2", author_email: A2 },
      { id: "d1", body: "I'll check it later.", created_at: now, author: "Owner One", author_email: A1 },
    ]));
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "g1", body: "@claude Founders Bot 1 started BOT-3010.", created_at: now, author: "owner-2", author_email: A2 },
    ])); // idempotent
    const msgs = await chat.list();
    expect(msgs.map((m) => [m.author, m.author_kind])).toEqual([
      ["owner", "human"], [A2, "grok"], [A2, "grok"], ["owner", "human"],
    ]);
    expect(msgs[0].id).toBe(mine.id);
    expect(msgs[1]).toMatchObject({ recipients: ["claude"], text: "Founders Bot 1 started BOT-3010.", author_name: "Grok2" });
    // A Grok's message is not mirrored to the other Grok unless it names it.
    expect(posted.filter((p) => p.ticket === "BOT-1001")).toHaveLength(0);
    expect(msgs[1].deliveries).toEqual({});
  });

  it("never echoes a Linear comment back to Linear", async () => {
    await chat.setDeliver(A1, true);
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "e1", body: "Owner typing directly on Grok2's channel", created_at: new Date().toISOString(), author: "Owner One", author_email: A1 },
      { id: "e2", body: "Grok2 reply to everyone", created_at: new Date().toISOString(), author: "owner-2", author_email: A2 },
      { id: "e3", body: "@grok1 please take over BOT-9", created_at: new Date().toISOString(), author: "owner-2", author_email: A2 },
    ]));
    expect(posted.map((p) => p.ticket)).toEqual(["BOT-1001"]); // only the explicit @grok1 mention travels
    expect((await chat.list()).map((m) => m.author)).toEqual(["owner", A2, A2]);
  });

  it("never re-reads its own comments, even after they are edited", async () => {
    await chat.post({ author: "owner", kind: "human", text: "To Grok2", recipients: [A2] });
    const commentId = (await chat.list())[0].deliveries[A2].comment_id!;
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: commentId, body: "_edited: please ignore_", created_at: new Date().toISOString(), author: "Owner One", author_email: A1 },
    ]));
    expect(await chat.list()).toHaveLength(1);
  });

  it("ignores other users and other tickets", async () => {
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "x1", body: "hello", created_at: new Date().toISOString(), author: "Colleague", author_email: "colleague@example.com" },
    ]));
    await ingestIssue(hub, channelIssue("BOT-5555", [
      { id: "x2", body: "not a channel", created_at: new Date().toISOString(), author: "owner-2", author_email: A2 },
    ]));
    expect(await chat.list()).toEqual([]);
  });
});

describe("Claude runner", () => {
  it("gives the Slack/Drive/Sheets/Slite tier only to runs started by the owner, read-only BigQuery to all", () => {
    const bq = "mcp__claude_ai_Google_Cloud_BigQuery__execute_sql_readonly";
    const slackPrivate = "mcp__claude_ai_Slack__slack_search_public_and_private";
    expect(chatToolsFor(true)).toContain(bq);
    expect(chatToolsFor(true)).not.toContain(slackPrivate);
    expect(chatToolsFor(true).some((t) => OWNER_EXTRA_TOOLS.includes(t))).toBe(false);
    expect(chatToolsFor(false)).toEqual(expect.arrayContaining([bq, slackPrivate]));
    // Never sending on Slack, never shell/file edits.
    expect(chatToolsFor(false)).not.toContain("mcp__claude_ai_Slack__slack_send_message");
    expect(chatToolsFor(false).some((t) => ["Edit", "Write", "Bash"].includes(t))).toBe(false);
  });

  it("answers Owner's messages and Groks that tag @claude, with the configured model and hub tools", async () => {
    const calls: string[][] = [];
    const runner = new ClaudeRunner(hub, chat, {
      exe: null, cwd: ".", model: "claude-sonnet-5-5", maxRunsPerHour: 5, timeoutMs: 10_000,
      exec: async (args) => {
        calls.push(args);
        await chat.post({ author: "claude", kind: "claude", text: "On it: asked Grok2 to start Founders Bot 1.", recipients: [] });
        return JSON.stringify({ result: "done", session_id: "s1", total_cost_usd: 0.01, is_error: false });
      },
    });
    let kicks = 0;
    runner.kick = () => { kicks++; };
    chat.onMessage = (m) => runner.notify(m);

    await chat.post({ author: "owner", kind: "human", text: "Start the test ticket" });
    await chat.post({ author: "owner", kind: "human", text: "Only for Grok2", recipients: [A2] });
    await chat.post({ author: "owner", kind: "system", text: "Grok1 paused." });
    await chat.post({ author: A2, kind: "grok", text: "@claude hi", recipients: ["claude"] });
    await chat.post({ author: "owner", kind: "human", text: "Claude, status?", recipients: ["claude"] });
    await new Promise((r) => setTimeout(r, 50)); // the Grok check is async
    expect(kicks).toBe(3);

    await runner.run();
    expect(calls[0]).toEqual(expect.arrayContaining(["-p", "--model", "claude-sonnet-5-5", "--allowedTools", "mcp__agents-hub"]));
    expect(calls[0][calls[0].indexOf("--effort") + 1]).toBe("high"); // pinned default, not the user's settings
    expect(runner.state.lastCostUsd).toBe(0.01);
    // Same UTC day → the next run resumes the session.
    await runner.run();
    expect(calls[1]).toEqual(expect.arrayContaining(["--resume", "s1"]));
  });

  it("never answers history read back from Linear, and its fallback reply goes to Owner only", async () => {
    let kicks = 0;
    const runner = new ClaudeRunner(hub, chat, {
      exe: null, cwd: ".", model: "claude-sonnet-5-5", maxRunsPerHour: 5, timeoutMs: 10_000,
      exec: async () => JSON.stringify({ result: "Only for Owner.", session_id: "x", is_error: false }),
    });
    const realKick = runner.kick.bind(runner);
    runner.kick = () => { kicks++; };
    chat.onMessage = (m) => runner.notify(m);
    // An old Linear comment by Owner's user (e.g. re-read after a rebuild): no reply.
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "old1", body: "something Owner typed hours ago", created_at: new Date(Date.now() - 2 * 3600e3).toISOString(), author: "Owner One", author_email: A1 },
    ]));
    expect(kicks).toBe(0);
    // A fresh one does trigger.
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "new1", body: "a question typed just now on Linear", created_at: new Date().toISOString(), author: "Owner One", author_email: A1 },
    ]));
    expect(kicks).toBe(1);
    runner.kick = realKick;
    await runner.run();
    const reply = (await chat.list()).at(-1)!;
    expect(reply).toMatchObject({ author: "claude", recipients: ["owner"] });
    expect(posted).toEqual([]); // nothing reached the Grok channels
  });

  it("reads @claude after a Bot ID line, caps Claude-Grok exchanges without Owner, and stays silent while paused", async () => {
    const { setClaudePaused } = await import("../src/chat/pause.js");
    let kicks = 0;
    const runner = new ClaudeRunner(hub, chat, { exe: null, cwd: ".", model: "claude-sonnet-5-5", maxRunsPerHour: 50, maxGrokRepliesPerHour: 4, timeoutMs: 10_000, exec: async () => "{}" });
    runner.kick = () => { kicks++; };
    chat.onMessage = (m) => runner.notify(m);
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "g1", body: "Bot ID: grok-owner\n@claude BOT-3011 claimed. Any ruling on Example Co?", created_at: new Date().toISOString(), author: "owner-2", author_email: A2 },
    ]));
    const g = (await chat.list()).at(-1)!;
    expect(g).toMatchObject({ author: A2, author_kind: "grok", recipients: ["claude"] });
    await new Promise((r) => setTimeout(r, 50));
    expect(kicks).toBe(1);

    // 4 Claude replies to Grok2 in the last hour without Owner → the next @claude doesn't start a run.
    for (let i = 0; i < 4; i++) await chat.post({ author: "claude", kind: "claude", text: `reply ${i}`, recipients: [A2] });
    await chat.post({ author: A2, kind: "grok", text: "@claude again", recipients: ["claude"] });
    await new Promise((r) => setTimeout(r, 50));
    expect(kicks).toBe(1);
    const notes = (await chat.list()).filter((m) => /^Anti-loop:/.test(m.text));
    expect(notes).toHaveLength(1); // Owner is told once, in the chat
    expect(notes[0]).toMatchObject({ author: "claude", recipients: ["owner"] });
    expect(notes[0].text).toContain("4 mie risposte");
    // Owner writes (to Grok2) → the counter restarts.
    await chat.post({ author: "owner", kind: "human", text: "go on", recipients: [A2] });
    await chat.post({ author: A2, kind: "grok", text: "@claude question", recipients: ["claude"] });
    await new Promise((r) => setTimeout(r, 50));
    expect(kicks).toBe(2);

    // Paused by Owner: nothing starts, not even his own messages.
    await setClaudePaused(hub.db, true);
    runner.setPaused(true);
    await chat.post({ author: "owner", kind: "human", text: "Claude?", recipients: ["claude"] });
    await chat.post({ author: A2, kind: "grok", text: "@claude ping", recipients: ["claude"] });
    await new Promise((r) => setTimeout(r, 50));
    expect(kicks).toBe(2);
  });

  it("uses the model and effort Owner picked for his message, and the defaults for a Grok's", async () => {
    const calls: string[][] = [];
    const runner = new ClaudeRunner(hub, chat, { exe: null, cwd: ".", model: "claude-opus-5-5", effort: "high", maxRunsPerHour: 50, timeoutMs: 10_000,
      exec: async (args) => { calls.push(args); return JSON.stringify({ result: "NO_REPLY", session_id: "s", is_error: false }); } });
    runner.kick = () => {};
    await chat.post({ author: "owner", kind: "human", text: "Think hard", recipients: ["claude"], meta: { model: "claude-sonnet-5-5", effort: "max" } });
    await runner.run();
    expect(calls[0][calls[0].indexOf("--model") + 1]).toBe("claude-sonnet-5-5");
    expect(calls[0][calls[0].indexOf("--effort") + 1]).toBe("max");
    await chat.post({ author: A2, kind: "grok", text: "@claude question", recipients: ["claude"] });
    await runner.run();
    expect(calls[1][calls[1].indexOf("--model") + 1]).toBe("claude-opus-5-5");
    expect(calls[1][calls[1].indexOf("--effort") + 1]).toBe("high");
    // Owner changes "Replies to Groks" in Mission Control.
    const { setGrokReplySettings } = await import("../src/chat/pause.js");
    await setGrokReplySettings(hub.db, { model: "claude-opus-5-5", effort: "xhigh" });
    await chat.post({ author: A2, kind: "grok", text: "@claude another", recipients: ["claude"] });
    await runner.run();
    expect(calls[2][calls[2].indexOf("--effort") + 1]).toBe("xhigh");
  });

  it("never posts a directive on a chat channel ticket, and never reads a HUB DIRECTIVE as a chat message", async () => {
    const bot = await hub.ensureAgent("grok-owner-founders@owner-2", { linear_label: "grok-owner-founders" });
    // The bot's latest activity is a usage report on the channel ticket BOT-1002, before that it worked on BOT-77.
    await hub.addEvent({ agentId: bot.id, ticket: "BOT-77", type: "checkpoint", body: "rows 1-5", source: "linear", ts: new Date(Date.now() - 60e3) });
    await hub.addEvent({ agentId: bot.id, ticket: "BOT-1002", type: "usage", body: "usage report", source: "linear" });
    const d = await hub.issueDirective({ from: null, toAgentId: bot.id, ticket: null, text: "Add the missing co-founder.", kind: "correction" });
    expect(d.delivery).toBe("posted");
    expect(posted.at(-1)!.ticket).toBe("BOT-77");
    // A directive comment that does sit on a channel ticket (old data) is not a chat message.
    const before = (await chat.list()).length;
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "dir1", body: "**HUB DIRECTIVE #8** → `grok-owner-founders` (account owner-2) · correction\n\nAdd her.", created_at: new Date().toISOString(), author: "Owner One", author_email: A1 },
    ]));
    expect((await chat.list()).length).toBe(before);
  });

  it("reads @mentions in the middle of a Grok message, including names chained with a slash", async () => {
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: "mid1", body: "Account 2 follow-ups done. @claude / Grok1: are BOT-3007 A and B finished?", created_at: new Date().toISOString(), author: "owner-2", author_email: A2 },
      { id: "mid2", body: "Status: wrote to support@claude.ai about it.", created_at: new Date().toISOString(), author: "owner-2", author_email: A2 },
    ]));
    const [a, b] = (await chat.list()).slice(-2);
    expect(a.recipients.sort()).toEqual(["claude", A1].sort());
    expect(b.recipients).toEqual([]); // an email address is not a mention
  });

  it("never re-reads a comment the hub posted, after its delivery record is gone", async () => {
    await chat.post({ author: "owner", kind: "human", text: "To Grok2", recipients: [A2] });
    const commentId = (await chat.list())[0].deliveries[A2].comment_id!;
    await db.query(`UPDATE chat_messages SET deliveries = '{}'`); // e.g. lost in a rebuild
    await ingestIssue(hub, channelIssue("BOT-1002", [
      { id: commentId, body: "_edited notice_", created_at: new Date().toISOString(), author: "Owner One", author_email: A1 },
    ]));
    expect(await chat.list()).toHaveLength(1);
  });

  it("uses the model Owner picked, logs each run, and resumes only with the same model", async () => {
    const calls: string[][] = [];
    const runner = new ClaudeRunner(hub, chat, {
      exe: null, cwd: ".", model: "claude-sonnet-5-5", maxRunsPerHour: 5, timeoutMs: 10_000,
      exec: async (args) => {
        calls.push(args);
        return JSON.stringify({ result: "ok", session_id: "s-" + calls.length, total_cost_usd: 0.4, is_error: false, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30 } });
      },
    });
    await chat.post({ author: "owner", kind: "human", text: "Use Opus please", meta: { model: "claude-opus-5-5" } });
    await runner.run();
    expect(calls[0]).toEqual(expect.arrayContaining(["--model", "claude-opus-5-5"]));
    await chat.post({ author: "owner", kind: "human", text: "Same model again", meta: { model: "claude-opus-5-5" } });
    await runner.run();
    expect(calls[1]).toEqual(expect.arrayContaining(["--resume", "s-1"]));
    await chat.post({ author: "owner", kind: "human", text: "Now Haiku", meta: { model: "claude-haiku-5-5" } });
    await runner.run();
    expect(calls[2]).toEqual(expect.arrayContaining(["--model", "claude-haiku-5-5"]));
    expect(calls[2]).not.toContain("--resume");
    await chat.post({ author: "owner", kind: "human", text: "Bogus model", meta: { model: "gpt-9" } });
    await runner.run();
    expect(calls[3]).toEqual(expect.arrayContaining(["--model", "claude-sonnet-5-5"]));
    const runs = await db.query<{ model: string; ok: boolean; cost_usd: string; output_tokens: string }>(`SELECT model, ok, cost_usd, output_tokens FROM chat_runs ORDER BY id`);
    expect(runs.map((r) => r.model)).toEqual(["claude-opus-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-sonnet-5-5"]);
    expect(runs.every((r) => r.ok && Number(r.cost_usd) === 0.4 && Number(r.output_tokens) === 20)).toBe(true);
  });

  it("publishes the final text if the session did not post, and reports errors in the chat", async () => {
    let mode: "text" | "error" = "text";
    const runner = new ClaudeRunner(hub, chat, {
      exe: null, cwd: ".", model: "m", maxRunsPerHour: 5, timeoutMs: 10_000,
      exec: async () => mode === "text"
        ? JSON.stringify({ result: "Ciao Owner, tutto fermo.", session_id: "s2", is_error: false })
        : JSON.stringify({ result: "boom", is_error: true }),
    });
    await runner.run();
    expect((await chat.list()).at(-1)).toMatchObject({ author: "claude", author_kind: "claude", text: "Ciao Owner, tutto fermo." });
    mode = "error";
    await runner.run();
    expect((await chat.list()).at(-1)).toMatchObject({ author: "claude", author_kind: "system" });
    expect(runner.state.lastError).toContain("boom");
  });
});

describe("Mission Control API", () => {
  it("serves the live state and accepts Owner's messages", async () => {
    const app = createApp({ hub, chat, baseUrl: "http://localhost:8787" });
    const res = await app.fetch(new Request("http://localhost:8787/api/chat", {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:8787" },
      body: JSON.stringify({ text: "Hello all", to: ["grok2"] }),
    }));
    expect(res.status).toBe(200);
    const withModel = await app.fetch(new Request("http://localhost:8787/api/chat", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Claude, use Opus", to: ["claude"], model: "claude-opus-5-5" }),
    }));
    expect(withModel.status).toBe(200);
    expect((await chat.list()).at(-1)!.meta).toEqual({ model: "claude-opus-5-5" });
    const badModel = await app.fetch(new Request("http://localhost:8787/api/chat", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x", model: "gpt-9" }),
    }));
    expect(badModel.status).toBe(400);
    const live: any = await (await app.fetch(new Request("http://localhost:8787/api/live"))).json();
    expect(live.models.map((m: any) => m.id)).toContain("claude-sonnet-5-5");
    expect(live.orchestrators[0].chat_replies_today).toBe(0);
    expect(Object.keys(live.claude_usage.windows)).toEqual(["five_hour", "today", "week"]);
    expect(live.chat.find((m: any) => m.text === "Hello all")).toMatchObject({ author: "owner", recipient_names: ["Grok2"] });
    expect(live.orchestrators.map((o: any) => o.name)).toEqual(["Claude", "Grok1", "Grok2"]);
    expect(live.orchestrators[1]).toMatchObject({ state: "paused", channel_ticket: "BOT-1001" });
    const html = await (await app.fetch(new Request("http://localhost:8787/"))).text();
    expect(html).toContain("Mission Control");
    const pause = await app.fetch(new Request(`http://localhost:8787/api/channels/${encodeURIComponent(A2)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deliver: false }),
    }));
    expect(pause.status).toBe(200);
    expect((await chat.channels()).find((c) => c.account === A2)!.deliver).toBe(false);
  });
});

describe("chat_post", () => {
  it("lets Claude write to a Grok on its own; holds only on request", async () => {
    const { buildMcpServer } = await import("../src/mcp/server.js");
    void buildMcpServer;
    const app = createApp({ hub, chat, baseUrl: "http://localhost:8787" });
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const orch = await hub.createAgent({ name: "claude-orchestrator", role: "orchestrator" });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost:8787/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${orch.token}` } }, fetch: async (u, i) => app.fetch(new Request(u, i)),
    }));
    const send = async (text: string) => JSON.parse(((await client.callTool({ name: "chat_post", arguments: { text, to: ["grok2"] } })) as any).content[0].text);

    const r1 = await send("Review digest: Founders Bot 1 added an advisor as founder.");
    expect(r1.deliveries[A2].status).toBe("posted");
    expect(posted).toHaveLength(1);
    const r2 = JSON.parse(((await client.callTool({ name: "chat_post", arguments: { text: "Later.", to: ["grok2"], hold: true } })) as any).content[0].text);
    expect(r2.deliveries[A2].status).toBe("held");
  });
});


describe("cost guard", () => {
  it("resumes only a recent session with the same model, at most 3 times in a row", async () => {
    const { shouldResume } = await import("../src/chat/runner.js");
    const now = Date.parse("2026-11-25T16:00:00Z");
    const at = (minAgo: number) => new Date(now - minAgo * 60e3).toISOString();
    expect(shouldResume({ id: "s", model: "m", at: at(5), resumes: 0 }, "m", now)).toBe(true);
    expect(shouldResume({ id: "s", model: "m", at: at(25), resumes: 0 }, "m", now)).toBe(false); // too old: fresh session
    expect(shouldResume({ id: "s", model: "m", at: at(5), resumes: 3 }, "m", now)).toBe(false); // long chain: fresh session
    expect(shouldResume({ id: "s", model: "other", at: at(5) }, "m", now)).toBe(false);
    expect(shouldResume(null, "m", now)).toBe(false);
  });
});

describe("run cap and decision batching", () => {
  it("never caps Owner's own runs, caps Grok-started runs, and turns decision answers into one batched run", async () => {
    const calls: string[][] = [];
    const runner = new ClaudeRunner(hub, chat, { exe: null, cwd: ".", model: "m", maxRunsPerHour: 2, timeoutMs: 10_000,
      exec: async (args) => { calls.push(args); return JSON.stringify({ result: "NO_REPLY", session_id: "s" + calls.length, is_error: false }); } });
    // Owner's messages: 3 runs with a cap of 2, all answered.
    for (let i = 0; i < 3; i++) { await chat.post({ author: "owner", kind: "human", text: "hi " + i, recipients: ["claude"] }); runner.kick("owner"); await runner.run(); }
    expect(calls).toHaveLength(3);
    // Grok-started runs: the 3rd is refused.
    for (let i = 0; i < 3; i++) { runner.kick("grok"); await runner.run(); }
    expect(calls).toHaveLength(5);
    expect((await chat.list()).some((m) => /automatic replies to the Groks per hour/.test(m.text))).toBe(true);
    // A decision answer: the run is told to apply every decided item, not just the latest.
    await chat.post({ author: "owner", kind: "human", text: "Decision D-1 … → Merge", recipients: ["claude"], meta: { decision: 1 } });
    runner.kick("decision"); await runner.run();
    const prompt = calls.at(-1)![calls.at(-1)!.indexOf("-p") + 1];
    expect(prompt).toContain('list_decisions(status:["decided"])');
    expect(prompt).toContain("apply EVERY item");
  });
});
