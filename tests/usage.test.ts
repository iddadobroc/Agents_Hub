import { describe, it, expect } from "vitest";
import { openDb } from "../src/db/client.js";
import { limitsFromStream, LimitsProbe, loadLimits } from "../src/usage/claude-limits.js";
import { resultFromOutput } from "../src/chat/runner.js";
import { sessionKind } from "../src/usage/claude-code-local.js";

// A real rate_limit_event line from Claude Code 2.1 (stream-json), trimmed.
const EVENT = JSON.stringify({
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed_warning", resetsAt: 1795118400, rateLimitType: "five_hour", utilization: 0.95,
    overageStatus: "allowed", overageResetsAt: 1796083200, isUsingOverage: false, overageEnabled: true,
    unifiedWindows: {
      five_hour: { utilization: 0.95, resetsAt: 1795118400, status: "allowed_warning", surpassedThreshold: 0.9 },
      seven_day: { utilization: 0.46, resetsAt: 1795546800, status: "allowed" },
    },
  },
});
const RESULT = JSON.stringify({ type: "result", is_error: false, result: "OK", session_id: "s1", total_cost_usd: 0.01 });

describe("Claude plan limits", () => {
  it("reads the 5-hour and weekly windows and the credits state", () => {
    const l = limitsFromStream(`{"type":"system"}\n${EVENT}\n${RESULT}\n`, "probe")!;
    expect(l.five_hour).toEqual({ used_pct: 95, resets_at: new Date(1795118400e3).toISOString(), status: "allowed_warning" });
    expect(l.seven_day?.used_pct).toBe(46);
    expect(l.credits).toMatchObject({ enabled: true, in_use: false });
  });

  it("returns null without a rate-limit event", () => {
    expect(limitsFromStream(RESULT, "chat")).toBeNull();
  });

  it("finds the result line in stream-json and still accepts a single JSON object", () => {
    expect(resultFromOutput(`${EVENT}\n${RESULT}\n`).session_id).toBe("s1");
    expect(resultFromOutput(`noise ${RESULT}`).result).toBe("OK");
  });

  it("probes once, then serves the stored value until it is stale", async () => {
    const db = await openDb({ dir: "memory://" });
    let calls = 0;
    const probe = new LimitsProbe(db, { exe: null, dir: ".", exec: async () => { calls++; return `${EVENT}\n${RESULT}`; } });
    await probe.maybeRefresh();
    await probe.maybeRefresh();
    expect(calls).toBe(1);
    expect((await loadLimits(db))?.seven_day?.used_pct).toBe(46);
    await probe.maybeRefresh(true); // forced, but checked less than a minute ago
    expect(calls).toBe(1);
    await db.close();
  }, 30000);
});

describe("session kinds", () => {
  it("classifies orchestrator-folder sessions by their first prompt", () => {
    expect(sessionKind("<scheduled-task name=\"agents-hub-fleet-review\">", "claude-orchestrator")).toBe("review");
    expect(sessionKind("You are claude-orchestrator, answering in the Agents Hub chat (Davide's…", "claude-orchestrator")).toBe("chat");
    expect(sessionKind("Vorrei realizzare una piattaforma", "claude-orchestrator")).toBe("orchestrator");
    expect(sessionKind("anything", "claude-code-local")).toBe("other");
    expect(sessionKind("anything", "claude-founders-1")).toBe("worker");
  });
});

describe("delivery check", () => {
  it("checks a fresh DONE of Davide's bot once, on Opus 5.5, and waits while the 5-hour limit is high", async () => {
    const { Hub } = await import("../src/core/hub.js");
    const { DeliveryChecker } = await import("../src/review/delivery-check.js");
    const { saveLimits } = await import("../src/usage/claude-limits.js");
    const db = await openDb({ dir: "memory://" });
    const hub = new Hub(db, null, { myAccounts: ["owner-2@example.com"] });
    const calls: string[][] = [];
    const checker = new DeliveryChecker(hub, {
      exe: null, cwd: ".", myAccounts: ["owner-2@example.com"], enabled: true, maxPerHour: 4, maxPerDay: 20, timeoutMs: 1000, pauseAtFiveHourPct: 90,
      exec: async (args) => { calls.push(args); return RESULT; },
    });
    await checker.start(1e9);
    const bot = await hub.ensureAgent("grok-davide-founders@owner-2", { kind: "grok" } as any);
    await db.query(`UPDATE agents SET account = 'owner-2@example.com' WHERE id = $1`, [bot.id]);
    const other = await hub.ensureAgent("grok-colleague-founders@colleague", { kind: "grok" } as any);

    // 5-hour limit at 95%: the check waits.
    await saveLimits(db, { five_hour: { used_pct: 95, resets_at: new Date(Date.now() + 3600e3).toISOString(), status: null }, seven_day: null, credits: null, checked_at: new Date().toISOString(), source: "probe" });
    await hub.addEvent({ agentId: bot.id, ticket: "BOT-9", type: "done", body: "DONE", source: "linear" });
    await hub.addEvent({ agentId: other.id, ticket: "BOT-10", type: "done", body: "DONE", source: "linear" });
    await checker.tick();
    expect(calls).toHaveLength(0);
    expect(checker.state.waiting).toMatch(/5-hour limit at 95%/);
    expect(checker.state.queue.map((q) => q.ticket)).toEqual(["BOT-9"]); // a colleague's bot is never checked

    // Limit back to normal: it runs once, on Opus 5.5, with the prod Dealroom connector only.
    await saveLimits(db, { five_hour: { used_pct: 20, resets_at: null, status: null }, seven_day: null, credits: null, checked_at: new Date().toISOString(), source: "probe" });
    await checker.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0][calls[0].indexOf("--model") + 1]).toBe("claude-opus-5-5");
    expect(calls[0]).toContain("mcp__claude_ai_Dealroom_Tools");
    expect(calls[0][calls[0].indexOf("--disallowedTools") + 1]).toBe("mcp__claude_ai_DR_Internal_MCP");

    // A second DONE on the same ticket the same day is not checked again.
    await hub.addEvent({ agentId: bot.id, ticket: "BOT-9", type: "done", body: "DONE again", source: "linear" });
    await checker.tick();
    expect(calls).toHaveLength(1);
    checker.stop();
    await db.close();
  }, 30000);
});

describe("Mission Control page", () => {
  it("ships a script without syntax errors", async () => {
    const { missionHtml } = await import("../src/web/mission.js");
    const a = missionHtml.indexOf("<script>") + 8, b = missionHtml.indexOf("</script>", a);
    expect(() => new Function(missionHtml.slice(a, b))).not.toThrow();
  });
});
