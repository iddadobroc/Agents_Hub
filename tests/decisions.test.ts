import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { Chat } from "../src/chat/chat.js";
import { ingestIssue } from "../src/linear/sync.js";
import { createApp } from "../src/app.js";
import { fileDecision, decide, dismiss, closeDecision, listDecisions, normaliseOptions } from "../src/core/decisions.js";
import { qualityByWeek, weeklyTotals } from "../src/review/quality.js";
import type { LinearIssue } from "../src/linear/client.js";
import { OWNER_NAME } from "../src/core/owner.js";

const A1 = "owner@example.com", A2 = "owner-2@example.com";
let db: Db, hub: Hub, chat: Chat;
let posted: { ticket: string; body: string }[];

beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  posted = [];
  hub = new Hub(db, { async postComment(ticket, body) { posted.push({ ticket, body }); return "c" + posted.length; } }, { myAccounts: [A1, A2] });
  chat = new Chat(hub);
  await chat.setChannel({ account: A1, label: "Grok1", ticket: "BOT-1001", deliver: true });
  await chat.setChannel({ account: A2, label: "Grok2", ticket: "BOT-1002", deliver: true });
});
afterEach(async () => { await db.close(); });

const issue = (identifier: string, comments: LinearIssue["comments"]): LinearIssue => ({
  linear_id: "u-" + identifier, identifier, title: "Founders batch", url: "https://linear.app/x", updated_at: new Date().toISOString(),
  description: null, status: "In Progress", status_type: "started", team: "BOT", assignee: "Owner One", assignee_email: A1,
  parent: null, labels: ["grok-owner-founders-2"], comments,
});

describe("decisions queue", () => {
  it("Claude asks, Owner answers with a button, Claude gets the answer and closes the item", async () => {
    const { decision: d } = await fileDecision(hub, { askedBy: "claude-orchestrator", title: "Merge e2e_3 into testerarmy?", context: "Same domain e2e.com since Nov.",
      options: [{ key: "merge", label: "Merge" }, { key: "keep", label: "Keep both" }], recommended: "merge", ticket: "bot-3012", category: "merge" });
    expect(d).toMatchObject({ status: "open", recommended: "merge", ticket: "BOT-3012" });

    const seen: any[] = [];
    chat.onMessage = (m) => { seen.push(m); };
    const out = await decide(hub, chat, d.id, "merge", "keep the claimed one");
    expect(out).toMatchObject({ status: "decided", decision: "merge", decision_label: "Merge", decision_note: "keep the claimed one" });
    // The answer is a message from Owner to Claude (starts a Claude run), never posted to a Grok channel.
    expect(seen[0]).toMatchObject({ author: "owner", author_kind: "human", recipients: ["claude"] });
    expect(seen[0].text).toContain(`Decision D-${d.id}`);
    expect(seen[0].text).toContain("→ Merge");
    expect(seen[0].text).toContain(`close_decision(${d.id}`);
    expect(posted).toEqual([]);
    await expect(decide(hub, chat, d.id, "keep")).rejects.toThrow(/already decided/);

    expect((await closeDecision(hub, d.id, "merged, old id logged"))!.status).toBe("done");
    expect(await listDecisions(hub, { status: ["open", "decided"] })).toHaveLength(0);
  });

  it("a Grok bot asks with a hub block; the answer goes to its Grok orchestrator's channel; a decision_done block closes it", async () => {
    const block = { type: "decision", title: "Create FluentIT without a website?", context: "Only a yep.so page.",
      options: ["Create with placeholder website", "Skip it"], recommended: "a", category: "data", priority: "high" };
    await ingestIssue(hub, issue("BOT-3013", [{ id: "q1", body: "Bot ID: grok-owner-founders-2\n```hub\n" + JSON.stringify(block) + "\n```",
      created_at: new Date().toISOString(), author: "Owner One", author_email: A1 }]));
    const [d] = await listDecisions(hub);
    expect(d).toMatchObject({ asked_by: "grok-owner-founders-2@owner", account: A1, ticket: "BOT-3013", priority: "high", recommended: "a" });
    expect(d.options.map((o) => o.label)).toEqual(["Create with placeholder website", "Skip it"]);

    await decide(hub, chat, d.id, "a");
    expect(posted).toHaveLength(1);
    expect(posted[0].ticket).toBe("BOT-1001"); // Grok1's channel ticket wakes its orchestrator
    expect(posted[0].body).toContain(`Decision D-${d.id} (BOT-3013)`);
    expect(posted[0].body).toContain('{"type":"decision_done","id":' + d.id);

    await ingestIssue(hub, issue("BOT-3013", [{ id: "q2", body: "Bot ID: grok-owner-founders-2\n```hub\n" + JSON.stringify({ type: "decision_done", id: d.id, note: "created fluentit" }) + "\n```",
      created_at: new Date().toISOString(), author: "Owner One", author_email: A1 }]));
    expect((await listDecisions(hub, { status: ["done"] }))[0]).toMatchObject({ id: d.id, done_note: "created fluentit" });
  });

  it("a ChatGPT Dot (gpt-*) asks with a hub block; the answer goes to Claude, not to the Grok channel of its Linear user", async () => {
    const block = { type: "decision", title: "Split acme into two profiles?", options: ["Split", "Leave"] };
    await ingestIssue(hub, { ...issue("BOTDEV-9", [{ id: "g1", body: "Bot ID: gpt-owner-dot\n```hub\n" + JSON.stringify(block) + "\n```",
      created_at: new Date().toISOString(), author: "Owner One", author_email: A1 }]), labels: ["gpt-owner-dot"] });
    const [d] = await listDecisions(hub);
    expect(d).toMatchObject({ asked_by: "gpt-owner-dot@owner", account: null, ticket: "BOTDEV-9" });
    const seen: any[] = [];
    chat.onMessage = (m) => { seen.push(m); };
    await decide(hub, chat, d.id, "a");
    expect(posted).toEqual([]);
    expect(seen[0]).toMatchObject({ recipients: ["claude"] });
  });

  it("dedupes repeated questions, dismisses with a note to the asker, and gives default options", async () => {
    const a = await fileDecision(hub, { askedBy: "claude-orchestrator", title: "Account 2 is idle: give it work?", dedupeKey: "idle-account-2" });
    const b = await fileDecision(hub, { askedBy: "claude-orchestrator", title: "Account 2 is idle: give it work?", context: "still idle", dedupeKey: "idle-account-2" });
    expect(b.created).toBe(false);
    expect(b.decision.id).toBe(a.decision.id);
    expect(b.decision.context).toBe("still idle");
    expect(a.decision.options.map((o) => o.key)).toEqual(["yes", "no"]);
    expect(normaliseOptions([{ key: "X", label: "Do X" }, "Do Y"])).toEqual([{ key: "x", label: "Do X" }, { key: "b", label: "Do Y" }]);

    const seen: any[] = [];
    chat.onMessage = (m) => { seen.push(m); };
    expect((await dismiss(hub, chat, a.decision.id, "not now")).status).toBe("dismissed");
    expect(seen[0].text).toContain("dismissed it: no action needed");
  });

  it("manual actions: Done without follow-up closes silently; with follow-up it goes back to the asker; Not needed", async () => {
    const seen: any[] = [];
    chat.onMessage = (m) => { seen.push(m); };
    const { decision: t1 } = await fileDecision(hub, { askedBy: "claude-orchestrator", kind: "task", title: "Create the profile for Jane Roe", context: "publish refused it" });
    expect(t1).toMatchObject({ kind: "task", owner: "owner", category: "manual", recommended: "done", follow_up: null });
    expect(t1.options.map((o) => o.key)).toEqual(["done"]);
    const d1 = await decide(hub, chat, t1.id, "done", "created jane_roe_1");
    expect(d1).toMatchObject({ status: "done", done_note: `Done, by ${OWNER_NAME}: created jane_roe_1` });
    expect(seen).toHaveLength(0);

    const { decision: t2 } = await fileDecision(hub, { askedBy: "claude-orchestrator", kind: "task", owner: "engineers", title: "Fix the person publish error",
      context: "error 500", followUp: "retry the founders of BOT-3013" });
    expect(t2.options.map((o) => o.key)).toEqual(["done", "reported"]);
    expect((await decide(hub, chat, t2.id, "reported")).status).toBe("decided");
    expect(seen[0]).toMatchObject({ recipients: ["claude"] });
    expect(seen[0].text).toContain(`Manual action D-${t2.id}`);
    expect(seen[0].text).toContain("Follow-up: retry the founders of BOT-3013");

    const { decision: t3 } = await fileDecision(hub, { askedBy: "claude-orchestrator", kind: "task", title: "Merge by hand" });
    expect((await dismiss(hub, chat, t3.id)).status).toBe("dismissed");
    expect(seen).toHaveLength(1); // nobody waits for it: no message
  });

  it("a Grok bot files a manual_action block; Done reaches its orchestrator with the follow-up", async () => {
    const block = { type: "manual_action", title: "Create the person profile for Jane Doe", instructions: "publish refused it twice", follow_up: "link her as founder", owner: "owner" };
    await ingestIssue(hub, issue("BOT-3014", [{ id: "t1", body: "Bot ID: grok-owner-founders-2\n```hub\n" + JSON.stringify(block) + "\n```",
      created_at: new Date().toISOString(), author: "Owner One", author_email: A1 }]));
    const [d] = await listDecisions(hub, { kind: "task" });
    expect(d).toMatchObject({ kind: "task", context: "publish refused it twice", follow_up: "link her as founder", account: A1, ticket: "BOT-3014" });
    await decide(hub, chat, d.id, "done");
    expect(posted[0].ticket).toBe("BOT-1001");
    expect(posted[0].body).toContain("Follow-up: link her as founder");
    expect(posted[0].body).toContain('{"type":"decision_done","id":' + d.id);
  });

  it("a Cursor bot's question is answered to the bot itself, not to the Grok orchestrator of the same Linear user", async () => {
    await chat.setChannel({ account: "cursor-owner-neon", label: "Neon", transport: "cursor" });
    const block = { type: "decision", title: "Merge x into y?", options: ["Merge", "Leave"] };
    await ingestIssue(hub, { ...issue("BOT-3015", [{ id: "n1", body: "Bot ID: cursor-owner-neon\n```hub\n" + JSON.stringify(block) + "\n```",
      created_at: new Date().toISOString(), author: "Owner One", author_email: A1 }]), labels: ["cursor-owner-neon"] });
    const [d] = await listDecisions(hub);
    expect(d.account).toBe("cursor-owner-neon");
    const seen: any[] = [];
    chat.onMessage = (m) => { seen.push(m); };
    await decide(hub, chat, d.id, "a");
    expect(seen[0].recipients).toEqual(["cursor-owner-neon"]);
    expect(seen[0].text).not.toContain("pass it to");
    expect(posted).toHaveLength(0); // never posted on Grok1's channel ticket
  });

  it("is answered through the API and shown in /api/live with the asker's name and the Needs Human tickets", async () => {
    const app = createApp({ hub, chat } as any);
    await hub.upsertTicket({ identifier: "BOT-3008", title: "Verify Example Capital", status: "Needs Human", assignee: "Owner One", assignee_email: A1, labels: [] });
    const { decision: d } = await fileDecision(hub, { askedBy: "claude-orchestrator", title: "Remove the Glasgow meetup links from USV?", options: ["Yes", "No"] });
    const live = await (await app.request("/api/live")).json();
    expect(live.decisions.open[0]).toMatchObject({ id: d.id, who: { kind: "claude", name: "Claude" } });
    expect(live.decisions.needs_human.map((t: any) => t.identifier)).toEqual(["BOT-3008"]);

    const r = await app.request(`/api/decisions/${d.id}/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ option: "a" }) });
    expect(r.status).toBe(200);
    const bad = await app.request(`/api/decisions/${d.id}/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ option: "a" }) });
    expect(bad.status).toBe(400);
    expect((await (await app.request("/api/live")).json()).decisions.decided[0].id).toBe(d.id);
    expect((await app.request("/quality")).status).toBe(200);
  });
});

describe("quality trend", () => {
  it("counts verdicts and error categories per week and bot", async () => {
    await hub.recordReview({ agent: null, summary: "r", samples: [
      { agent: "grok-a@x", entity: "e1", verdict: "correct" },
      { agent: "grok-a@x", entity: "e2", verdict: "minor_issue", category: "round_investors", fixed: true },
      { agent: "grok-b@x", entity: "e3", verdict: "wrong", category: "wrong_founder" },
      { agent: "grok-b@x", entity: "e4", verdict: "correct" },
    ] as any });
    const rows = await qualityByWeek(hub, 2);
    const a = rows.find((r) => r.agent === "grok-a@x")!;
    expect(a).toMatchObject({ samples: 2, correct: 1, minor: 1, wrong: 0, fixed: 1, error_rate: 50, categories: { round_investors: 1 } });
    const [t] = weeklyTotals(rows);
    expect(t).toMatchObject({ samples: 4, correct: 2, error_rate: 50, categories: { round_investors: 1, wrong_founder: 1 } });
  });
});

describe("hub-written comments", () => {
  it("never turns a hub block quoted in a HUB CHAT mirror into a decision", async () => {
    const body = "**HUB CHAT #962** · Claude → Grok1\n\nExample:\n```hub\n{\"type\":\"decision\",\"title\":\"<short question>\"}\n```";
    await ingestIssue(hub, issue("BOT-1001", [{ id: "m1", body, created_at: new Date().toISOString(), author: "Owner One", author_email: A1 }]));
    expect(await listDecisions(hub)).toHaveLength(0);
  });
});
