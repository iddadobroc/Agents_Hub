/**
 * Delivery check: when one of the owner's bots posts DONE on a ticket, the hub starts a short quality check right away
 * (headless Claude Code on **Opus 5.5**, the owner's rule for reviews) instead of waiting for the next scheduled review.
 * The check samples 2–3 items of that ticket in PROD Dealroom, fixes what is certain, sends a correction directive
 * to the bot, writes recurring mistakes into the parent ticket's Traps, holds a digest for the Grok orchestrator and
 * records a review.
 *
 * Guard rails: one check at a time, caps per hour and per day, one check per ticket per day, only fresh DONEs
 * (never history after a resync), and none while Claude's 5-hour limit is nearly used up (it waits for the reset).
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { Hub } from "../core/hub.js";
import { coresignalTool, claudeChildEnv } from "../core/paths.js";
import { loadLimits, limitsFromStream, saveLimits } from "../usage/claude-limits.js";
import { resultFromOutput } from "../chat/runner.js";
import { isClaudePaused } from "../chat/pause.js";
import { OWNER_NAME } from "../core/owner.js";

export const REVIEW_MODEL = "claude-opus-5-5";

/** PROD Dealroom connector as headless Claude Code names it ("DR Internal MCP" is staging). */
const PROD_DEALROOM = "mcp__claude_ai_Dealroom_Tools";

export interface DeliveryCheckOptions {
  exe: string | null;
  cwd: string;
  myAccounts: string[];
  enabled: boolean;
  maxPerHour: number;
  maxPerDay: number;
  timeoutMs: number;
  /** Don't start a check while the 5-hour limit is at or above this percentage. */
  pauseAtFiveHourPct: number;
  /** For tests: replaces the real process. */
  exec?: (args: string[]) => Promise<string>;
}

export interface DeliveryCheckState {
  enabled: boolean;
  running: { ticket: string; agent: string; started_at: string } | null;
  queue: { ticket: string; agent: string }[];
  waiting: string | null;
  today: number;
  last: { ticket: string; at: string; ok: boolean; error?: string } | null;
}

const PROMPT = (ticket: string, agent: string, parent: string | null) => `You are claude-orchestrator running a DELIVERY CHECK (Opus 5.5): bot \`${agent}\` just posted DONE on ${ticket}${parent ? ` (parent ${parent})` : ""}.
CLAUDE.md in this folder applies in full. Load the \`agents-hub-orchestrator\` skill and follow its section "Delivery check" exactly. In short:
1. get_briefing(ticket="${ticket}") and the Linear ticket + comments: what the bot changed (entities, values).
2. Load the matching Dealroom skill (dealroom-curator / dealroom-investment-types / company-tagging). Sample 2–3 of the items it finished — prefer risky ones (ambiguous names, many people, conflicting sources) — and verify them in PROD Dealroom (${PROD_DEALROOM}__*; never the "DR Internal MCP" staging connector) against external evidence.
3. Certain errors: fix them in Dealroom (record old values) and issue_directive(kind="correction") to \`${agent}\` with the rule it broke. Never comment on Linear to reach a bot.
4. A mistake that is a pattern (not a one-off): append it to the "Traps" section of the parent ticket's description (Linear save_issue, description only — no comment, no status/label/assignee change), and remember(scope="global", kind="warning").
5. If you corrected anything or added a trap: chat_post(to:[the Grok label of the bot's account]) with a 3–5 line digest for that Grok orchestrator (what was wrong, the rule, the trap added), so it briefs its bots.
6. record_review(summary starting "Delivery check ${ticket}:", samples with verdicts, actions, flagged). If the bot merged duplicates, check the merge followed the global rule (same domain/LinkedIn, loser unclaimed, all data moved, old ids logged); certain duplicates it left behind you may merge yourself. Low-confidence, uncertain or claimed duplicates, splits, re-pointing → flagged for ${OWNER_NAME}.
Be brief and cheap: no more than 3 samples, stop when done.`;

export class DeliveryChecker {
  state: DeliveryCheckState;
  private cursor = 0;
  private timer: NodeJS.Timeout | null = null;
  private child: ChildProcess | null = null;
  private runs: number[] = [];
  private queued: { ticket: string; agent: string; parent: string | null; eventTs: number }[] = [];

  constructor(private hub: Hub, private opts: DeliveryCheckOptions) {
    this.state = { enabled: opts.enabled && Boolean(opts.exe || opts.exec), running: null, queue: [], waiting: null, today: 0, last: null };
  }

  async start(intervalMs = 60e3) {
    // Start after the newest event: DONEs already in the database (history, resyncs) are never checked.
    const [r] = await this.hub.db.query<{ id: number | null }>(`SELECT max(id)::int AS id FROM events`);
    this.cursor = r?.id ?? 0;
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.child?.kill();
  }

  /** Pick up new DONE events of the owner's bots, then run the next check if allowed. */
  async tick(): Promise<void> {
    if (!this.state.enabled) return;
    if (await isClaudePaused(this.hub.db)) { this.state.waiting = "Claude paused by " + OWNER_NAME; return; }
    const accounts = this.opts.myAccounts;
    const rows = await this.hub.db.query<{ id: number; ts: Date; ticket: string; agent: string; parent: string | null }>(
      `SELECT e.id, e.ts, e.ticket, a.name AS agent, t.parent
       FROM events e JOIN agents a ON a.id = e.agent_id LEFT JOIN tickets t ON t.identifier = e.ticket
       WHERE e.id > $1 AND e.type = 'done' AND e.ticket IS NOT NULL
         AND a.name <> 'claude-orchestrator' AND a.role <> 'orchestrator' AND lower(coalesce(a.account, '')) = ANY($2)
       ORDER BY e.id`,
      [this.cursor, accounts],
    );
    for (const r of rows) {
      this.cursor = Math.max(this.cursor, Number(r.id));
      const ts = new Date(r.ts).getTime();
      if (Date.now() - ts > 60 * 60e3) continue; // only fresh deliveries
      if (this.queued.some((q) => q.ticket === r.ticket)) continue;
      if (await this.checkedToday(r.ticket)) continue;
      this.queued.push({ ticket: r.ticket, agent: r.agent, parent: r.parent, eventTs: ts });
    }
    this.state.queue = this.queued.map(({ ticket, agent }) => ({ ticket, agent }));
    await this.runNext();
  }

  private async checkedToday(ticket: string): Promise<boolean> {
    const [r] = await this.hub.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM reviews WHERE summary LIKE $1 AND run_at > now() - interval '20 hours'`, [`Delivery check ${ticket}:%`],
    );
    const [k] = await this.hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [`delivery_check:${ticket}`]);
    return (r?.n ?? 0) > 0 || (k ? Date.now() - new Date(k.value).getTime() < 20 * 3600e3 : false);
  }

  private async runNext(): Promise<void> {
    if (this.state.running || !this.queued.length) return;
    const now = Date.now();
    this.runs = this.runs.filter((t) => now - t < 24 * 3600e3);
    const lastHour = this.runs.filter((t) => now - t < 3600e3).length;
    this.state.today = this.runs.length;
    if (this.runs.length >= this.opts.maxPerDay) { this.state.waiting = `daily cap of ${this.opts.maxPerDay} checks reached`; return; }
    if (lastHour >= this.opts.maxPerHour) { this.state.waiting = `hourly cap of ${this.opts.maxPerHour} checks reached`; return; }
    const limits = await loadLimits(this.hub.db);
    const five = limits?.five_hour;
    if (five && five.used_pct >= this.opts.pauseAtFiveHourPct && (!five.resets_at || new Date(five.resets_at).getTime() > now)) {
      this.state.waiting = `Claude 5-hour limit at ${Math.round(five.used_pct)}%: waiting for the reset`;
      return;
    }
    this.state.waiting = null;
    const job = this.queued.shift()!;
    this.state.queue = this.queued.map(({ ticket, agent }) => ({ ticket, agent }));
    this.runs.push(now);
    this.state.today = this.runs.length;
    this.state.running = { ticket: job.ticket, agent: job.agent, started_at: new Date().toISOString() };
    await this.hub.db.query(`INSERT INTO kv (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [`delivery_check:${job.ticket}`, new Date().toISOString()]);
    const allowed = ["mcp__agents-hub", PROD_DEALROOM, "mcp__claude_ai_Linear", "Skill", "Read", "Glob", "Grep", "WebSearch", "WebFetch",
      coresignalTool()];
    const args = ["-p", PROMPT(job.ticket, job.agent, job.parent), "--model", REVIEW_MODEL, "--effort", "high", "--output-format", "stream-json", "--verbose",
      "--allowedTools", ...allowed, "--disallowedTools", "mcp__claude_ai_DR_Internal_MCP", "--no-session-persistence"];
    try {
      const out = this.opts.exec ? await this.opts.exec(args) : await this.run(args);
      const limitsNow = limitsFromStream(out, "chat");
      if (limitsNow) await saveLimits(this.hub.db, limitsNow).catch(() => {});
      const res = resultFromOutput(out);
      if (res.is_error) throw new Error(String(res.result ?? "check failed").slice(0, 200));
      this.state.last = { ticket: job.ticket, at: new Date().toISOString(), ok: true };
    } catch (e) {
      const error = (e as Error).message.slice(0, 200);
      this.state.last = { ticket: job.ticket, at: new Date().toISOString(), ok: false, error };
      await this.hub.addEvent({ agentId: null, ticket: job.ticket, type: "alert", body: `Delivery check of ${job.ticket} failed: ${error}`, source: "system" });
    } finally {
      this.state.running = null;
      this.child = null;
    }
    await this.runNext();
  }

  private run(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.opts.exe!, args, { cwd: this.opts.cwd, env: claudeChildEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      this.child = child;
      let out = "", err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const t = setTimeout(() => { child.kill(); reject(new Error(`timed out after ${Math.round(this.opts.timeoutMs / 60e3)} min`)); }, this.opts.timeoutMs);
      child.on("error", (e) => { clearTimeout(t); reject(e); });
      child.on("close", (code) => {
        clearTimeout(t);
        if (out.includes('"type":"result"')) resolve(out);
        else reject(new Error(`claude exited with code ${code}: ${(err || out).slice(0, 200)}`));
      });
    });
  }
}
