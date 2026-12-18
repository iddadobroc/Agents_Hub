/**
 * Standby orchestrator: when Claude has no usage left, another agent (Astra, a Cursor Cloud Agent) answers in the
 * hub chat in Claude's place, so the owner and the Grok orchestrators are never left without an orchestrator.
 *
 * - Mode (Mission Control, kv `standby:mode`): "auto" = only while Claude is out of usage; "on" = always (Claude's
 *   runs are skipped); "off" = never.
 * - "Out of usage" is detected from a failed Claude run (usage-limit error) or from the plan limits the hub reads
 *   (a window with status "rejected"). It lasts until the limit resets (or one hour when the reset time is unknown);
 *   the next message after that tries Claude again. A successful Claude run ends it at once.
 * - While it lasts, every message that would start a Claude run is relayed to the standby bot with a STANDBY preamble.
 *   Its answer comes back to the chat as its own message (its @mentions reach the Groks and the owner).
 * - Decision answers wait for Claude (the standby bot has no hub tools in the cloud); Grok-started relays are capped
 *   per hour (the standby model is expensive). The owner's pause of Claude also stops the standby.
 * - Handover: when Claude is back, its next run is told the window in which the standby answered, to pick up what is open.
 */
import type { Hub } from "../core/hub.js";
import type { Chat, ChatMessage } from "./chat.js";
import { loadLimits, type ClaudeLimits } from "../usage/claude-limits.js";
import { OWNER, OWNER_NAME } from "../core/owner.js";

export type StandbyMode = "auto" | "on" | "off";
export const STANDBY_MODES: StandbyMode[] = ["auto", "on", "off"];
export const isStandbyMode = (m: unknown): m is StandbyMode => typeof m === "string" && (STANDBY_MODES as string[]).includes(m);

/** Claude out of usage: since when, until when (expected reset), why. */
export interface ClaudeOut { since: string; until: string; reason: string }
/** The last finished standby window, for Claude's handover. */
export interface StandbyWindow { since: string; until: string }

const MODE_KEY = "standby:mode";
const OUT_KEY = "claude:out";
const LAST_KEY = "standby:last_window";
const DECISIONS_KEY = "standby:pending_decisions";

/** Error text of a Claude Code run that hit a plan limit (not a transient overload). */
export const USAGE_LIMIT_RE = /usage limit|rate[ -]?limit|limit (?:reached|exceeded)|hit your (?:usage |session |weekly )?limit|out of (?:extra )?usage|credit balance is too low|weekly limit|5-hour limit|session limit/i;

/** Reset time in a usage-limit error: "…usage limit reached|1797260400" (epoch seconds). */
export function resetFromError(text: string): string | null {
  const m = text.match(/\|(\d{10})\b/);
  return m ? new Date(Number(m[1]) * 1000).toISOString() : null;
}

/** Plan limits that block Claude now: the latest reset of the windows marked "rejected", if it is still ahead. */
export function outUntilFromLimits(l: ClaudeLimits | null, now = Date.now()): string | null {
  if (!l) return null;
  const until = [l.five_hour, l.seven_day]
    .filter((w) => w && w.status === "rejected" && w.resets_at && Date.parse(w.resets_at) > now)
    .map((w) => Date.parse(w!.resets_at!));
  return until.length ? new Date(Math.max(...until)).toISOString() : null;
}

/** Local time in the owner's zone (HUB_TIMEZONE), e.g. "Thu 14:00 (Lisbon)". */
const local = (iso: string) => {
  const tz = process.env.HUB_TIMEZONE || "UTC";
  const t = new Date(iso).toLocaleString("en-GB", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit" });
  return `${t} (${tz.split("/").pop()!.replace(/_/g, " ")})`;
};

export interface StandbyOptions {
  /** Chat channel (account = Bot ID) of the standby bot, e.g. a Cursor Cloud Agent. */
  bot: string;
  /** Its protocol ticket (Cursor bot `protocolTicket`), named in the preamble. */
  protocolTicket?: string;
  defaultMode: StandbyMode;
  /** Relays started by Grok messages per hour (the owner's messages are never capped). */
  maxGrokPerHour: number;
  /** How long "out of usage" lasts when the reset time is unknown. */
  unknownResetMinutes?: number;
}

export class Standby {
  /** Called when Claude is back and decision answers were left for it during the standby. */
  onBack: (() => void) | null = null;

  constructor(private hub: Hub, private chat: Chat, readonly opts: StandbyOptions) {}

  private async kvGet<T>(key: string): Promise<T | null> {
    const [r] = await this.hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [key]);
    if (!r) return null;
    try { return JSON.parse(r.value) as T; } catch { return null; }
  }
  private async kvSet(key: string, v: unknown) {
    await this.hub.db.query(`INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(v)]);
  }
  private async kvDel(key: string) { await this.hub.db.query(`DELETE FROM kv WHERE key = $1`, [key]); }

  async mode(): Promise<StandbyMode> {
    const m = await this.kvGet<string>(MODE_KEY);
    return isStandbyMode(m) ? m : this.opts.defaultMode;
  }

  async setMode(mode: StandbyMode) {
    await this.kvSet(MODE_KEY, mode);
    if (mode === "off") await this.markBack("standby switched off");
    // Back to Claude (off, or auto with Claude available): decision answers left during the standby go to Claude now.
    if (mode !== "on" && !(await this.kvGet<ClaudeOut>(OUT_KEY))) await this.flushDecisions();
  }

  private async flushDecisions() {
    if (!(await this.kvGet<boolean>(DECISIONS_KEY))) return;
    await this.kvDel(DECISIONS_KEY);
    this.onBack?.();
  }

  /** The standby bot's chat label (e.g. "Astra"), or null when it has no channel. */
  async label(): Promise<string | null> {
    return (await this.chat.channels()).find((c) => c.account === this.opts.bot)?.label ?? null;
  }

  /** Claude's current "out of usage" state; expires by itself at the reset time. */
  async out(now = Date.now()): Promise<ClaudeOut | null> {
    const o = await this.kvGet<ClaudeOut>(OUT_KEY);
    if (o && Date.parse(o.until) > now) return o;
    if (o) await this.markBack("limit reset");
    // Plan limits read by the hub (chat runs or the Mission Control probe) may already say Claude is blocked.
    const until = outUntilFromLimits(await loadLimits(this.hub.db), now);
    if (until) return this.markOut("plan limit reached", until);
    return null;
  }

  /** Whether messages for Claude go to the standby bot right now. */
  async active(): Promise<boolean> {
    if (!(await this.label())) return false;
    const mode = await this.mode();
    if (mode === "off") return false;
    if (mode === "on") return true;
    return Boolean(await this.out());
  }

  /** Claude hit a limit: start (or extend) the standby window and tell the chat once. */
  async markOut(reason: string, until?: string | null): Promise<ClaudeOut> {
    const cur = await this.kvGet<ClaudeOut>(OUT_KEY);
    const end = until ?? new Date(Date.now() + (this.opts.unknownResetMinutes ?? 60) * 60e3).toISOString();
    const o: ClaudeOut = { since: cur?.since ?? new Date().toISOString(), until: cur && Date.parse(cur.until) > Date.parse(end) ? cur.until : end, reason: reason.slice(0, 200) };
    await this.kvSet(OUT_KEY, o);
    if (!cur && (await this.mode()) !== "off") {
      const label = (await this.label()) ?? "the standby bot";
      await this.chat.post({ author: OWNER, kind: "system",
        text: `Claude has no usage left (${o.reason}; back around ${local(o.until)}). ${label} stands in: messages for Claude go to ${label} until then.` });
    }
    return o;
  }

  /** Claude answered again (or the limit reset): close the window and keep it for the handover. */
  async markBack(why: string) {
    const cur = await this.kvGet<ClaudeOut>(OUT_KEY);
    if (!cur) return;
    await this.kvDel(OUT_KEY);
    await this.kvSet(LAST_KEY, { since: cur.since, until: new Date().toISOString() } satisfies StandbyWindow);
    await this.chat.post({ author: OWNER, kind: "system", text: `Claude is available again (${why}). Messages for Claude go to Claude.` });
    if ((await this.mode()) !== "on") await this.flushDecisions();
  }

  /** The finished standby window Claude has not picked up yet (cleared with `handoverDone`). */
  async lastWindow(): Promise<StandbyWindow | null> { return this.kvGet<StandbyWindow>(LAST_KEY); }
  async handoverDone() { await this.kvDel(LAST_KEY); }

  /** A decision answer arrived while Claude is out: it waits for Claude (applied at its first run back). */
  async deferDecision() {
    await this.kvSet(DECISIONS_KEY, true);
  }

  private async grokRelaysLastHour(): Promise<number> {
    const [r] = await this.hub.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chat_messages WHERE author_kind = 'grok' AND ts > now() - interval '1 hour'
         AND (deliveries->$1->>'standby') = 'true'`, [this.opts.bot],
    );
    return r?.n ?? 0;
  }

  /** Relay a message meant for Claude to the standby bot. Returns false when it was not relayed. */
  async relay(m: ChatMessage, from: "owner" | "grok"): Promise<boolean> {
    if (m.author === this.opts.bot) return false; // never its own messages (loop)
    if (m.deliveries?.[this.opts.bot]) return false; // the message named it: already delivered
    if (from === "grok" && (await this.grokRelaysLastHour()) >= this.opts.maxGrokPerHour) {
      const [note] = await this.hub.db.query(`SELECT 1 FROM chat_messages WHERE text LIKE 'Standby cap:%' AND ts > now() - interval '1 hour' LIMIT 1`);
      if (!note) await this.chat.post({ author: OWNER, kind: "system",
        text: `Standby cap: ${this.opts.maxGrokPerHour} Grok messages relayed to ${(await this.label()) ?? "the standby bot"} in the last hour. Further Grok messages for Claude wait; yours always go through.` });
      return false;
    }
    const o = await this.kvGet<ClaudeOut>(OUT_KEY);
    return this.chat.relay(m, this.opts.bot, standbyPreamble(o, from, this.opts.protocolTicket));
  }
}

/** What the standby bot is told on top of the message (it runs in the cloud: no hub tools, only its final reply). */
export function standbyPreamble(o: ClaudeOut | null, from: "owner" | "grok", protocolTicket = ""): string {
  return [
    `**STANDBY ORCHESTRATOR** — Claude, the lead orchestrator, ${o ? `has no usage left until about ${local(o.until)}` : "is not answering now"}. ` +
      `Until then you stand in for Claude in the Agents Hub chat (${OWNER_NAME} > you > Grok orchestrators and bots). This message was addressed to Claude.`,
    `- Act as Claude would: CLAUDE.md at the repo root (orchestrator rules) and your protocol${protocolTicket ? ` ${protocolTicket}` : ""} (domain rules) apply.`,
    `- On your own: answer ${OWNER_NAME}; rulings, clarifications and corrections for the Grok orchestrators and bots; a few certain fixes in prod Dealroom (report old → new); Traps lines in a ticket description.`,
    `- Not on your own: new tickets or batches, routing or starting bots, merges, deletions, HQ changes, ERDB moves. Put the proposal to @${OWNER} and wait for the OK in the chat.`,
    "- You have no Agents Hub tools: your final message is posted in the hub chat as yours. Start it with the @names who must act " +
      `(@${OWNER}, @grok1, @grok2, @neon, @grok47; several are fine), ≤ 10 short lines, in the language of the message${from === "owner" ? ` (${OWNER_NAME} writes Italian or English)` : " (English for the Groks)"}.`,
    "- Directives, decisions-queue items and hub memory wait for Claude: list them on a last line `For Claude: …` (Claude reads it when back).",
    from === "grok" ? "- If the Grok's message only confirms or reports status, reply with exactly NO_REPLY." : "",
  ].filter(Boolean).join("\n");
}
