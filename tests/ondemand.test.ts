import { describe, it, expect } from "vitest";
import { openDb } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { Chat } from "../src/chat/chat.js";
import { checkOnDemand, resumeAfterStop, onDemandState, setOnDemandSettings } from "../src/core/ondemand.js";

const A1 = "owner@example.com", A2 = "owner-2@example.com";
const DEF = { limit_usd: 1000, warn_pct: 80, stop_pct: 95 };

describe("on-demand budget (both Grok accounts together)", () => {
  it("warns at 80%, stops every grok-davide bot at 95% once per cycle, and resumes on Davide's command", async () => {
    const db = await openDb({ dir: "memory://" });
    const posted: { ticket: string; body: string }[] = [];
    const hub = new Hub(db, { async postComment(t, b) { posted.push({ ticket: t, body: b }); return "c" + posted.length; } }, { myAccounts: [A1, A2] });
    const chat = new Chat(hub);
    await chat.setChannel({ account: A1, label: "Grok1", ticket: "BOT-1001", deliver: true });
    await chat.setChannel({ account: A2, label: "Grok2", ticket: "BOT-1002", deliver: true });
    const bot1 = await hub.ensureAgent("grok-davide-founders@owner", { linear_label: "grok-davide-founders" });
    const bot2 = await hub.ensureAgent("grok-davide-enhancement@owner-2", { linear_label: "grok-davide-enhancement" });
    const other = await hub.ensureAgent("grok-colleague-founders@colleague", { linear_label: "grok-colleague-founders" });
    await db.query(`UPDATE agents SET account = $2 WHERE id = $1`, [bot1.id, A1]);
    await db.query(`UPDATE agents SET account = $2 WHERE id = $1`, [bot2.id, A2]);
    await hub.addEvent({ agentId: bot1.id, ticket: "BOT-50", type: "checkpoint", body: "rows 1-5", source: "linear" });
    const report = (acc: string, usd: number, ref: string) => hub.recordAccountUsage({ account: acc, reportedAt: new Date(), weeklyUsedPct: 100, onDemandUsd: usd,
      onDemandResetsAt: "2026-12-14", sourceRef: ref });

    // $500 + $100 = $600: nothing.
    await report(A1, 500, "r1"); await report(A2, 100, "r2");
    expect((await checkOnDemand(hub, chat, DEF, [A1, A2])).level).toBe("ok");

    // $500 + $320 = $820 ≥ 80%: one warning to Davide, bots keep running.
    await report(A2, 320, "r3");
    expect((await checkOnDemand(hub, chat, DEF, [A1, A2])).level).toBe("warn");
    await checkOnDemand(hub, chat, DEF, [A1, A2]);
    const warnings = (await chat.list()).filter((m) => m.recipients.includes("davide") && /Attenzione/.test(m.text));
    expect(warnings).toHaveLength(1);
    expect((await hub.agentById(bot1.id))!.status).toBe("active");

    // $700 + $260 = $960 ≥ 95%: automatic stop.
    await report(A1, 700, "r4"); await report(A2, 260, "r5");
    const st = await checkOnDemand(hub, chat, DEF, [A1, A2]);
    expect(st.level).toBe("stopped");
    expect((await hub.agentById(bot1.id))!.status).toBe("paused");
    expect((await hub.agentById(bot2.id))!.status).toBe("paused");
    expect((await hub.agentById(other.id))!.status).toBe("active"); // a colleague's bot is never touched
    expect(posted.some((p) => p.ticket === "BOT-50" && /BUDGET STOP/.test(p.body))).toBe(true); // pause directive on the bot's ticket
    expect(posted.filter((p) => /BUDGET STOP \(automatic/.test(p.body)).map((p) => p.ticket).sort()).toEqual(["BOT-1001", "BOT-1002"]);
    const n = posted.length;
    await checkOnDemand(hub, chat, DEF, [A1, A2]); // no second stop
    expect(posted.length).toBe(n);

    // Davide raises the limit and resumes.
    await setOnDemandSettings(hub, { ...DEF, limit_usd: 1500 });
    const after = await resumeAfterStop(hub, chat, DEF, [A1, A2]);
    expect(after.level).toBe("ok");
    expect((await hub.agentById(bot1.id))!.status).toBe("active");
    expect((await onDemandState(hub, DEF)).total_usd).toBe(960);
    await db.close();
  }, 30000);
});
