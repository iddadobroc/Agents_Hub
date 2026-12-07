import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { createApp } from "../src/app.js";
import { LinearPoller } from "../src/linear/sync.js";
import { LinearWebhookReceiver, parseLinearWebhook, verifyLinearSignature } from "../src/linear/webhook.js";
import type { LinearClient, LinearIssue } from "../src/linear/client.js";

const SECRET = "whsec_test";
const sign = (raw: string, secret = SECRET) => createHmac("sha256", secret).update(raw).digest("hex");

function issue(over: Partial<LinearIssue> = {}): LinearIssue {
  return {
    linear_id: "uuid-1", identifier: "BOT-1", title: "t", url: "https://linear.app/x/issue/BOT-1", updated_at: new Date().toISOString(),
    description: null, status: "In Progress", status_type: "started", team: "BOT", assignee: null, assignee_email: null, parent: null,
    labels: [], comments: [], ...over,
  };
}

/** Fake Linear client: records reads, serves a fixed issue list. */
function fakeClient(issues: LinearIssue[]) {
  const calls = { full: 0, byId: [] as string[][] };
  const client = {
    async *updatedIssues(teams: string[]) { calls.full++; for (const i of issues) if (teams.includes(i.team!)) yield i; },
    async issuesWithComments(ids: string[]) { calls.byId.push(ids); return issues.filter((i) => ids.includes(i.linear_id) || ids.includes(i.identifier)); },
    async botLabels() { return []; },
  } as unknown as LinearClient;
  return { client, calls };
}

let db: Db;
let hub: Hub;
beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  hub = new Hub(db, null);
});
afterEach(async () => { await db.close(); });

describe("signature and payload", () => {
  it("accepts Linear's hex HMAC of the raw body only", () => {
    const raw = JSON.stringify({ a: 1 });
    expect(verifyLinearSignature(SECRET, raw, sign(raw))).toBe(true);
    expect(verifyLinearSignature(SECRET, raw, sign(raw, "other"))).toBe(false);
    expect(verifyLinearSignature(SECRET, raw + " ", sign(raw))).toBe(false);
    expect(verifyLinearSignature(SECRET, raw, "zz")).toBe(false);
    expect(verifyLinearSignature(SECRET, raw, undefined)).toBe(false);
    expect(verifyLinearSignature("", raw, sign(raw, ""))).toBe(false);
  });

  it("maps Issue and Comment events to the issue id and ignores the rest", () => {
    expect(parseLinearWebhook({ type: "Issue", action: "update", data: { id: "i1" }, webhookTimestamp: 1 }).issueId).toBe("i1");
    expect(parseLinearWebhook({ type: "Issue", action: "remove", data: { id: "i1" } }).issueId).toBeNull();
    expect(parseLinearWebhook({ type: "Comment", action: "create", data: { id: "c1", issueId: "i2" } }).issueId).toBe("i2");
    expect(parseLinearWebhook({ type: "IssueLabel", action: "create", data: { id: "l1" } }).issueId).toBeNull();
  });
});

describe("receiver", () => {
  function setup(now = Date.now()) {
    const got: { ids: string[]; since: Date }[] = [];
    let noted = 0;
    const r = new LinearWebhookReceiver(
      { async ingestIssues(ids, since) { got.push({ ids, since }); }, noteWebhook() { noted++; } },
      { secret: SECRET, debounceMs: 60_000, now: () => now },
    );
    return { r, got, noted: () => noted, now };
  }
  const body = (over: Record<string, unknown>, now: number) => JSON.stringify({ type: "Comment", action: "create", data: { issueId: "i1", updatedAt: new Date(now).toISOString() }, webhookTimestamp: now, ...over });

  it("rejects bad signatures and stale or replayed deliveries", async () => {
    const { r, got, noted, now } = setup();
    const ok = body({}, now);
    expect((await r.handle(ok, "00")).status).toBe(401);
    const stale = body({ webhookTimestamp: now - 120e3 }, now);
    expect((await r.handle(stale, sign(stale))).status).toBe(401);
    const noTs = body({ webhookTimestamp: undefined }, now);
    expect((await r.handle(noTs, sign(noTs))).status).toBe(401);
    await r.flush();
    expect(got).toEqual([]);
    expect(noted()).toBe(0);
    expect(r.stats.rejected).toBe(3);
    r.stop();
  });

  it("batches a burst into one read per issue, from the earliest event", async () => {
    const { r, got, noted, now } = setup();
    for (const [id, dt] of [["i1", 0], ["i1", -5000], ["i2", 0]] as const) {
      const raw = JSON.stringify({ type: "Comment", action: "create", data: { issueId: id, updatedAt: new Date(now + dt).toISOString() }, webhookTimestamp: now });
      expect((await r.handle(raw, sign(raw))).status).toBe(200);
    }
    const label = JSON.stringify({ type: "IssueLabel", action: "create", data: { id: "l" }, webhookTimestamp: now });
    expect((await r.handle(label, sign(label))).body.ignored).toBe("IssueLabel.create");
    await r.flush();
    expect(got).toHaveLength(1);
    expect(got[0].ids.sort()).toEqual(["i1", "i2"]);
    expect(got[0].since.getTime()).toBe(now - 5000 - 120e3);
    expect(noted()).toBe(4);
    r.stop();
  });
});

describe("poller fallback", () => {
  it("skips timer polls and the chat lane while webhooks are healthy, resumes when they go quiet", async () => {
    let now = Date.parse("2026-12-07T12:00:00Z");
    const { client, calls } = fakeClient([issue()]);
    const p = new LinearPoller(hub, client, ["BOT"], 120, 24, () => now);
    p.webhookStaleSec = 1800;
    p.webhookFallbackSec = 900;

    await p.tick();
    expect(calls.full).toBe(1);
    expect(p.mode()).toBe("polling");

    p.noteWebhook(new Date(now));
    expect(p.mode()).toBe("webhook");
    now += 120e3;
    await p.tick();
    expect(calls.full).toBe(1); // skipped: webhooks live, last full poll 2 min ago
    await p.tick(true);
    expect(calls.full).toBe(2); // Sync now always runs

    now += 900e3;
    await p.tick();
    expect(calls.full).toBe(3); // safety-net poll after the fallback interval

    await db.query(`INSERT INTO chat_channels (account, label, ticket) VALUES ('a@x', 'Grok1', 'BOT-9')`);
    now += 60e3;
    await p.tickChannels();
    expect(calls.byId).toHaveLength(0); // chat lane paused while webhooks are live

    now += 1800e3; // no delivery for 30+ minutes
    expect(p.mode()).toBe("polling");
    await p.tick();
    await p.tickChannels();
    expect(calls.full).toBe(4);
    expect(calls.byId).toEqual([["BOT-9"]]);
  });

  it("never pauses polling when webhooks are not configured", async () => {
    const { client, calls } = fakeClient([issue()]);
    const p = new LinearPoller(hub, client, ["BOT"], 120);
    p.noteWebhook();
    expect(p.mode()).toBe("polling");
    await p.tick();
    await p.tick();
    expect(calls.full).toBe(2);
  });

  it("webhook ingest applies bot comments once and skips other teams", async () => {
    const comment = { id: "c1", body: "**CLAIM** — Bot ID: grok-test (Test Bot). Starting.", created_at: new Date().toISOString(), author: "G", author_email: "g@x.com" };
    const { client } = fakeClient([issue({ comments: [comment] }), issue({ linear_id: "uuid-2", identifier: "OTHER-1", team: "OTHER", comments: [{ ...comment, id: "c2" }] })]);
    const p = new LinearPoller(hub, client, ["BOT"], 120);
    const r1 = await p.ingestIssues(["uuid-1", "uuid-2"], new Date(0));
    expect(r1.issues).toBe(1);
    const r2 = await Promise.all([p.ingestIssues(["uuid-1"], new Date(0)), p.tick(true)]);
    expect(r2[0].applied).toBe(0);
    expect(p.lastRun?.applied).toBe(0);
    const t = await db.query(`SELECT identifier FROM tickets ORDER BY identifier`);
    expect(t.map((x: any) => x.identifier)).toEqual(["BOT-1"]);
  });
});

describe("route", () => {
  function app(withWebhook = true) {
    const got: string[][] = [];
    const receiver = new LinearWebhookReceiver({ async ingestIssues(ids) { got.push(ids); }, noteWebhook() {} }, { secret: SECRET, debounceMs: 60_000 });
    return { app: createApp({ hub, baseUrl: "http://localhost:8787", linearWebhook: withWebhook ? receiver : undefined }), receiver, got };
  }
  const post = (a: ReturnType<typeof createApp>, path: string, raw: string, headers: Record<string, string>) =>
    a.request(`https://hub.example.com${path}`, { method: "POST", body: raw, headers: { host: "hub.example.com", "content-type": "application/json", ...headers } });

  it("accepts signed deliveries through a public host, and nothing else", async () => {
    const { app: a, receiver, got } = app();
    const raw = JSON.stringify({ type: "Issue", action: "update", data: { id: "i9" }, webhookTimestamp: Date.now() });
    expect((await post(a, "/webhooks/linear", raw, { "linear-signature": sign(raw) })).status).toBe(200);
    expect((await post(a, "/webhooks/linear", raw, { "linear-signature": sign(raw, "nope") })).status).toBe(401);
    // Every other route keeps refusing non-local hosts.
    expect((await post(a, "/sync", "", {})).status).toBe(403);
    expect((await a.request("https://hub.example.com/overview", { headers: { host: "hub.example.com" } })).status).toBe(403);
    await receiver.flush();
    expect(got).toEqual([["i9"]]);
    receiver.stop();
  });

  it("has no webhook route without a secret", async () => {
    const { app: a } = app(false);
    const raw = "{}";
    expect((await post(a, "/webhooks/linear", raw, { "linear-signature": sign(raw) })).status).toBe(403);
  });
});
