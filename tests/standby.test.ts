import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { Chat, type ChatMessage, type Channel } from "../src/chat/chat.js";
import { ClaudeRunner } from "../src/chat/runner.js";
import { Standby, USAGE_LIMIT_RE, resetFromError, outUntilFromLimits } from "../src/chat/standby.js";
import { chatIdentity } from "../src/mcp/server.js";

const A2 = "owner-2@example.com", ASTRA = "cursor-owner-astra";
let db: Db, hub: Hub, chat: Chat, sent: { msg: ChatMessage; to: string }[];

beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  hub = new Hub(db, { async postComment() { return "c1"; } }, { myAccounts: [A2] });
  chat = new Chat(hub);
  chat.wakeDelayMs = 0;
  sent = [];
  chat.cursor = { async deliver(msg: ChatMessage, _ch: Channel, _from: string, to: string) { sent.push({ msg, to }); return { status: "posted", via: "cursor new agent" }; } };
  await chat.setChannel({ account: A2, label: "Grok2", ticket: "BOT-1002" });
  await chat.setChannel({ account: ASTRA, label: "Astra", transport: "cursor" });
});
afterEach(async () => { await db.close(); });

const mkRunner = (exec: () => Promise<string>) => {
  const runner = new ClaudeRunner(hub, chat, { exe: null, cwd: ".", model: "claude-opus-5-5", maxRunsPerHour: 50, timeoutMs: 10_000, exec: async () => exec() });
  const standby = new Standby(hub, chat, { bot: ASTRA, defaultMode: "auto", maxGrokPerHour: 1 });
  runner.standby = standby;
  standby.onBack = () => runner.kick("decision");
  chat.onMessage = (m) => runner.notify(m);
  return { runner, standby };
};
const tick = () => new Promise((r) => setTimeout(r, 30));

describe("standby orchestrator", () => {
  it("reads usage-limit errors and rejected plan windows", () => {
    expect(USAGE_LIMIT_RE.test("Claude AI usage limit reached|1797260400")).toBe(true);
    expect(USAGE_LIMIT_RE.test("You've hit your limit · resets 5pm")).toBe(true);
    expect(USAGE_LIMIT_RE.test("Overloaded")).toBe(false);
    expect(resetFromError("Claude AI usage limit reached|1797260400")).toBe(new Date(1797260400e3).toISOString());
    const future = new Date(Date.now() + 3600e3).toISOString();
    const l = { five_hour: { used_pct: 100, resets_at: future, status: "rejected" }, seven_day: { used_pct: 40, resets_at: future, status: "allowed" }, credits: null, checked_at: "", source: "chat" as const };
    expect(outUntilFromLimits(l)).toBe(future);
    expect(outUntilFromLimits({ ...l, five_hour: { ...l.five_hour, status: "allowed_warning" } })).toBeNull();
  });

  it("hands the message to Astra when Claude runs out of usage, then the next ones until Claude is back", async () => {
    let out = true;
    const { runner, standby } = mkRunner(async () => out
      ? JSON.stringify({ type: "result", is_error: true, result: "Claude AI usage limit reached|" + Math.floor(Date.now() / 1000 + 3600) })
      : JSON.stringify({ type: "result", is_error: false, result: "NO_REPLY", session_id: "s" }));
    runner.kick = () => {}; // run by hand
    const first = (await chat.post({ author: "owner", kind: "human", text: "Claude, status of BOT-1?", recipients: ["claude"] }))!;
    await tick();
    await runner.run();
    expect(sent).toHaveLength(1);
    expect(sent[0].msg.id).toBe(first.id);
    expect(sent[0].msg.text).toMatch(/^\*\*STANDBY ORCHESTRATOR\*\*/);
    expect(sent[0].msg.text).toContain("Claude, status of BOT-1?");
    expect((await chat.list()).some((m) => /Claude has no usage left/.test(m.text))).toBe(true);
    expect(await standby.active()).toBe(true);

    // Next messages for Claude: straight to Astra, no Claude run.
    let kicks = 0;
    runner.kick = () => { kicks++; };
    await chat.post({ author: "owner", kind: "human", text: "e il ticket BOT-2?" });
    await chat.post({ author: A2, kind: "grok", text: "@claude ruling on Example Co?", recipients: ["claude"] });
    await chat.post({ author: A2, kind: "grok", text: "@claude another one", recipients: ["claude"] }); // over the cap of 1
    await chat.post({ author: ASTRA, kind: "grok", text: "@claude For Claude: directive to grok2", recipients: ["claude"] }); // no loop
    await chat.post({ author: "owner", kind: "human", text: "Decision D-5 → merge", meta: { decision: 5 } });
    await tick();
    expect(kicks).toBe(0);
    expect(sent.map((s) => s.msg.text.split("---").pop()!.trim())).toEqual(["Claude, status of BOT-1?", "e il ticket BOT-2?", "@claude ruling on Example Co?"]);
    expect((await chat.list()).some((m) => /^Standby cap:/.test(m.text))).toBe(true);

    // The limit resets: Claude answers again, gets the handover and the deferred decision.
    await hub.db.query(`UPDATE kv SET value = jsonb_set(value::jsonb, '{until}', to_jsonb($1::text))::text WHERE key = 'claude:out'`, [new Date(Date.now() - 1000).toISOString()]);
    out = false;
    await chat.post({ author: "owner", kind: "human", text: "ci sei?" });
    await tick();
    expect(kicks).toBeGreaterThanOrEqual(2); // the message + the decision left for Claude
    expect(await standby.lastWindow()).not.toBeNull();
    runner.kick = () => {};
    await runner.run();
    expect(await standby.lastWindow()).toBeNull(); // handover done
    expect((await chat.list()).some((m) => /Claude is available again/.test(m.text))).toBe(true);
  });

  it("mode on relays everything, mode off never; the owner's pause stops the standby too", async () => {
    const { runner, standby } = mkRunner(async () => "{}");
    let kicks = 0;
    runner.kick = () => { kicks++; };
    await standby.setMode("on");
    await chat.post({ author: "owner", kind: "human", text: "one" });
    await tick();
    expect([kicks, sent.length]).toEqual([0, 1]);
    await standby.setMode("off");
    await chat.post({ author: "owner", kind: "human", text: "two" });
    await tick();
    expect([kicks, sent.length]).toEqual([1, 1]);
    await standby.setMode("on");
    runner.setPaused(true);
    await chat.post({ author: "owner", kind: "human", text: "three" });
    await tick();
    expect([kicks, sent.length]).toEqual([1, 1]);
  });

  it("an orchestrator other than Claude posts under its own chat name", async () => {
    expect(await chatIdentity(chat, "claude-orchestrator")).toEqual({ author: "claude", kind: "claude" });
    expect(await chatIdentity(chat, "astra-orchestrator")).toEqual({ author: ASTRA, kind: "grok" });
    // Its message reaches Grok2 when it names it, and never its own cloud agent.
    const m = (await chat.post({ author: ASTRA, kind: "grok", text: "@grok2 hold BOT-7", recipients: [A2], meta: { orchestrator: "astra-orchestrator" } }))!;
    expect(m.deliveries[A2]?.status).toBe("posted");
    expect(m.deliveries[ASTRA]).toBeUndefined();
    expect((await chat.list()).at(-1)!.author_name).toBe("Astra");
  });
});
