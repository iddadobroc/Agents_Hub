/**
 * Cursor Cloud Agents bridge: Neon (Gemini 4 Neon) and Grok 4.7 run as Cursor Cloud Agents.
 * They keep working through Linear comments like the Grok bots; this bridge adds what Linear can't give:
 *  - chat → agent: a hub chat message to "Neon"/"Grok47" is sent to the bot's live Cursor agent (steer while it runs,
 *    follow-up when idle) or starts a new agent with the bot's protocol preamble;
 *  - agent → chat: the final reply of every run of one of the bots is posted in the hub chat as the bot's message
 *    (an @claude / @owner at the start wakes that participant, as for the Grok orchestrators);
 *  - usage: tokens and cost of every run (GET /v1/agents/{id}/usage) are stored in `usage` for the bot, per run;
 *  - directives: a HUB DIRECTIVE for a Cursor bot is also steered into its live agent, so it reads it at once.
 * Uses a user API key (CURSOR_API_KEY, Cloud Agents permission). No admin key needed.
 */
import { createHash } from "node:crypto";
import type { Hub, Agent } from "../core/hub.js";
import type { Chat, ChatMessage, Channel, Delivery, CursorTransport } from "../chat/chat.js";
import { OWNER, OWNER_NAME } from "../core/owner.js";

export interface CursorBot {
  id: string;            // Bot ID = Linear label, e.g. cursor-owner-neon
  label: string;         // chat name, e.g. Neon (used for @mentions)
  display: string;       // e.g. Neon Bot
  model: string;         // Cursor model id, e.g. gemini-4-neon
  params: Record<string, string>;
  usageModel: string;    // name shown in usage rows, e.g. gemini-4-neon-high
  protocolTicket: string; // Linear ticket holding its protocol
  account: string;       // Linear user it posts as
}

export interface CursorOptions {
  apiKey: string;
  bots: CursorBot[];
  /** Repository for new agents (the Cursor environment's repo); default: the repo of the bot's latest agent. */
  repoUrl?: string;
  /** An idle agent updated within this many hours gets a follow-up; older → a new agent. */
  followupHours?: number;
  /** Agents created before this are ignored (history before the bridge). */
  since?: Date;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** Team key with read:* (CURSOR_ADMIN_API_KEY): every usage event of the owner's user, IDE included. Optional. */
  adminKey?: string;
  /** Day of the month the Cursor billing cycle starts. */
  cycleDay?: number;
  /** Default pool sizes in USD until the owner calibrates them in Mission Control. */
  poolSizes?: Partial<Record<"other" | "cursor", number>>;
  /** Timeout of the POSTs that hand an agent a message (new agent, follow-up, steer). Cursor answers them slowly:
   *  an agent start took ~90 s on 11 Dec. Reads keep 30 s. Default 150 s. */
  sendTimeoutMs?: number;
  /** After such a POST timed out and the message is not in the conversation yet: wait this long, look once more. */
  recheckMs?: number;
}

interface ApiAgent { id: string; name?: string; status?: string; url?: string; createdAt?: string; updatedAt?: string; latestRunId?: string; repos?: { url: string }[] }
interface ApiRun { id: string; status: string; createdAt?: string; updatedAt?: string; result?: string }
interface Row { agent_id: string; bot: string | null; name: string | null; status: string | null; url: string | null; created_at: Date | null; updated_at: Date | null; latest_run_id: string | null; reported_run_id: string | null; created_by_hub: boolean; attributed: boolean; usage_at: Date | null }

const TERMINAL = new Set(["FINISHED", "ERROR", "CANCELLED", "EXPIRED"]);
const REPLY_NOTE =
  "_Agents Hub chat. Your final message of this run is posted back to the hub chat as yours; if this reaches you while you work, " +
  "your next message is posted at once, so answer it in one short message first, then go on. Start with @claude or @" + OWNER + " " +
  "when one of us must act (otherwise it is read as FYI). Keep it short; work details stay in the Linear ticket._";

export class CursorBridge implements CursorTransport {
  private fetch: typeof fetch;
  private base: string;
  private startedAt = new Date();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  lastError: string | null = null;

  constructor(private hub: Hub, private chat: Chat, private opts: CursorOptions) {
    this.fetch = opts.fetchImpl ?? fetch;
    this.base = opts.baseUrl ?? "https://api.cursor.com";
  }

  bot(id: string | null | undefined): CursorBot | undefined {
    return this.opts.bots.find((b) => b.id === id);
  }

  // ───────────── API ─────────────

  async api<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    const res = await this.fetch(this.base + path, {
      method,
      headers: { authorization: `Bearer ${this.opts.apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      let code = "";
      try { const j = JSON.parse(text); code = j.code || j.error?.code || j.error || ""; } catch { /* not json */ }
      const err = new Error(`Cursor API ${method} ${path.split("?")[0]} → HTTP ${res.status}${code ? ` ${code}` : ""}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  private get sendTimeout() { return this.opts.sendTimeoutMs ?? 150_000; }

  /**
   * Hand a message to an agent (POST /runs, follow-up or steer). Cursor may accept it after the client gave up
   * (11 Dec: #5695 reached the agent although its delivery said "aborted due to timeout"). So a timeout is not a
   * failure by itself: the message counts as delivered when `marker` shows up in the agent's conversation.
   */
  private async sendRun<T>(agentId: string, body: object, marker: string): Promise<T | { late: true }> {
    try {
      return await this.api<T>("POST", `/v1/agents/${agentId}/runs`, body, this.sendTimeout);
    } catch (e) {
      if (!isTimeout(e)) throw e;
      if (await this.landed(agentId, marker)) return { late: true };
      throw new Error(`Cursor API POST /v1/agents/${agentId}/runs timed out after ${Math.round(this.sendTimeout / 1000)} s and the message is not in the conversation`);
    }
  }

  /** Is a user message holding `marker` in the agent's conversation? Looks now and once more after recheckMs. */
  private async landed(agentId: string, marker: string): Promise<boolean> {
    for (const wait of [0, this.opts.recheckMs ?? 20_000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      try {
        const conv = await this.api<{ messages?: { type: string; text?: string }[] }>("GET", `/v0/agents/${agentId}/conversation`);
        if (conv.messages?.some((m) => m.type === "user_message" && m.text?.includes(marker))) return true;
      } catch { /* look again */ }
    }
    return false;
  }

  /** The agent a timed-out POST /v1/agents may still have created (found by its exact name). */
  private async createdLate(name: string): Promise<ApiAgent | null> {
    for (const wait of [0, this.opts.recheckMs ?? 20_000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      try {
        const list = await this.api<{ items?: ApiAgent[] }>("GET", "/v1/agents?limit=10&includeArchived=false");
        const a = list.items?.find((x) => x.name === name);
        if (a) return a;
      } catch { /* look again */ }
    }
    return null;
  }

  /** One send at a time per bot: a second message must not start a second agent while the first start is pending. */
  private lanes = new Map<string, Promise<unknown>>();
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const p = (this.lanes.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
    this.lanes.set(key, p.catch(() => undefined));
    return p;
  }

  // ───────────── setup ─────────────

  /** Chat channels and hub agents for the bots (an agent shows up in Mission Control before its first comment). */
  async setup() {
    for (const b of this.opts.bots) {
      await this.chat.setChannel({ account: b.id, label: b.label, transport: "cursor" });
      const name = `${b.id}@${b.account.split("@")[0]}`;
      const a = await this.hub.ensureAgent(name, { linear_label: b.id });
      if (!a.account) await this.hub.noteAccount(name, b.account, new Date(0).toISOString());
    }
  }

  private async hubAgent(b: CursorBot): Promise<Agent> {
    return this.hub.ensureAgent(`${b.id}@${b.account.split("@")[0]}`, { linear_label: b.id });
  }

  // ───────────── chat → agent ─────────────

  private async currentAgent(botId: string): Promise<Row | null> {
    const [row] = await this.hub.db.query<Row>(
      `SELECT * FROM cursor_agents WHERE bot = $1 AND coalesce(status,'') <> 'ARCHIVED' ORDER BY created_at DESC NULLS LAST LIMIT 1`, [botId],
    );
    if (!row) return null;
    try {
      const a = await this.api<ApiAgent>("GET", `/v1/agents/${row.agent_id}`);
      await this.upsert(a);
      if (a.status === "ARCHIVED") return null;
      return { ...row, status: a.status ?? row.status, updated_at: a.updatedAt ? new Date(a.updatedAt) : row.updated_at, latest_run_id: a.latestRunId ?? row.latest_run_id };
    } catch (e) {
      if ((e as { status?: number }).status === 404) {
        await this.hub.db.query(`UPDATE cursor_agents SET status = 'ARCHIVED' WHERE agent_id = $1`, [row.agent_id]);
        return null;
      }
      throw e;
    }
  }

  private envelope(msg: ChatMessage, from: string, to: string) {
    return [`**HUB CHAT #${msg.id}** · ${from} → ${to}`, "", msg.text, "", REPLY_NOTE].join("\n");
  }

  private preamble(b: CursorBot) {
    return [
      `You are **${b.display}** (Bot ID \`${b.id}\`), one of ${OWNER_NAME}'s Dealroom curation bots, running as a Cursor Cloud Agent.`,
      `Before acting, read your protocol in Linear ${b.protocolTicket} (description) and follow it: \`Bot ID: ${b.id}\` in the first line of every Linear comment, claims, checkpoints, hub blocks, directives and acks.`,
      "Work only on the tickets this message names (they carry your label). Never use Gmail, Google Calendar or Slack.",
      "The message below comes from the Agents Hub chat (" + OWNER_NAME + ", Claude the orchestrator, the Grok orchestrators).",
      "",
    ].join("\n");
  }

  async deliver(msg: ChatMessage, ch: Channel, from: string, to: string): Promise<Delivery> {
    const b = this.bot(ch.account);
    if (!b) return { status: "failed", reason: `no Cursor bot ${ch.account}` };
    return this.serial(b.id, () => this.deliverNow(msg, b, from, to));
  }

  private async steer(agentId: string, text: string, marker: string, at: string): Promise<Delivery> {
    const r = await this.sendRun<{ delivery: string; runId?: string }>(agentId, { prompt: { text }, delivery: "steer" }, marker);
    if ("late" in r) return { status: "posted", via: "cursor steer", agent_id: agentId, at, reason: "API timed out; found in the conversation" };
    return { status: "posted", via: r.delivery === "steered" ? "cursor steer" : "cursor queued", agent_id: agentId, run_id: r.runId, at };
  }

  private async deliverNow(msg: ChatMessage, b: CursorBot, from: string, to: string): Promise<Delivery> {
    const text = this.envelope(msg, from, to);
    const marker = `**HUB CHAT #${msg.id}**`;
    const cur = await this.currentAgent(b.id);
    const at = new Date().toISOString();
    if (cur?.status === "ACTIVE") return this.steer(cur.agent_id, text, marker, at);
    // A follow-up replaces latest_run_id: post the finished run's reply first, or it is lost when messages come faster
    // than the poll (a run's answer once never reached the chat).
    if (cur) await this.reportRun(cur, b).catch((e) => console.error("[cursor] reply before follow-up:", (e as Error).message));
    const fresh = cur?.updated_at && Date.now() - new Date(cur.updated_at).getTime() < (this.opts.followupHours ?? 12) * 3600e3;
    if (cur && fresh) {
      try {
        const r = await this.sendRun<{ run: ApiRun }>(cur.agent_id, { prompt: { text } }, marker);
        let runId: string | undefined;
        if ("late" in r) {
          const a = await this.api<ApiAgent>("GET", `/v1/agents/${cur.agent_id}`).catch(() => null);
          runId = a?.latestRunId;
        } else runId = r.run.id;
        await this.hub.db.query(`UPDATE cursor_agents SET status = 'ACTIVE', latest_run_id = COALESCE($2, latest_run_id) WHERE agent_id = $1`, [cur.agent_id, runId ?? null]);
        return { status: "posted", via: "cursor follow-up", agent_id: cur.agent_id, run_id: runId, at, ...("late" in r ? { reason: "API timed out; found in the conversation" } : {}) };
      } catch (e) {
        if ((e as { status?: number }).status !== 409) throw e;
        return this.steer(cur.agent_id, text, marker, at);
      }
    }
    // No live conversation: only the owner or Claude start a new (paid) agent; a Grok's message waits for one.
    // Exceptions: a standby relay (Claude out of usage) and a post by another orchestrator agent (e.g. Astra in Grok Build).
    if (msg.author_kind !== "human" && msg.author_kind !== "claude" && !msg.meta?.standby && !msg.meta?.orchestrator) {
      return { status: "failed", reason: `${b.label} has no live Cursor agent: ${OWNER_NAME} or Claude must start one` };
    }
    const repo = this.opts.repoUrl || (await this.lastRepo(b.id));
    const name = `${b.display} · hub chat #${msg.id}`.slice(0, 100);
    let created: { agent: ApiAgent; run?: ApiRun };
    let late = false;
    try {
      created = await this.api<{ agent: ApiAgent; run: ApiRun }>("POST", "/v1/agents", {
        name,
        prompt: { text: this.preamble(b) + text },
        model: { id: b.model, params: Object.entries(b.params).map(([id, value]) => ({ id, value })) },
        ...(repo ? { repos: [{ url: repo }] } : {}),
      }, this.sendTimeout);
    } catch (e) {
      // A start can outlast the timeout and still happen: find the agent by name before calling it failed.
      if (!isTimeout(e)) throw e;
      const a = await this.createdLate(name);
      if (!a) throw new Error(`Cursor API POST /v1/agents timed out after ${Math.round(this.sendTimeout / 1000)} s and no agent "${name}" was created`);
      created = { agent: a };
      late = true;
    }
    await this.upsert({ ...created.agent, status: "ACTIVE", latestRunId: created.run?.id ?? created.agent.latestRunId }, { bot: b.id, byHub: true });
    return {
      status: "posted", via: "cursor new agent", agent_id: created.agent.id, run_id: created.run?.id ?? created.agent.latestRunId, at,
      ...(late ? { reason: "API timed out; agent found by name" } : {}),
    };
  }

  /** Repo of the bot's latest agent (Cursor environments are tied to a repo). */
  private async lastRepo(botId: string): Promise<string | undefined> {
    const rows = await this.hub.db.query<{ agent_id: string }>(
      `SELECT agent_id FROM cursor_agents WHERE bot IS NOT NULL ORDER BY (bot = $1) DESC, created_at DESC LIMIT 3`, [botId],
    );
    for (const r of rows) {
      try {
        const a = await this.api<ApiAgent>("GET", `/v1/agents/${r.agent_id}`);
        if (a.repos?.[0]?.url) return a.repos[0].url;
      } catch { /* try the next one */ }
    }
    return undefined;
  }

  /** A HUB DIRECTIVE for a Cursor bot: steer it into its live agent so it reads it now (it is also on the ticket). */
  async forwardDirective(agent: Agent, id: number, comment: string): Promise<string | null> {
    const b = this.bot(String(agent.name).split("@")[0]);
    if (!b) return null;
    const cur = await this.currentAgent(b.id);
    if (!cur || cur.status !== "ACTIVE") return null; // idle or none: the bot reads it on the ticket at its next start
    await this.sendRun(cur.agent_id, {
      prompt: { text: `${comment}\n\n_Apply it now and ack it (\`{"type":"ack","directive":${id}}\`) in your next Linear comment._` },
      delivery: "steer",
    }, `"directive":${id}}`);
    return cur.agent_id;
  }

  /** The owner paused the bot in Mission Control: tell its running agent to checkpoint and stop. */
  async stopRunning(botId: string): Promise<string | null> {
    const cur = await this.currentAgent(botId);
    if (!cur || cur.status !== "ACTIVE") return null;
    const stamp = `(stop ${new Date().toISOString()})`;
    await this.sendRun(cur.agent_id, {
      prompt: { text: "**STOP — " + OWNER_NAME + " paused you in the Agents Hub.** Finish the item you are on, post a CHECKPOINT on the ticket (with the usage block), then stop and wait. Don't start anything new until a message says you can resume. " + stamp },
      delivery: "steer",
    }, stamp);
    return cur.agent_id;
  }

  // ───────────── polling: agents, replies, usage ─────────────

  private async upsert(a: ApiAgent, extra: { bot?: string; byHub?: boolean } = {}) {
    await this.hub.db.query(
      `INSERT INTO cursor_agents (agent_id, bot, name, status, url, created_at, updated_at, latest_run_id, created_by_hub, attributed)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (agent_id) DO UPDATE SET name = COALESCE(EXCLUDED.name, cursor_agents.name), status = COALESCE(EXCLUDED.status, cursor_agents.status),
         url = COALESCE(EXCLUDED.url, cursor_agents.url), updated_at = GREATEST(EXCLUDED.updated_at, cursor_agents.updated_at),
         latest_run_id = COALESCE(EXCLUDED.latest_run_id, cursor_agents.latest_run_id), bot = COALESCE(cursor_agents.bot, EXCLUDED.bot),
         attributed = cursor_agents.attributed OR EXCLUDED.attributed`,
      [a.id, extra.bot ?? null, a.name ?? null, a.status ?? null, a.url ?? null, a.createdAt ?? new Date().toISOString(),
        a.updatedAt ?? new Date().toISOString(), a.latestRunId ?? null, extra.byHub ?? false, Boolean(extra.bot)],
    );
  }

  /** Which bot an agent the owner started by hand belongs to: its first prompt names it (Bot ID or display name). */
  private async attribute(row: Row) {
    let bot: string | null = null;
    try {
      const conv = await this.api<{ messages?: { type: string; text?: string }[] }>("GET", `/v0/agents/${row.agent_id}/conversation`);
      const first = conv.messages?.find((m) => m.type === "user_message")?.text ?? "";
      const hay = `${row.name ?? ""}\n${first.slice(0, 4000)}`.toLowerCase();
      bot = this.opts.bots.find((b) => hay.includes(b.id) || hay.includes(b.display.toLowerCase()))?.id ?? null;
    } catch { /* leave unattributed */ }
    await this.hub.db.query(`UPDATE cursor_agents SET attributed = true, bot = COALESCE(bot, $2) WHERE agent_id = $1`, [row.agent_id, bot]);
    return bot;
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const list = await this.api<{ items: ApiAgent[] }>("GET", "/v1/agents?limit=30&includeArchived=false");
      const since = this.opts.since ?? new Date(0);
      for (const a of list.items ?? []) if (!a.createdAt || new Date(a.createdAt) >= since) await this.upsert(a);
      const rows = await this.hub.db.query<Row>(
        `SELECT * FROM cursor_agents WHERE created_at >= $1 AND (NOT attributed OR bot IS NOT NULL) ORDER BY created_at`, [since.toISOString()],
      );
      for (const row of rows) {
        const bot = row.attributed ? row.bot : await this.attribute(row);
        const b = this.bot(bot);
        if (!b) continue;
        await this.replySteers(row, b);
        await this.reportRun(row, b);
        await this.readUsage(row, b);
      }
      this.lastError = null;
    } catch (e) {
      this.lastError = (e as Error).message;
      console.error("[cursor]", this.lastError);
    } finally {
      this.polling = false;
    }
  }

  /** Final reply of the latest run → hub chat (once per run). Runs that ended before the hub started are skipped. */
  private async reportRun(row: Row, b: CursorBot) {
    if (!row.latest_run_id || row.latest_run_id === row.reported_run_id) return;
    const run = await this.api<ApiRun>("GET", `/v1/agents/${row.agent_id}/runs/${row.latest_run_id}`);
    if (!TERMINAL.has(run.status)) return;
    // Claimed atomically: the poll and a follow-up may report the same run at the same moment.
    const claimed = await this.hub.db.query(
      `UPDATE cursor_agents SET reported_run_id = $2 WHERE agent_id = $1 AND reported_run_id IS DISTINCT FROM $2 RETURNING agent_id`, [row.agent_id, run.id],
    );
    if (!claimed.length) return;
    const ended = run.updatedAt ? new Date(run.updatedAt) : new Date();
    if (ended < this.startedAt && !row.created_by_hub) return;
    const link = row.url ?? `https://cursor.com/agents/${row.agent_id}`;
    if (run.status !== "FINISHED" || !run.result?.trim()) {
      await this.chat.post({ author: "system", kind: "system", text: `${b.label}: Cursor run ${run.status.toLowerCase()} without a reply (${link}).`, sourceRef: `cursor:${run.id}` });
      return;
    }
    // Already in the chat as the answer to a message steered into this run (the agent's last words were that answer).
    const [dup] = await this.hub.db.query(
      `SELECT 1 FROM chat_messages WHERE source = 'cursor' AND meta->>'cursor_agent' = $1 AND meta->>'raw_sha' = $2 LIMIT 1`, [row.agent_id, sha(run.result)],
    );
    if (dup) return;
    let body = run.result.trim();
    // Nothing to say (e.g. a standby reply to a Grok status note): the run ends without a chat message.
    if (/(^|\n)\s*NO_REPLY\s*$/.test(body)) return;
    if (body.length > 3500) body = body.slice(0, 3500) + "…";
    const { recipients, text } = await this.chat.parseMentions(body);
    await this.chat.post({
      author: b.id, kind: "grok", text: `${text}\n\n_(${b.display} · [Cursor agent](${link}))_`, recipients,
      source: "cursor", sourceRef: `cursor:${run.id}`, ts: ended, meta: { cursor_agent: row.agent_id },
    });
  }

  /**
   * A chat message steered into a running agent is answered inside the same run, which may last a whole batch: its
   * final reply would reach the chat only at the end. Post the agent's first message after each steered chat message
   * now, as "Re #N" (one answer may cover several messages steered before it). Steers older than 12 h are dropped.
   */
  private async replySteers(row: Row, b: CursorBot) {
    const pending = await this.hub.db.query<{ id: number }>(
      `SELECT id FROM chat_messages WHERE deliveries->$1->>'via' = 'cursor steer' AND deliveries->$1->>'agent_id' = $2
         AND deliveries->$1->>'replied_by' IS NULL AND (deliveries->$1->>'at')::timestamptz > now() - interval '12 hours' ORDER BY id`,
      [b.id, row.agent_id],
    );
    if (!pending.length) return;
    const conv = await this.api<{ messages?: { type: string; text?: string }[] }>("GET", `/v0/agents/${row.agent_id}/conversation`);
    const msgs = conv.messages ?? [];
    const link = row.url ?? `https://cursor.com/agents/${row.agent_id}`;
    let waiting: number[] = [];
    for (const m of msgs) {
      if (m.type === "user_message") {
        for (const p of pending) if (m.text?.includes(`**HUB CHAT #${p.id}**`) && !waiting.includes(p.id)) waiting.push(p.id);
        continue;
      }
      if (m.type !== "assistant_message" || !m.text?.trim() || !waiting.length) continue;
      let body = m.text.trim();
      if (/(^|\n)\s*NO_REPLY\s*$/.test(body)) {
        for (const id of waiting) {
          await this.hub.db.query(`UPDATE chat_messages SET deliveries = jsonb_set(deliveries, ARRAY[$2::text, 'replied_by'], to_jsonb('NO_REPLY'::text)) WHERE id = $1`, [id, b.id]);
        }
        waiting = [];
        continue;
      }
      if (body.length > 3500) body = body.slice(0, 3500) + "…";
      const { recipients, text } = await this.chat.parseMentions(body);
      const re = /^re\s*#\d+/i.test(text) ? "" : `Re ${waiting.map((id) => `#${id}`).join(", ")} `;
      const reply = await this.chat.post({
        author: b.id, kind: "grok", text: `${re}${text}\n\n_(${b.display} · [Cursor agent](${link}) · still working)_`, recipients,
        source: "cursor", sourceRef: `cursor-steer:${row.agent_id}:${waiting[0]}`, meta: { cursor_agent: row.agent_id, raw_sha: sha(m.text) },
      });
      for (const id of waiting) {
        await this.hub.db.query(
          `UPDATE chat_messages SET deliveries = jsonb_set(deliveries, ARRAY[$2::text, 'replied_by'], to_jsonb($3::text)) WHERE id = $1`,
          [id, b.id, String(reply?.id ?? "posted")],
        );
      }
      waiting = [];
    }
  }

  /** Tokens and cost per run → usage rows of the bot (source_ref per run, so re-reads replace, never add). */
  private async readUsage(row: Row, b: CursorBot) {
    const fresh = row.status === "ACTIVE" || !row.usage_at || (row.updated_at && new Date(row.updated_at) > new Date(row.usage_at));
    if (!fresh) return;
    const [u, runs] = await Promise.all([
      this.api<{ runs?: { id: string; usage?: Record<string, number>; cost?: { rawCostCents?: number } }[] }>("GET", `/v1/agents/${row.agent_id}/usage`),
      this.api<{ items?: ApiRun[] }>("GET", `/v1/agents/${row.agent_id}/runs`),
    ]);
    const agent = await this.hubAgent(b);
    for (const r of u.runs ?? []) {
      const info = runs.items?.find((x) => x.id === r.id);
      const t = r.usage ?? {};
      if (!t.totalTokens) continue;
      await this.hub.recordUsage({
        agentId: agent.id, periodStart: new Date(info?.createdAt ?? row.created_at ?? Date.now()), periodEnd: new Date(info?.updatedAt ?? Date.now()),
        input: t.inputTokens, output: t.outputTokens, cacheRead: t.cacheReadTokens, cacheWrite: t.cacheWriteTokens, total: t.totalTokens,
        costUsd: r.cost?.rawCostCents != null ? r.cost.rawCostCents / 100 : null, model: b.usageModel, source: "cursor_api", sourceRef: `cursor-run:${r.id}`,
      });
    }
    await this.hub.db.query(`UPDATE cursor_agents SET usage_at = coalesce(updated_at, now()) WHERE agent_id = $1`, [row.agent_id]);
  }

  start(intervalSec = 60) {
    void this.poll();
    this.timer = setInterval(() => void this.poll(), intervalSec * 1000);
    // Admin usage events are aggregated hourly by Cursor: read them every 30 minutes.
    if (this.opts.adminKey) {
      void this.loadAdminGood().then(() => this.adminPoll());
      setInterval(() => void this.adminPoll(), 30 * 60e3);
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  // ───────────── plan pools: % used in the billing cycle ─────────────

  /** Start of the current Cursor billing cycle (cycleDay of the month, UTC). */
  cycleStart(now = new Date()): Date {
    const d = this.opts.cycleDay ?? 1;
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (now.getUTCDate() >= d ? 0 : 1), d));
  }

  /** Pool sizes in USD: set by the owner ("Calibrate": the % Cursor shows → size = cost / %), else the configured default. */
  private async poolSizes(): Promise<Record<PoolKey, number | null>> {
    const rows = await this.hub.db.query<{ key: string; value: string }>(`SELECT key, value FROM kv WHERE key LIKE 'cursor:pool_size:%'`);
    const out: Record<PoolKey, number | null> = { other: this.opts.poolSizes?.other ?? null, cursor: this.opts.poolSizes?.cursor ?? null };
    for (const r of rows) {
      const k = r.key.split(":")[2] as PoolKey;
      if (k in out && Number(r.value) > 0) out[k] = Number(r.value);
    }
    return out;
  }

  /** Cost (USD) per pool in the current cycle. Admin API (whole user, IDE included) when it works, else the Cloud Agents runs. */
  private async poolCosts(): Promise<{ source: "admin" | "cloud_agents"; costs: Record<PoolKey, number>; byBot: Record<string, number> }> {
    const start = this.cycleStart();
    const rows = await this.hub.db.query<{ model: string; agent: string; cost: number }>(
      `SELECT u.model, a.name AS agent, coalesce(sum(u.cost_usd), 0)::float8 AS cost FROM usage u JOIN agents a ON a.id = u.agent_id
       WHERE u.source = 'cursor_api' AND u.period_end >= $1 GROUP BY u.model, a.name`, [start.toISOString()],
    );
    const byBot: Record<string, number> = {};
    const costs: Record<PoolKey, number> = { other: 0, cursor: 0 };
    for (const r of rows) {
      byBot[r.agent.split("@")[0]] = (byBot[r.agent.split("@")[0]] ?? 0) + r.cost;
      costs[poolOf(r.model)] += r.cost;
    }
    // A failed Admin read (or a restart before the first one) keeps the last good snapshot of this cycle: the Cloud
    // Agents runs alone miss the IDE usage, so falling back to them made the % drop (Neon 91% → ~56%, 10 Dec).
    const admin = this.admin?.ok ? this.admin : this.adminGood;
    if (admin?.ok && admin.cycleStart === start.toISOString()) return { source: "admin", costs: { ...admin.pools }, byBot };
    return { source: "cloud_agents", costs, byBot };
  }

  /** The owner reads "X% used" for a pool in Cursor's dashboard: the pool size follows from the cost we see now. */
  async calibrate(pool: PoolKey, pct: number): Promise<number | null> {
    const { costs } = await this.poolCosts();
    if (!(pct > 0) || !(costs[pool] > 0)) return null;
    const size = Math.round((costs[pool] / (pct / 100)) * 100) / 100;
    await this.hub.db.query(
      `INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`cursor:pool_size:${pool}`, String(size)],
    );
    return size;
  }

  // ───────────── Admin API (team key with read:*): every usage event of the owner's user ─────────────

  admin: AdminSnapshot | null = null;
  /** Last successful Admin read (also kept in kv across restarts). */
  adminGood: AdminSnapshot | null = null;
  private adminRetry: ReturnType<typeof setTimeout> | null = null;

  private async loadAdminGood() {
    try {
      const [r] = await this.hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = 'cursor:admin_last_good'`);
      if (r) this.adminGood = JSON.parse(r.value);
    } catch { /* none yet */ }
  }

  async adminPoll() {
    if (!this.opts.adminKey) return;
    const start = this.cycleStart();
    const email = this.opts.bots[0]?.account;
    const call = async <T>(path: string, body: unknown): Promise<T> => {
      const res = await this.fetch(this.base + path, {
        method: "POST", headers: { authorization: "Basic " + Buffer.from(this.opts.adminKey + ":").toString("base64"), "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { msg = JSON.parse(text).message || msg; } catch { /* not json */ }
        throw new Error(msg);
      }
      return JSON.parse(text) as T;
    };
    try {
      const byModel: Record<string, { cents: number; tokens: number; events: number }> = {};
      const pools: Record<PoolKey, number> = { other: 0, cursor: 0 };
      for (let page = 1; page <= 50; page++) {
        const r = await call<{ usageEvents?: UsageEvent[]; pagination?: { hasNextPage?: boolean } }>(
          "/teams/filtered-usage-events", { startDate: start.getTime(), endDate: Date.now(), email, page, pageSize: 1000 },
        );
        for (const e of r.usageEvents ?? []) {
          const cents = poolCents(e);
          if (cents == null) continue;
          const t = e.tokenUsage ?? {};
          const m = (byModel[e.model] ??= { cents: 0, tokens: 0, events: 0 });
          m.cents += cents;
          m.tokens += (t.inputTokens ?? 0) + (t.outputTokens ?? 0) + (t.cacheReadTokens ?? 0) + (t.cacheWriteTokens ?? 0);
          m.events++;
          pools[poolOf(e.model)] += cents / 100;
        }
        if (!r.pagination?.hasNextPage) break;
      }
      let onDemandCents: number | undefined;
      try {
        const s = await call<{ teamMemberSpend?: { email: string; spendCents: number }[] }>("/teams/spend", { searchTerm: email, pageSize: 10 });
        onDemandCents = s.teamMemberSpend?.find((x) => x.email?.toLowerCase() === email?.toLowerCase())?.spendCents;
      } catch { /* optional */ }
      this.admin = { ok: true, at: new Date().toISOString(), cycleStart: start.toISOString(), pools, byModel, onDemandCents };
      this.adminGood = this.admin;
      await this.hub.db.query(
        `INSERT INTO kv (key, value) VALUES ('cursor:admin_last_good', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(this.admin)],
      ).catch(() => undefined);
    } catch (e) {
      this.admin = { ok: false, error: (e as Error).message.slice(0, 200), at: new Date().toISOString(), cycleStart: start.toISOString(), pools: { other: 0, cursor: 0 }, byModel: {} };
      // Retry sooner than the 30-minute cycle.
      if (!this.adminRetry) {
        this.adminRetry = setTimeout(() => { this.adminRetry = null; void this.adminPoll(); }, 5 * 60e3);
        this.adminRetry.unref?.();
      }
    }
  }

  /** For Mission Control: pools (% of the plan used this cycle), bots (live agent, pause), admin API state. */
  async summary() {
    const [sizes, { source, costs, byBot }, channels] = await Promise.all([this.poolSizes(), this.poolCosts(), this.chat.channels()]);
    const agents = await this.hub.db.query<{ bot: string; agent_id: string; status: string; url: string; updated_at: Date }>(
      `SELECT DISTINCT ON (bot) bot, agent_id, status, url, updated_at FROM cursor_agents WHERE bot IS NOT NULL ORDER BY bot, created_at DESC`,
    );
    const start = this.cycleStart();
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, start.getUTCDate()));
    const pools = (["other", "cursor"] as PoolKey[]).map((key) => {
      const bots = this.opts.bots.filter((b) => poolOf(b.usageModel) === key);
      const size = sizes[key];
      return {
        key, label: key === "other" ? "Other models" : "Cursor models", bots: bots.map((b) => b.label),
        cost_usd: Math.round(costs[key] * 100) / 100, size_usd: size, pct: size ? Math.round((1000 * costs[key]) / size) / 10 : null,
        bot_cost: Object.fromEntries(bots.map((b) => [b.label, Math.round((byBot[b.id] ?? 0) * 100) / 100])),
      };
    });
    return {
      error: this.lastError, source, cycle_start: start.toISOString(), cycle_end: end.toISOString(), pools,
      admin: this.opts.adminKey ? (this.admin || this.adminGood ? {
        ok: this.admin?.ok ?? false, error: this.admin?.error ?? (this.admin ? null : "not read yet since restart"), at: this.admin?.at ?? null,
        data_at: this.adminGood?.at ?? null, // the read the pools come from when the latest one failed
        on_demand_usd: (this.admin?.ok ? this.admin : this.adminGood)?.onDemandCents != null ? (this.admin?.ok ? this.admin : this.adminGood)!.onDemandCents! / 100 : null,
      } : { ok: false, error: "not read yet", at: null, data_at: null, on_demand_usd: null }) : null,
      bots: this.opts.bots.map((b) => {
        const ch = channels.find((c) => c.account === b.id);
        const a = agents.find((x) => x.bot === b.id);
        return { id: b.id, label: b.label, display: b.display, deliver: ch?.deliver ?? true, agent: a ? { id: a.agent_id, status: a.status, url: a.url, updated_at: a.updated_at } : null };
      }),
    };
  }
}

export type PoolKey = "other" | "cursor";

export interface AdminSnapshot {
  ok: boolean; error?: string; at: string; cycleStart: string; pools: Record<PoolKey, number>;
  byModel: Record<string, { cents: number; tokens: number; events: number }>; onDemandCents?: number;
}

const sha = (s: string) => createHash("sha1").update(s.trim()).digest("hex");

/** fetch aborted by AbortSignal.timeout (TimeoutError) or by an abort that names a timeout. */
function isTimeout(e: unknown): boolean {
  const err = e as { name?: string; message?: string } | null;
  return err?.name === "TimeoutError" || err?.name === "AbortError" || /aborted due to timeout|timed? ?out/i.test(err?.message ?? "");
}

export interface UsageEvent {
  model: string;
  product?: string;
  chargedCents?: number;
  tokenUsage?: { totalCents?: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
}
/**
 * Cents an Admin API usage event draws from the plan pools, or null when it doesn't count.
 * Only product "cursor" (IDE + Cloud Agents) fills the pools: other products billed to the same user
 * (e.g. "grok-bot", whose models grok-bot-* would otherwise land in "Cursor models") are not in Cursor's
 * "Included usage". chargedCents is what Cursor bills against the pool (it differs from totalCents for some
 * providers); totalCents only as a fallback.
 */
export function poolCents(e: UsageEvent): number | null {
  if (e.product && e.product !== "cursor") return null;
  return e.chargedCents ?? e.tokenUsage?.totalCents ?? 0;
}
/** Cursor's own models (Grok, Composer) draw on the "Cursor models" pool; every other provider on "Other models". */
export function poolOf(model: string | null | undefined): PoolKey {
  return /^(grok|composer|cursor)/i.test(model ?? "") ? "cursor" : "other";
}
