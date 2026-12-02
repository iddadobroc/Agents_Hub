import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { Chat } from "../src/chat/chat.js";
import { TicketRouter, ticketsIn, wantsAssignment, type RoutingIssue, type RoutingLinear } from "../src/chat/assign.js";

const A1 = "owner@example.com", A2 = "owner-2@example.com";
let db: Db, hub: Hub, chat: Chat, linear: ReturnType<typeof fakeLinear>;

function fakeLinear() {
  const issues = new Map<string, RoutingIssue>();
  const labels: Record<string, string> = { "cursor-bot-neon": "L-neon", "grok-me-founders": "L-f1", "grok-me-founders-2": "L-f2", "grok-me2-founders-2": "L-2f2", "grok-me2-enhancement": "L-2e" };
  const updates: { id: string; input: any }[] = [];
  const api: RoutingLinear = {
    async issueForRouting(id) { return issues.get(id) ?? null; },
    async labelId(name) { return labels[name] ?? null; },
    async userId(email) { return email === A1 ? "U1" : email === A2 ? "U2" : null; },
    async updateIssue(id, input) { updates.push({ id, input }); },
  };
  const add = (identifier: string, statusType: string, assigneeEmail: string | null, labelNames: string[]) =>
    issues.set(identifier, { id: "id-" + identifier, identifier, team: "BOT", statusType, status: statusType === "started" ? "In Progress" : statusType === "completed" ? "Done" : "Todo", assigneeEmail, labels: labelNames.map((n) => ({ id: labels[n] ?? "L-" + n, name: n })) });
  return { api, add, updates };
}

beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  hub = new Hub(db, { async postComment() { return "c1"; } }, { myAccounts: [A1, A2] });
  chat = new Chat(hub);
  await chat.setChannel({ account: A1, label: "Grok1", ticket: "BOT-1001", deliver: false });
  await chat.setChannel({ account: A2, label: "Grok2", ticket: "BOT-1002", deliver: false });
  await chat.setChannel({ account: "cursor-bot-neon", label: "Neon", transport: "cursor", deliver: false });
  await hub.upsertTicket({ identifier: "BOT-1001", title: "chat 1", labels: ["grok-me", "recurring-job"] });
  await hub.upsertTicket({ identifier: "BOT-1002", title: "chat 2", labels: ["grok-me2", "recurring-job"] });
  await db.query(`INSERT INTO kv (key, value) VALUES ('linear:bot_labels', $1)`, [JSON.stringify({
    "grok-me": "Grok Bot Orchestrator (owner: X)", "grok-me-founders": "Founders Bot 1 (owner: X)", "grok-me-founders-2": "Founders Bot 2 (owner: X)",
    "grok-me2": "Grok Bot Orchestrator 2, account 2", "grok-me2-founders-2": "Founders Bot 2, account 2 (owner: X)", "grok-me2-enhancement": "Enhancement Bot, account 2 (owner: X)",
  })]);
  linear = fakeLinear();
  chat.router = new TicketRouter(hub, linear.api, { teamKeys: ["BOT", "BOTDEV"], cursorBots: [{ id: "cursor-bot-neon", display: "Neon Bot", label: "Neon", account: A1 }] });
});
afterEach(async () => { await db.close(); });

const notes = async () => (await chat.list({ limit: 50 })).filter((m) => m.author_kind === "system").map((m) => m.text);

describe("ticket routing from the chat", () => {
  it("spots tickets and assignment intent", () => {
    expect(ticketsIn("start BOT-12 and bot-13, then BOT-12")).toEqual(["BOT-12"]);
    expect(wantsAssignment("Avvia BOT-1 per favore")).toBe(true);
    expect(wantsAssignment("how is BOT-1 going?")).toBe(false);
    expect(wantsAssignment("don't start BOT-1 yet")).toBe(false);
  });

  it("gives a Todo ticket to a Cursor bot: assignee + its label, other bot labels removed", async () => {
    linear.add("BOT-50", "unstarted", A2, ["add", "grok-me-founders"]);
    await chat.post({ author: "davide", kind: "human", text: "Start BOT-50 please", recipients: ["cursor-bot-neon"] });
    expect(linear.updates).toEqual([{ id: "id-BOT-50", input: { assigneeId: "U1", addedLabelIds: ["L-neon"], removedLabelIds: ["L-f1"] } }]);
    expect((await notes())[0]).toMatch(/Neon \(cursor-bot-neon\)[\s\S]*BOT-50: set assignee owner, label cursor-bot-neon, removed grok-me-founders/);
  });

  it("names a Grok bot by display name and uses the account's own labels", async () => {
    linear.add("BOT-60", "unstarted", null, []);
    await chat.post({ author: "davide", kind: "human", text: "dai BOT-60 a Founders Bot 2", recipients: [A2] });
    expect(linear.updates[0].input).toEqual({ assigneeId: "U2", addedLabelIds: ["L-2f2"] });
  });

  it("without a bot named, sets only the assignee and leaves the label to the orchestrator", async () => {
    linear.add("BOT-61", "unstarted", null, []);
    await chat.post({ author: "davide", kind: "human", text: "assign BOT-61", recipients: [A1] });
    expect(linear.updates[0].input).toEqual({ assigneeId: "U1" });
    expect((await notes())[0]).toMatch(/label left to the orchestrator/);
  });

  it("never moves running or finished work, and ignores messages without intent", async () => {
    linear.add("BOT-70", "started", A1, ["grok-me-founders"]);
    linear.add("BOT-71", "completed", A1, ["cursor-bot-neon"]);
    linear.add("BOT-72", "unstarted", null, []);
    await chat.post({ author: "davide", kind: "human", text: "start BOT-70 and BOT-71", recipients: ["cursor-bot-neon"] });
    await chat.post({ author: "davide", kind: "human", text: "how is BOT-72 going?", recipients: ["cursor-bot-neon"] });
    await chat.post({ author: "claude", kind: "claude", text: "start BOT-72", recipients: ["cursor-bot-neon"] });
    expect(linear.updates).toEqual([]);
    const [n] = await notes();
    expect(n).toMatch(/BOT-70: In Progress with grok-me-founders: not moved/);
    expect(n).toMatch(/BOT-71: Done: not re-opened/);
  });

  it("refuses a label of another account and several bot recipients", async () => {
    linear.add("BOT-80", "unstarted", null, []);
    await chat.post({ author: "davide", kind: "human", text: "start BOT-80 with grok-me-founders-2", recipients: [A2] });
    await chat.post({ author: "davide", kind: "human", text: "start BOT-80", recipients: [A1, "cursor-bot-neon"] });
    expect(linear.updates).toEqual([]);
    const ns = await notes();
    expect(ns[0]).toMatch(/grok-me-founders-2 is not a bot of Grok2/);
    expect(ns[1]).toMatch(/several bots addressed/);
  });

  it("targets a Bot ID for the MCP tool", async () => {
    const channels = await chat.channels();
    expect(await chat.router!.targetForLabel("grok-me2-enhancement", channels)).toEqual({ account: A2, label: "grok-me2-enhancement", name: "Enhancement Bot" });
    expect(await chat.router!.targetForLabel("cursor-bot-neon", channels)).toMatchObject({ account: A1, label: "cursor-bot-neon" });
    expect(await chat.router!.targetForLabel("grok-unknown", channels)).toBeNull();
  });
});
