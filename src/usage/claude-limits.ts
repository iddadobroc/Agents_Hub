/**
 * The owner's Claude plan limits (the "Your usage limits" card in Claude): 5-hour window, weekly window, and whether
 * usage credits (extra usage) are on or in use. Source: the `rate_limit_event` Claude Code prints in stream-json mode
 * after every API call, read from the hub's own Claude runs (chat replies) or from a tiny Haiku probe
 * (~4k tokens, tools/MCP/settings off, no session saved) at most every few minutes while Mission Control is open.
 * The dollar amount of usage credits is not in that event, so it isn't shown here.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import type { Db } from "../db/client.js";
import { claudeChildEnv } from "../core/paths.js";

export interface LimitWindow { used_pct: number; resets_at: string | null; status: string | null }
export interface ClaudeLimits {
  five_hour: LimitWindow | null;
  seven_day: LimitWindow | null;
  /** Usage credits ("extra usage"): enabled on the plan, and whether they are being spent right now. */
  credits: { enabled: boolean; in_use: boolean; status: string | null; resets_at: string | null } | null;
  checked_at: string;
  source: "chat" | "probe";
}

const KV_KEY = "claude:limits";
const iso = (s: unknown) => (typeof s === "number" && s > 0 ? new Date(s * 1000).toISOString() : null);
const win = (w: any): LimitWindow | null =>
  w && typeof w.utilization === "number"
    ? { used_pct: Math.round(w.utilization * 1000) / 10, resets_at: iso(w.resetsAt), status: typeof w.status === "string" ? w.status : null }
    : null;

/** The latest rate_limit_event in Claude Code's stream-json output, as plan limits; null if there is none. */
export function limitsFromStream(out: string, source: ClaudeLimits["source"]): ClaudeLimits | null {
  let info: any = null;
  for (const line of out.split(/\r?\n/)) {
    if (!line.includes('"rate_limit_event"')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "rate_limit_event" && ev.rate_limit_info) info = ev.rate_limit_info;
    } catch { /* partial line */ }
  }
  if (!info) return null;
  const uw = info.unifiedWindows ?? {};
  // Older events carry a single window at the top level.
  const single = info.rateLimitType && typeof info.utilization === "number" ? { [info.rateLimitType]: { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status } } : {};
  const five = win(uw.five_hour ?? (single as any).five_hour);
  const week = win(uw.seven_day ?? (single as any).seven_day);
  if (!five && !week) return null;
  return {
    five_hour: five,
    seven_day: week,
    credits: typeof info.overageEnabled === "boolean" || info.overageStatus
      ? { enabled: info.overageEnabled !== false && info.overageStatus !== "rejected", in_use: info.isUsingOverage === true,
          status: info.overageStatus ?? null, resets_at: iso(info.overageResetsAt) }
      : null,
    checked_at: new Date().toISOString(),
    source,
  };
}

export async function saveLimits(db: Db, l: ClaudeLimits) {
  await db.query(`INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [KV_KEY, JSON.stringify(l)]);
}

export async function loadLimits(db: Db): Promise<ClaudeLimits | null> {
  const [row] = await db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [KV_KEY]);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

export interface ProbeOptions {
  exe: string | null;
  /** Empty working folder for the probe (no CLAUDE.md, no project settings). */
  dir: string;
  /** Re-check at most this often while Mission Control is open. */
  maxAgeMs?: number;
  /** For tests: replaces the real process; resolves with stream-json output. */
  exec?: (args: string[]) => Promise<string>;
}

export class LimitsProbe {
  private running: Promise<ClaudeLimits | null> | null = null;
  lastError: string | null = null;

  constructor(private db: Db, private opts: ProbeOptions) {}

  /** Refresh if the stored limits are older than maxAgeMs (or `force` and older than a minute). Never throws. */
  async maybeRefresh(force = false): Promise<ClaudeLimits | null> {
    if (!this.opts.exe && !this.opts.exec) return loadLimits(this.db);
    if (this.running) return this.running;
    const cur = await loadLimits(this.db);
    const age = cur ? Date.now() - new Date(cur.checked_at).getTime() : Infinity;
    if (age < (force ? 60e3 : this.opts.maxAgeMs ?? 10 * 60e3)) return cur;
    this.running = this.probe().finally(() => { this.running = null; });
    return this.running;
  }

  private async probe(): Promise<ClaudeLimits | null> {
    const args = ["-p", "Reply with OK", "--model", "claude-haiku-5-5", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--tools", "", "--disable-slash-commands", "--no-session-persistence", "--setting-sources", "", "--max-turns", "1"];
    try {
      const out = this.opts.exec ? await this.opts.exec(args) : await this.run(args);
      const l = limitsFromStream(out, "probe");
      if (!l) { this.lastError = "no rate-limit info in Claude Code's output"; return loadLimits(this.db); }
      this.lastError = null;
      await saveLimits(this.db, l);
      return l;
    } catch (e) {
      this.lastError = (e as Error).message.slice(0, 200);
      return loadLimits(this.db);
    }
  }

  private run(args: string[]): Promise<string> {
    mkdirSync(this.opts.dir, { recursive: true });
    return new Promise((resolve, reject) => {
      const child = spawn(this.opts.exe!, args, { cwd: this.opts.dir, env: claudeChildEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      const t = setTimeout(() => { child.kill(); reject(new Error("limits check timed out")); }, 60e3);
      child.on("error", (e) => { clearTimeout(t); reject(e); });
      child.on("close", () => { clearTimeout(t); resolve(out); });
    });
  }
}
