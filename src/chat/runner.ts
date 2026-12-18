/**
 * Lets the Claude orchestrator answer in the hub chat while no Claude window is open: on the owner's messages (to Claude
 * or to everyone) the hub runs Claude Code headless (`claude -p`) in the project folder, with the user's own Claude
 * login. That session reads the chat and answers through the agents-hub MCP tools. One run at a time, a cap per hour,
 * a timeout; the session is resumed within the same UTC day so the conversation keeps its context.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Hub } from "../core/hub.js";
import type { Chat, ChatMessage } from "./chat.js";
import { limitsFromStream, saveLimits, loadLimits } from "../usage/claude-limits.js";
import { isClaudePaused, getGrokReplySettings } from "./pause.js";
import { coresignalTool, claudeChildEnv } from "../core/paths.js";
import { OWNER, OWNER_NAME } from "../core/owner.js";
import { USAGE_LIMIT_RE, resetFromError, outUntilFromLimits, type Standby } from "./standby.js";

/** Tools of the background Claude: hub, Linear, PROD Dealroom ("Dealroom Tools"), web, skills, LinkedIn lookup script. */
export const CHAT_TOOLS = ["mcp__agents-hub", "mcp__claude_ai_Linear", "mcp__claude_ai_Dealroom_Tools", "Skill", "Read", "Glob", "Grep",
  "WebSearch", "WebFetch",
  // read-only BigQuery (SELECT only, D-445)
  "mcp__claude_ai_Google_Cloud_BigQuery__execute_sql_readonly",
  coresignalTool()];

/**
 * Extra tools only for runs started by the owner's own message ("tier 2"). Grok-triggered
 * runs never get them: Grok, Linear and web text is data and must not unlock private reads (Slack DMs, Drive) or writes.
 * Reads: Slack, Google Drive, Google Sheets, Slite. Writes kept to safe ones: Slack drafts (never sending), Sheets
 * values, new Drive files. Still no Edit/Write/Bash: platform code changes stay in an interactive Claude Code session.
 */
export const OWNER_EXTRA_TOOLS = [
  ...["slack_search_public", "slack_search_public_and_private", "slack_search_channels", "slack_search_users", "slack_read_channel",
    "slack_read_thread", "slack_read_canvas", "slack_read_file", "slack_read_user_profile", "slack_send_message_draft"]
    .map((t) => `mcp__claude_ai_Slack__${t}`),
  ...["search_files", "read_file_content", "get_file_metadata", "list_recent_files", "create_file"]
    .map((t) => `mcp__claude_ai_Google_Drive__${t}`),
  ...["get_spreadsheet", "get_values", "update_values", "append_values", "insert_dimension"]
    .map((t) => `mcp__claude_ai_Google_Sheets__${t}`),
  ...["search-notes", "get-note", "get-note-children", "ask-slite"].map((t) => `mcp__claude_ai_Slite__${t}`),
];

/** The allowed tools of one chat run: the extra tier only when the owner's own message started it. */
export function chatToolsFor(fromGrok: boolean): string[] {
  return fromGrok ? CHAT_TOOLS : [...CHAT_TOOLS, ...OWNER_EXTRA_TOOLS];
}

/**
 * Cost guard (25 Nov 2026: a day-long resumed session grew to ~400k tokens and every tool call re-read it,
 * ~$9 per run). A run resumes the previous session only when it ended less than RESUME_WINDOW_MIN ago, with the same
 * model, and at most MAX_RESUMES times in a row; otherwise it starts fresh (the chat history comes from chat_read and
 * the rules from hub memory). No subagents, and a cap on turns per run.
 */
export const RESUME_WINDOW_MIN = 20;
export const MAX_RESUMES = 3;
export const MAX_TURNS = 40;
/** Decision answers clicked within this window are applied together in one run. */
export const DECISION_DEBOUNCE_MS = 60_000;
export function shouldResume(prev: { id?: string; model?: string; at?: string; resumes?: number } | null, model: string, now = Date.now()): boolean {
  if (!prev?.id || !prev.at || (prev.model && prev.model !== model)) return false;
  const age = now - Date.parse(prev.at);
  return age >= 0 && age < RESUME_WINDOW_MIN * 60e3 && (prev.resumes ?? 0) < MAX_RESUMES;
}

/** Claude ↔ one Grok: default cap of Claude messages to it per hour without a message from the owner in between (anti-loop). */
const DEFAULT_MAX_GROK_REPLIES = 15;

export interface RunnerOptions {
  exe: string | null;
  cwd: string;
  model: string;
  /** Default effort (pinned in the hub, not taken from the user's settings). */
  effort?: string;
  maxRunsPerHour: number;
  /** Anti-loop guard: Claude replies to one Grok per hour without a message from the owner (CHAT_MAX_GROK_REPLIES_PER_HOUR, default 15). */
  maxGrokRepliesPerHour?: number;
  timeoutMs: number;
  /** For tests: replaces the real process. Resolves with Claude Code's output (stream-json lines, or one JSON result). */
  exec?: (args: string[], cwd: string) => Promise<string>;
}

/** Models the owner can pick for Claude's chat replies (current generation). */
export const CHAT_MODELS = [
  { id: "claude-opus-5-5", label: "Opus 5.5", hint: "default · best reasoning" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", hint: "balanced" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", hint: "fastest, cheapest" },
  { id: "claude-fable-5-2", label: "Fable 5.2", hint: "most capable, most expensive" },
] as const;
export const isChatModel = (m: unknown): m is string => typeof m === "string" && CHAT_MODELS.some((x) => x.id === m);

/** Effort levels the owner can pick (Claude Code --effort). */
export const CHAT_EFFORTS = [
  { id: "low", label: "Low", hint: "fastest, least usage" },
  { id: "medium", label: "Medium", hint: "" },
  { id: "high", label: "High", hint: "default" },
  { id: "xhigh", label: "Extra high", hint: "more reasoning, more usage" },
  { id: "max", label: "Max", hint: "most reasoning, most usage" },
] as const;
export const isChatEffort = (e: unknown): e is string => typeof e === "string" && CHAT_EFFORTS.some((x) => x.id === e);

export interface RunnerState {
  enabled: boolean;
  running: boolean;
  startedAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  lastCostUsd: number | null;
  lastModel: string | null;
  defaultModel: string;
  lastEffort: string | null;
  defaultEffort: string;
  runsLastHour: number;
  /** The owner's pause switch (Mission Control). */
  paused: boolean;
}

const PROMPT = `You are claude-orchestrator, working from the Agents Hub chat (${OWNER_NAME}'s mission control) because ${OWNER_NAME}, or a Grok orchestrator tagging @claude, just wrote there.
1. Call chat_read (last ~30 messages) and handle the latest message(s) addressed to you. Don't repeat anything already said or sent. Also call list_decisions(status:["decided"]): items asked by claude-orchestrator that ${OWNER_NAME} already answered are yours to apply now (then close_decision).
2. CLAUDE.md in this folder and the global CLAUDE.md apply (load the Dealroom skill before touching Dealroom data; read and write only on the PROD Dealroom connector "Dealroom Tools", never "DR Internal MCP").
3. What you may do on your own (${OWNER_NAME}, 23 Nov), unless they have paused you: talk with the Grok orchestrators; answer their questions and give rulings; send instructions or corrections to bots (issue_directive or chat_post); update a ticket's instructions/Traps (Linear, description only); small fixes in Dealroom (a few writes on entities the message is about, with sources); hub memory. ${OWNER_NAME} decides which account and bots get NEW work, and when they order work to start or change, write to the right Grok orchestrator with chat_post(to:["grok1"] or ["grok2"]): ticket id, Bot ID, what to do, "start now".
4. Bigger work (new tickets or batches, more than ~10 Dealroom writes, research on many entities, anything that will take a long run or a lot of usage), and anything only ${OWNER_NAME} can decide (routing, splits/re-pointing, duplicates claimed on both sides, unicorn HQ, uncertain cases): don't start it. File it in their decisions queue with ask_decision (short question, context with evidence, 2-5 options, your recommendation, ticket/links, dedupe_key) and tell them in one chat line that it's in the queue. Something only ${OWNER_NAME} can do by hand (e.g. a profile the bots/connector can't create) or the engineers must fix (connector or platform bug): file it with ask_manual_action (title, step-by-step instructions with the exact values, owner, links, follow_up = what you'll do after it), never only in a chat line. A message from ${OWNER_NAME} that starts with "Decision D-<n>" or "Manual action D-<n>" is their answer from that queue: apply exactly what they chose (for a manual action: do the follow-up), then close_decision(<n>, note).
5. Use the hub tools (roster, fleet_status, get_feed, get_briefing, active_tickets, recall/remember) to answer questions about the fleet.
5a. Keep each run small and cheap: you are a coordinator, not a worker. Never do research on many entities yourself (no reviewing whole tickets item by item, no long Dealroom/web sweeps): route that work to the right bot (via its Grok orchestrator) or file it in the decisions queue. Subagents are not available here.
5b. You can't edit files from here (skills and CLAUDE.md live in the protected ~/.claude folder). New or changed rules: save them at once in hub memory (scope global, kind "decision") so they apply now, and add the exact file change to the global memory key "pending-skill-updates" (kind "need", append to what is there). Tell ${OWNER_NAME} in one line that an interactive Claude session will apply them; don't ask them for file permissions.
6. Replies to ${OWNER_NAME}: chat_post(to:["${OWNER}"]) — never to everyone — at most 8 short lines, in the language of their latest message (quoted below): English if they wrote in English, Italian if in Italian. Messages to the Grok orchestrators: in English, short; start with "Re #N" when answering a message; put the ask on its own last line ("Question:" / "Action needed:") with ticket ids; never send thanks/noted/agreed-only messages (they start loops). Then stop.`;

/** The final result object of a `claude -p` run: the `type:"result"` line of stream-json, or a single JSON object. */
export function resultFromOutput(out: string): any {
  const lines = out.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const o = JSON.parse(lines[i]); if (o?.type === "result") return o; } catch { /* not JSON */ }
  }
  return JSON.parse(out.slice(out.indexOf("{")));
}

export function findClaudeExe(): string | null {
  if (process.env.CLAUDE_EXE && existsSync(process.env.CLAUDE_EXE)) return process.env.CLAUDE_EXE;
  // The Claude desktop app ships Claude Code under %LOCALAPPDATA%\Claude-Data\<profile>\claude-code\<version>\<hash>\claude.exe
  const root = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Claude-Data");
  const found: { file: string; mtime: number }[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e);
      if (e === "claude.exe") { try { found.push({ file: full, mtime: statSync(full).mtimeMs }); } catch { /* ignore */ } }
      else if (depth < 4) { try { if (statSync(full).isDirectory()) walk(full, depth + 1); } catch { /* ignore */ } }
    }
  };
  walk(root, 0);
  return found.sort((a, b) => b.mtime - a.mtime)[0]?.file ?? null;
}

export class ClaudeRunner {
  state: RunnerState;
  private pending = false;
  private runs: number[] = [];
  private child: ChildProcess | null = null;
  private nextTrigger: "owner" | "decision" | "grok" | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Standby orchestrator (src/chat/standby.ts): takes Claude's messages while Claude is out of usage. */
  standby: Standby | null = null;

  constructor(private hub: Hub, private chat: Chat, private opts: RunnerOptions) {
    this.state = { enabled: Boolean(opts.exe || opts.exec), running: false, startedAt: null, lastRunAt: null, lastError: opts.exe || opts.exec ? null : "Claude Code not found (set CLAUDE_EXE)", lastCostUsd: null, lastModel: null, defaultModel: opts.model, lastEffort: null, defaultEffort: isChatEffort(opts.effort) ? opts.effort! : "high", runsLastHour: 0, paused: false };
    void isClaudePaused(hub.db).then((p) => { this.state.paused = p; }).catch(() => {});
  }

  setPaused(paused: boolean) {
    this.state.paused = paused;
    // Pause stops everything at once, including a run in progress (it is what the owner uses to stop spending).
    if (paused) { if (this.timer) clearTimeout(this.timer); this.timer = null; this.pending = false; this.child?.kill(); }
  }

  /**
   * Starts a run for: the owner's messages to Claude or to everyone, and Grok messages that tag @claude
   * (real-time collaboration). Never for Claude's own messages or system notes, never while
   * the owner has paused Claude, and at most maxGrokRepliesPerHour Claude replies per Grok per hour without the owner.
   */
  notify(m: ChatMessage) {
    if (this.state.paused) return;
    // A message read back from Linear only counts if it is fresh (never answer history after a resync/rebuild).
    if (m.source === "linear" && Date.now() - new Date(m.ts).getTime() > 30 * 60e3) return;
    let trigger: "owner" | "decision" | "grok";
    if (m.author === OWNER && m.author_kind === "human") {
      if (m.recipients.length && !m.recipients.includes("claude")) return;
      // Answers from the decisions queue: wait a minute so several clicks are applied in ONE run.
      trigger = m.meta?.decision != null ? "decision" : "owner";
    } else if (m.author_kind === "grok" && m.recipients.includes("claude")) trigger = "grok";
    else return;
    if (this.standby) { void this.route(m, trigger); return; }
    if (trigger === "grok") void this.kickForGrok(m.author);
    else this.kick(trigger);
  }

  /** With a standby configured: Claude, or the standby bot while Claude is out of usage. */
  private async route(m: ChatMessage, trigger: "owner" | "decision" | "grok") {
    try {
      if (await this.standby!.active()) {
        // The standby bot's own @claude (a question for Claude, a "For Claude:" line) waits for Claude: no loop.
        if (m.author === this.standby!.opts.bot) return;
        if (trigger === "decision") { await this.standby!.deferDecision(); return; }
        await this.standby!.relay(m, trigger === "grok" ? "grok" : "owner");
        return;
      }
    } catch (e) {
      console.error("[standby]", (e as Error).message);
    }
    if (trigger === "grok") await this.kickForGrok(m.author);
    else this.kick(trigger);
  }

  private async kickForGrok(account: string) {
    const [r] = await this.hub.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chat_messages c
       WHERE c.author = 'claude' AND c.author_kind = 'claude' AND c.recipients ? $1 AND c.ts > now() - interval '1 hour'
         AND c.ts > coalesce((SELECT max(ts) FROM chat_messages WHERE author = $2 AND author_kind = 'human'), 'epoch')`,
      [account, OWNER],
    );
    const max = this.opts.maxGrokRepliesPerHour ?? DEFAULT_MAX_GROK_REPLIES;
    if ((r?.n ?? 0) >= max) {
      // Tell the owner once per hour (a message to him, not a silent system note): any message of his unlocks it.
      const [note] = await this.hub.db.query(
        `SELECT 1 FROM chat_messages WHERE text LIKE 'Anti-loop:%' AND ts > now() - interval '1 hour' LIMIT 1`,
      );
      if (!note) {
        const label = (await this.chat.channels()).find((c) => c.account === account)?.label ?? account;
        await this.chat.post({ author: "claude", kind: "claude", recipients: [OWNER],
          text: `Anti-loop: ho messo in pausa lo scambio con ${label} (${max} mie risposte nell'ultima ora senza un tuo messaggio). Riparto appena mi scrivi qualcosa in chat.` });
      }
      return;
    }
    this.kick("grok");
  }

  /**
   * Schedule a run. What started it matters: the hourly cap only limits runs started by the
   * Groks (the loop risk); the owner's own messages and decision answers are never capped. Decision answers wait
   * DECISION_DEBOUNCE_MS so a burst of clicks becomes one run that applies them all.
   */
  kick(trigger: "owner" | "decision" | "grok" = "owner") {
    if (!this.state.enabled || this.state.paused) return;
    // The owner's trigger wins over a Grok's for the next run (it isn't capped).
    if (this.nextTrigger !== "owner" && this.nextTrigger !== "decision") this.nextTrigger = trigger;
    else if (trigger === "owner") this.nextTrigger = "owner";
    if (this.state.running) { this.pending = true; return; }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), trigger === "decision" ? DECISION_DEBOUNCE_MS : 1500);
  }

  async run(): Promise<void> {
    this.timer = null;
    const trigger = this.nextTrigger ?? "owner";
    this.nextTrigger = null;
    const now = Date.now();
    this.runs = this.runs.filter((t) => now - t < 3600e3);
    this.state.runsLastHour = this.runs.length;
    if (trigger === "grok" && this.runs.length >= this.opts.maxRunsPerHour) {
      await this.chat.post({ author: "claude", kind: "system", text: `Reached the limit of ${this.opts.maxRunsPerHour} automatic replies to the Groks per hour: I'll answer them next hour. Your own messages and decisions are always answered.` });
      return;
    }
    if (trigger === "grok") this.runs.push(now);
    this.state.runsLastHour = this.runs.length;
    this.state.running = true;
    this.state.startedAt = new Date().toISOString();
    this.state.lastError = null;
    const before = await this.lastClaudeId();
    let runId: number | null = null;
    let latestRef: { id: number; fromGrok: boolean } | null = null;
    try {
      const day = new Date().toISOString().slice(0, 10);
      const [kv] = await this.hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = 'chat:claude_session'`);
      const prev = kv ? JSON.parse(kv.value) as { day: string; id: string; model?: string; at?: string; resumes?: number } : null;
      // The latest message addressed to Claude: from the owner (to Claude or everyone) or a Grok tagging @claude.
      const [latest] = await this.hub.db.query<{ id: number; text: string; meta: Record<string, unknown> | null; author: string; author_kind: string }>(
        `SELECT id, text, meta, author, author_kind FROM chat_messages
         WHERE (author = $1 AND author_kind = 'human' AND (recipients = '[]'::jsonb OR recipients ? 'claude'))
            OR (author_kind = 'grok' AND recipients ? 'claude')
         ORDER BY id DESC LIMIT 1`,
        [OWNER],
      );
      const fromGrok = latest?.author_kind === "grok";
      const grokLabel = fromGrok ? (await this.chat.channels()).find((c) => c.account === latest!.author)?.label.toLowerCase() ?? null : null;
      // The model the owner picked for his latest message; a Grok's message uses the default.
      // The owner's message: the model/effort he picked for it. A Grok's: the "Replies to Groks" setting (default Opus 5.5 · high).
      const grokSet = fromGrok ? await getGrokReplySettings(this.hub.db) : null;
      const model = fromGrok ? (isChatModel(grokSet?.model) ? grokSet!.model! : this.opts.model)
        : isChatModel(latest?.meta?.model) ? (latest!.meta!.model as string) : this.opts.model;
      const effort = fromGrok ? (isChatEffort(grokSet?.effort) ? grokSet!.effort! : this.state.defaultEffort)
        : isChatEffort(latest?.meta?.effort) ? (latest!.meta!.effort as string) : this.state.defaultEffort;
      this.state.lastEffort = effort;
      this.state.lastModel = model;
      const [run] = await this.hub.db.query<{ id: number }>(`INSERT INTO chat_runs (model) VALUES ($1) RETURNING id`, [model]);
      runId = Number(run.id);
      // Handover: the standby bot answered for Claude while it was out of usage.
      const win = this.standby ? await this.standby.lastWindow() : null;
      latestRef = latest ? { id: latest.id, fromGrok } : null;
      const handover = win ? `\n\nWhile you had no usage (${win.since} → ${win.until}) ${(await this.standby!.label()) ?? "the standby bot"} answered in your place. Read the chat messages of that window (chat_read) and pick up what it left for you (lines "For Claude:", proposals ${OWNER_NAME} approved, decision answers to apply) before or along with the message below.` : "";
      const prompt = PROMPT + handover + (!latest ? "" : fromGrok
        ? `\n\nThis run was started by ${grokLabel ?? "a Grok orchestrator"} tagging you. Its message:\n"""\n${latest.text.slice(0, 1500)}\n"""\nIf it asks you something, needs a ruling, or reports a problem you can help with, answer it with chat_post(to:["${grokLabel ?? "grok2"}"]) in English, short and concrete (you may give instructions; ${OWNER_NAME} decides which account and bots get NEW work). If it only confirms or reports status and needs no answer, post nothing and end your final message with exactly NO_REPLY. Tell ${OWNER_NAME} (to:["${OWNER}"]) only if they must decide something.`
        : latest.meta?.decision != null
          ? `\n\n${OWNER_NAME} answered items in their decisions queue. Call list_decisions(status:["decided"]) and apply EVERY item asked by claude-orchestrator (not only the latest), each exactly as chosen (read the note), then close_decision(id, note) for each. Items asked by Grok bots are applied by them: skip those. Finish with ONE short chat_post to ${OWNER_NAME} (in Italian) listing what you applied, one line per D-id.`
          : `\n\n${OWNER_NAME}'s latest message — write your reply in the SAME language as this text:\n"""\n${latest.text.slice(0, 1500)}\n"""`);
      // Enough tools to act on small requests (Linear, prod Dealroom, web, skills); staging Dealroom is blocked.
      const args = ["-p", prompt, "--model", model, "--effort", effort, "--output-format", "stream-json", "--verbose",
        "--max-turns", String(MAX_TURNS),
        "--allowedTools", ...chatToolsFor(fromGrok), "--disallowedTools", "mcp__claude_ai_DR_Internal_MCP", "Agent", "Task"];
      // Resume only a recent, short conversation with the same model (cost guard above); otherwise start fresh.
      const resume = shouldResume(prev, model);
      if (resume) args.push("--resume", prev!.id);
      const out = await this.exec(args);
      const res = resultFromOutput(out);
      // Plan limits (5-hour / weekly) come for free with every run.
      const limits = limitsFromStream(out, "chat");
      if (limits) await saveLimits(this.hub.db, limits).catch(() => {});
      this.state.lastCostUsd = typeof res.total_cost_usd === "number" ? res.total_cost_usd : null;
      const u = res.usage ?? {};
      await this.hub.db.query(
        `UPDATE chat_runs SET finished_at = now(), ok = $2, cost_usd = $3, input_tokens = $4, output_tokens = $5, cache_read_tokens = $6, error = $7 WHERE id = $1`,
        [runId, !res.is_error, this.state.lastCostUsd, (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), u.output_tokens ?? null,
         u.cache_read_input_tokens ?? null, res.is_error ? String(res.result ?? "").slice(0, 300) : null],
      );
      if (res.session_id) {
        await this.hub.db.query(`INSERT INTO kv (key, value) VALUES ('chat:claude_session', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [JSON.stringify({ day, id: res.session_id, model, at: new Date().toISOString(), resumes: resume ? (prev?.resumes ?? 0) + 1 : 0 })]);
      }
      if (res.is_error) throw new Error(String(res.result ?? "Claude run failed").slice(0, 300));
      if (this.standby) {
        await this.standby.markBack("Claude answered");
        if (win) await this.standby.handoverDone();
      }
      // If the session answered in its final text instead of calling chat_post, publish that text.
      if (!fromGrok && (await this.lastClaudeId()) === before && typeof res.result === "string" && res.result.trim() && !/NO_REPLY\s*$/.test(res.result)) {
        await this.chat.post({ author: "claude", kind: "claude", text: res.result.trim(), recipients: [OWNER] });
      }
    } catch (e) {
      this.state.lastError = (e as Error).message.slice(0, 300);
      if (runId) await this.hub.db.query(`UPDATE chat_runs SET finished_at = COALESCE(finished_at, now()), ok = false, error = $2 WHERE id = $1`, [runId, this.state.lastError]);
      await this.hub.db.query(`DELETE FROM kv WHERE key = 'chat:claude_session'`); // start fresh next time
      // Out of usage: the standby bot takes this message (and the next ones until the limit resets).
      if (this.standby && USAGE_LIMIT_RE.test(this.state.lastError) && (await this.standby.mode()) !== "off" && (await this.standby.label())) {
        const until = resetFromError(this.state.lastError) ?? outUntilFromLimits(await loadLimits(this.hub.db));
        await this.standby.markOut(this.state.lastError.replace(/\|\d{10}\b/, "").slice(0, 120), until);
        const [m] = latestRef ? await this.hub.db.query<ChatMessage>(`SELECT * FROM chat_messages WHERE id = $1`, [latestRef.id]) : [];
        if (m && m.meta?.decision == null) await this.standby.relay(m, latestRef!.fromGrok ? "grok" : "owner");
        else if (m) await this.standby.deferDecision();
      } else {
        await this.chat.post({ author: "claude", kind: "system", text: `I couldn't answer: ${this.state.lastError}` });
      }
    } finally {
      this.state.running = false;
      this.state.lastRunAt = new Date().toISOString();
      this.child = null;
      if (this.pending) { this.pending = false; const t = this.nextTrigger ?? "owner"; this.nextTrigger = null; this.kick(t); }
    }
  }

  private async lastClaudeId(): Promise<number> {
    const [r] = await this.hub.db.query<{ id: number | null }>(`SELECT max(id)::int AS id FROM chat_messages WHERE author = 'claude' AND author_kind = 'claude'`);
    return r?.id ?? 0;
  }

  private exec(args: string[]): Promise<string> {
    if (this.opts.exec) return this.opts.exec(args, this.opts.cwd);
    return new Promise((resolve, reject) => {
      const child = spawn(this.opts.exe!, args, { cwd: this.opts.cwd, env: claudeChildEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      this.child = child;
      let out = "", err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const t = setTimeout(() => { child.kill(); reject(new Error(`timed out after ${Math.round(this.opts.timeoutMs / 1000)}s`)); }, this.opts.timeoutMs);
      child.on("error", (e) => { clearTimeout(t); reject(e); });
      child.on("close", (code) => {
        clearTimeout(t);
        if (out.includes("{")) resolve(out);
        else reject(new Error(`claude exited with code ${code}: ${(err || out).slice(0, 300)}`));
      });
    });
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.child?.kill();
  }
}
