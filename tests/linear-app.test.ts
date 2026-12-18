import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { Chat } from "../src/chat/chat.js";
import { ingestIssue } from "../src/linear/sync.js";
import type { LinearIssue } from "../src/linear/client.js";

const A1 = "owner@example.com", APP = "app@oauthapp.linear.app", MENTION = "https://linear.app/x/profiles/helper";
let db: Db, hub: Hub, chat: Chat;
let posted: { ticket: string; body: string; parentId?: string }[];
let failWith: string | null;

beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  posted = []; failWith = null;
  hub = new Hub(db, { async postComment(ticket, body, parentId) {
    if (parentId && failWith) throw new Error(failWith);
    posted.push({ ticket, body, parentId }); return "c" + posted.length;
  } }, { myAccounts: [A1] });
  hub.linearApps.push({ id: "helper", email: APP, mention: MENTION, ticket: "BOT-1009" });
  chat = new Chat(hub);
  hub.chatIngest = (t, c) => chat.ingestLinearComment(t, c, [A1]);
  await chat.setChannel({ account: "helper", label: "Helper", ticket: "BOT-1009", transport: "linear-app" });
  await hub.noteAccount("helper", A1, new Date(0).toISOString());
});
afterEach(async () => { await db.close(); });

const ask = async (text: string) => (await chat.post({ author: "claude", kind: "claude", text, recipients: await chat.resolveRecipients(["helper"]) }))!;
const issue = (identifier: string, body: string, email = APP, assignee: string | null = A1): LinearIssue => ({
  linear_id: "u-" + identifier, identifier, title: "T", url: "https://linear.app/x", updated_at: new Date().toISOString(), description: null,
  status: "In Progress", status_type: "started", team: "BOT", assignee: "o", assignee_email: assignee, parent: null, labels: [],
  comments: [{ id: "k-" + identifier + body.length, body, created_at: new Date().toISOString(), author: "helper", author_email: email }],
});

describe("Linear app agent", () => {
  it("is mentioned once, then answered in the same thread, and never gets 'everyone' messages", async () => {
    await chat.post({ author: "owner", kind: "human", text: "Morning everyone." });
    expect(posted).toHaveLength(0);
    expect((await ask("First")).deliveries.helper.status).toBe("posted");
    await ask("Second");
    expect(posted[0].body).toContain(MENTION);
    expect(posted[0].parentId).toBeUndefined();
    expect(posted[1].parentId).toBe("c1");
    expect(posted[1].body).not.toContain(MENTION);
  });

  it("opens a new thread when the old one was deleted, but not after a network error", async () => {
    await ask("First");
    failWith = "fetch failed";
    expect((await ask("Second")).deliveries.helper.status).toBe("failed");
    expect(posted).toHaveLength(1);
    failWith = "Entity not found: Comment";
    expect((await ask("Third")).deliveries.helper.status).toBe("posted");
    expect(posted[1].body).toContain(MENTION);
  });

  it("recognises its replies by its Linear user", async () => {
    await ingestIssue(hub, issue("BOT-1009", "@claude all fine"));
    expect((await chat.list()).at(-1)).toMatchObject({ author: "helper", author_kind: "grok", recipients: ["claude"], text: "all fine" });
  });

  it("gets directives in its thread, not on the work ticket", async () => {
    const to = (await hub.agentByName("helper"))!;
    const r = await hub.issueDirective({ from: null, toAgentId: to.id, ticket: "BOT-2000", text: "Fix X", kind: "correction" });
    expect(r.delivery).toBe("posted");
    expect(posted.map((p) => p.ticket)).toEqual(["BOT-1009"]);
  });

  it("logs its comments on the owner's tickets only, under one name", async () => {
    await ingestIssue(hub, issue("BOT-2000", "250 companies checked, see grok-owner-founders for the rest"));
    await ingestIssue(hub, issue("BOT-2001", "Work for a colleague", APP, "someone@example.com"));
    const ev = await db.query<{ ticket: string; type: string; name: string }>(`SELECT e.ticket, e.type, a.name FROM events e JOIN agents a ON a.id = e.agent_id WHERE e.source = 'linear'`);
    expect(ev).toEqual([{ ticket: "BOT-2000", type: "note", name: "helper" }]);
  });
});
