import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { Chat } from "../src/chat/chat.js";
import { ingestIssue } from "../src/linear/sync.js";
import { createApp } from "../src/app.js";
import { fileDecision, decide, dismiss, closeDecision, listDecisions, normaliseOptions } from "../src/core/decisions.js";
import { qualityByWeek, weeklyTotals } from "../src/review/quality.js";
import type { LinearIssue } from "../src/linear/client.js";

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
  parent: null, labels: ["grok-davide-founders-2"], comments,
});

describe("decisions queue", () => {
  it("Claude asks, Davide answers with a button, Claude gets the answer and closes the item", async () => {
    const { decision: d } = await fileDecision(hub, { askedBy: "claude-orchestrator", title: "Merge e2e_3 into testerarmy?", context: "Same domain e2e.com since Nov.",
      options: [{ key: "merge", label: "Merge" }, { key: "keep", label: "Keep both" }], recommended: "merge", ticket: "bot-26923", category: "merge" });
    expect(d).toMatchObject({ status: "open", recommended: "merge", ticket: "BOT-26923" });

    const seen: any[] = [];
    chat.onMessage = (m) => { seen.push(m); };
    const out = await decide(hub, chat, d.id, "merge", "keep the claimed one");
    expect(out).toMatchObject({ status: "decided", decision: "merge", decision_label: "Merge", decision_note: "keep the claimed one" });
    // The answer is a message from Davide to Claude (starts a Claude run), never posted to a Grok channel.
    expect(seen[0]).toMatchObject({ author: "davide", author_kind: "human", recipients: ["claude"] });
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
    await ingestIssue(hub, issue("BOT-28359", [{ id: "q1", body: "Bot ID: grok-davide-founders-2\n```hub\n" + JSON.stringify(block) + "\n```",
      created_at: new Date().toISOString(), author: "Owner One", author_email: A1 }]));
    const [d] = await listDecisions(hub);
    expect(d).toMatchObject({ asked_by: "grok-davide-founders-2@owner", account: A1, ticket: "BOT-28359", priority: "high", recommended: "a" });
    expect(d.options.map((o) => o.label)).toEqual(["Create with placeholder website", "Skip it"]);

    await decide(hub, chat, d.id, "a");
    expect(posted).toHaveLength(1);
    expect(posted[0].ticket).toBe("BOT-1001"); // Grok1's channel ticket wakes its orchestrator
    expect(posted[0].body).toContain(`Decision D-${d.id} (BOT-28359)`);
    expect(posted[0].body).toContain('{"type":"decision_done","id":' + d.id);

    await ingestIssue(hub, issue("BOT-28359", [{ id: "q2", body: "Bot ID: grok-davide-founders-2\n```hub\n" + JSON.stringify({ type: "decision_done", id: d.id, note: "created fluentit" }) + "\n```",
      created_at: new Date().toISOString(), author: "Owner One", author_email: A1 }]));
    expect((await listDecisions(hub, { status: ["done"] }))[0]).toMatchObject({ id: d.id, done_note: "created fluentit" });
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

  it("is answered through the API and shown in /api/live with the asker's name and the Needs Human tickets", async () => {
    const app = createApp({ hub, chat } as any);
    await hub.upsertTicket({ identifier: "BOT-23178", title: "Verify Vanneck Capital", status: "Needs Human", assignee: "Owner One", assignee_email: A1, labels: [] });
    const { decision: d } = await fileDecision(hub, { askedBy: "claude-orchestrator", title: "Remove the Glasgow meetup links from USV?", options: ["Yes", "No"] });
    const live = await (await app.request("/api/live")).json();
    expect(live.decisions.open[0]).toMatchObject({ id: d.id, who: { kind: "claude", name: "Claude" } });
    expect(live.decisions.needs_human.map((t: any) => t.identifier)).toEqual(["BOT-23178"]);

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
