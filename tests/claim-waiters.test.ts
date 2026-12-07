import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDb, type Db } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { ingestIssue } from "../src/linear/sync.js";
import type { LinearIssue } from "../src/linear/client.js";

const A1 = "owner@example.com";
let db: Db, hub: Hub;
let posted: { ticket: string; body: string }[];

beforeEach(async () => {
  db = await openDb({ dir: "memory://" });
  posted = [];
  hub = new Hub(db, { async postComment(ticket, body) { posted.push({ ticket, body }); return "c" + posted.length; } }, { myAccounts: [A1] });
});
afterEach(async () => { await db.close(); });

const issue = (identifier: string, label: string, comments: LinearIssue["comments"], status_type = "started"): LinearIssue => ({
  linear_id: "u-" + identifier, identifier, title: "Batch", url: "https://linear.app/x", updated_at: new Date().toISOString(),
  description: null, status: "In Progress", status_type, team: "BOT", assignee: "Owner One", assignee_email: A1,
  parent: null, labels: [label], comments,
});
const claimComment = (id: string, bot: string, entities: string[], at = new Date()) => ({
  id, body: `Bot ID: ${bot}\n\`\`\`hub\n${JSON.stringify({ type: "claim", entities })}\n\`\`\``,
  author: "Owner One", author_email: A1, created_at: at.toISOString(), updated_at: at.toISOString(),
});

async function setup() {
  const holder = await hub.ensureAgent("claude-holder");
  await hub.claim(holder, ["dealroom:company:1", "dealroom:company:2"], { ticket: "BOT-10" });
  await ingestIssue(hub, issue("BOT-20", "grok-owner-founders", [claimComment("k1", "grok-owner-founders", ["dealroom:company:1", "dealroom:company:2", "dealroom:company:3"])]));
  expect(posted.at(-1)!.body).toContain("Skip these entities");
  posted.length = 0;
  return holder;
}

describe("claim waiters (D-440)", () => {
  it("tells the skipped bot when the holder releases, once", async () => {
    const holder = await setup();
    await hub.release(holder, ["dealroom:company:1"], { ticket: "BOT-10" });
    expect(posted).toHaveLength(1);
    expect(posted[0].ticket).toBe("BOT-20");
    expect(posted[0].body).toContain("free now");
    expect(posted[0].body).toContain("dealroom:company:1 (released by claude-holder)");
    expect(posted[0].body).not.toContain("company:2");
    await hub.notifyFreedWaiters();
    expect(posted).toHaveLength(1);
    await hub.release(holder, "all");
    expect(posted).toHaveLength(2);
    expect(posted[1].body).toContain("dealroom:company:2");
  });

  it("notifies when the holder's ticket closes, and drops waiters of a closed ticket", async () => {
    await setup();
    await hub.releaseTicketClaims("BOT-10");
    expect(posted).toHaveLength(1);
    expect(posted[0].body).toContain("dealroom:company:1");
    expect(posted[0].body).toContain("dealroom:company:2");

    posted.length = 0;
    const holder = await hub.ensureAgent("claude-holder");
    await hub.claim(holder, ["dealroom:company:9"], { ticket: "BOT-11" });
    await ingestIssue(hub, issue("BOT-21", "grok-owner-founders", [claimComment("k2", "grok-owner-founders", ["dealroom:company:9"])]));
    posted.length = 0;
    await hub.releaseTicketClaims("BOT-21");
    await hub.release(holder, "all");
    expect(posted).toHaveLength(0);
  });

  it("notifies on lease end at the sweep, and says nothing for replayed history", async () => {
    await setup();
    await db.query(`UPDATE claims SET expires_at = now() - interval '1 minute' WHERE entity_key = 'dealroom:company:1'`);
    await hub.notifyFreedWaiters();
    expect(posted).toHaveLength(1);
    expect(posted[0].body).toContain("dealroom:company:1 (lease of claude-holder ended)");

    posted.length = 0;
    const holder = await hub.ensureAgent("claude-holder");
    await hub.claim(holder, ["dealroom:company:7"], { ticket: "BOT-12" });
    const old = new Date(Date.now() - 2 * 3600e3);
    await ingestIssue(hub, issue("BOT-22", "grok-owner-founders", [{ ...claimComment("k3", "grok-owner-founders", ["dealroom:company:7"], old) }]));
    await hub.release(holder, ["dealroom:company:7"]);
    expect(posted).toHaveLength(0);
  });
});
