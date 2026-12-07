import type { Hub } from "../core/hub.js";
import type { LinearIssue } from "./client.js";
import { LinearClient } from "./client.js";
import { BOT_LABEL_RE, findBotId, isHubDirective, parseComment, type HubAction } from "./parse.js";
import { fileDecision, closeDecision } from "../core/decisions.js";

const TERMINAL = new Set(["completed", "canceled"]);
/** Comments older than this are history: they update the hub's state but never trigger posts to Linear. */
export const LIVE_WINDOW_MS = 30 * 60e3;

/**
 * Bots that work through Linear are identified by Bot ID + account: two Grok accounts can run different bots with
 * the same Bot ID (e.g. grok-davide-founders on davide.corbo and on davide-2). The account is the Linear user that
 * posts the comment. Claude agents keep their hub name (they post through the owner's own Linear user).
 */
export function qualifiedName(botId: string, authorEmail: string | null | undefined): string {
  const id = botId.toLowerCase();
  if (!authorEmail || id.startsWith("claude-") || id.includes("@")) return id;
  return `${id}@${authorEmail.split("@")[0].toLowerCase()}`;
}

/** Apply one Linear issue snapshot (ticket row + new comments) to the hub. Idempotent per comment id. */
export async function ingestIssue(hub: Hub, issue: LinearIssue) {
  await hub.upsertTicket({
    identifier: issue.identifier, linear_id: issue.linear_id, title: issue.title, team: issue.team ?? undefined,
    status: issue.status ?? undefined, assignee: issue.assignee, assignee_email: issue.assignee_email, labels: issue.labels, parent: issue.parent,
    url: issue.url, description: issue.description ?? undefined, updated_at: issue.updated_at,
  });

  // A single exclusive bot label (grok-*, claude-*, cursor-*, gemini-*, gpt-*) identifies the bot when a comment does not name itself.
  const botLabels = issue.labels.filter((l) => BOT_LABEL_RE.test(l));
  const fallbackAgent = botLabels.length === 1 ? botLabels[0].toLowerCase() : null;

  let applied = 0;
  const errors: string[] = [];
  // Comments the hub posted itself (directives, chat mirrors) are never parsed as bot actions.
  const ownIds = new Set((await hub.db.query<{ comment_id: string }>(
    `SELECT comment_id FROM own_comments WHERE comment_id = ANY($1)`, [issue.comments.map((c) => c.id)])).map((r) => r.comment_id));
  for (const c of [...issue.comments].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    if (ownIds.has(c.id)) continue;
    const parsed = parseComment(c.body, { ticket: issue.identifier, fallbackAgent });
    errors.push(...parsed.errors.map((e) => `${issue.identifier} comment ${c.id}: ${e}`));
    const actions = parsed.actions.map((a) => ({ ...a, agent: qualifiedName(a.agent, c.author_email) }) as HubAction);
    // Any comment that names a bot (even a free-form report) tells us which account that bot posts from.
    if (c.author_email && !isHubDirective(c.body)) {
      const mentioned = findBotId(c.body);
      const named = new Set([mentioned ? qualifiedName(mentioned, c.author_email) : null, ...actions.map((a) => a.agent)].filter(Boolean) as string[]);
      for (const name of named) await hub.noteAccount(name, c.author_email, c.created_at, c.author);
    }
    // An edited comment (Grok fixes its usage numbers) is applied again for usage blocks, which are upserts.
    const edited = c.updated_at && Date.parse(c.updated_at) - Date.parse(c.created_at) > 2000 ? c.updated_at : null;
    for (const [i, action] of actions.entries()) {
      const ref = edited && (action.type === "usage" || action.type === "account_usage") ? `${c.id}@${edited}#${i}` : `${c.id}#${i}`;
      if (await applyAction(hub, issue.identifier, action, ref, c.created_at, c.author, c.author_email)) applied++;
    }
  }
  // Comments on a chat channel ticket are also chat messages (no-op for other tickets).
  if (hub.chatIngest) {
    for (const c of [...issue.comments].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
      await hub.chatIngest(issue.identifier, c);
    }
  }
  for (const e of errors) {
    await hub.addEvent({ agentId: null, ticket: issue.identifier, type: "alert", body: e, source: "linear", sourceRef: `err:${e.slice(0, 200)}` });
  }
  // After the comments: a replayed CLAIM must not re-open a lease on a closed ticket.
  if (issue.status_type && TERMINAL.has(issue.status_type)) await hub.releaseTicketClaims(issue.identifier);
  return { applied, errors: errors.length };
}

async function applyAction(hub: Hub, ticket: string, a: HubAction, ref: string, ts: string, author: string | null, authorEmail?: string | null): Promise<boolean> {
  // Dedupe: every action leaves an event keyed by comment id + index; skip if already seen.
  const seen = await hub.db.query(`SELECT 1 FROM events WHERE source = 'linear' AND source_ref = $1 LIMIT 1`, [ref]);
  if (seen.length) return false;
  const agent = await hub.ensureAgent(a.agent, { owner: author ?? undefined, linear_label: a.agent.split("@")[0] });
  const when = new Date(ts);
  switch (a.type) {
    case "claim": {
      const r = await hub.claim(agent, a.entities, { ticket, ttlMinutes: a.ttl_minutes, note: a.note, source: "linear", sourceRef: ref, at: when });
      if (Date.now() - when.getTime() < LIVE_WINDOW_MS) await hub.deliverHeldDirectives(agent, ticket);
      // Linear-only bots cannot read the hub: answer conflicts on their ticket so their routine wakes up and skips them.
      // Only for live claims: replaying history (first sync, resync) must never post to Linear.
      if (r.conflicts.length && Date.now() - when.getTime() < LIVE_WINDOW_MS) {
        await hub.issueDirective({
          from: null, toAgentId: agent.id, ticket, kind: "instruction",
          text: "Skip these entities, another agent already holds them:\n" +
            r.conflicts.map((c) => `- ${c.entity_key}: held by ${c.held_by}${c.ticket ? ` on ${c.ticket}` : ""} until ${new Date(c.expires_at).toISOString().slice(0, 16)}Z`).join("\n"),
        });
      }
      break;
    }
    case "release": {
      const released = await hub.release(agent, a.entities, { ticket, source: "linear" });
      await hub.addEvent({ agentId: agent.id, ticket, type: "note", body: `release via Linear (${released.length})`, source: "linear", sourceRef: ref, ts: when });
      break;
    }
    case "checkpoint": case "done": case "blocked": case "note":
      await hub.addEvent({
        agentId: agent.id, ticket, type: a.type, body: a.body, entityKeys: a.entities, source: "linear", sourceRef: ref, ts: when,
        data: a.items_done != null ? { items_done: a.items_done } : undefined,
      });
      if (a.type === "done" && a.entities?.length) await hub.release(agent, a.entities, { ticket, source: "linear" });
      if (a.type === "checkpoint") {
        await hub.heartbeat(agent);
        // The bot is running now: hand it any directive held while it was idle (this wakes nothing).
        if (Date.now() - when.getTime() < LIVE_WINDOW_MS) await hub.deliverHeldDirectives(agent, ticket);
      }
      break;
    case "usage": {
      const hasTokens = [a.input_tokens, a.output_tokens, a.cache_read_tokens, a.cache_write_tokens, a.total_tokens].some((v) => v != null);
      const t = {
        input: a.input_tokens, output: a.output_tokens, cacheRead: a.cache_read_tokens, cacheWrite: a.cache_write_tokens,
        total: a.total_tokens, costUsd: a.cost_usd, model: a.model,
      };
      if (a.mode === "period" && a.period_start && a.period_end) {
        await hub.recordUsage({ agentId: agent.id, periodStart: new Date(a.period_start), periodEnd: new Date(a.period_end), ...t, itemsDone: a.items_done, ticket, source: "self_report", sourceRef: ref });
      } else {
        // Daily totals are per bot and day, not per ticket: the account orchestrator may post them on any ticket.
        // Tokens and items are kept apart so a bot's items report and its orchestrator's token report don't overwrite each other.
        if (hasTokens) await hub.recordDailyTotals(agent.id, { ...t, day: a.day });
        if (a.items_done != null) await hub.recordDailyItems(agent.id, a.items_done, a.day);
        if (a.share_pct != null && a.period === "week") await hub.recordWeekShare(agent.id, a.share_pct, a.period_start);
        else if (a.share_pct != null) await hub.recordDailyShare(agent.id, a.share_pct, a.day);
      }
      const parts = [
        hasTokens ? `${a.total_tokens ?? (a.input_tokens ?? 0) + (a.output_tokens ?? 0)} tokens` : null,
        a.share_pct != null ? `${a.share_pct}% of weekly quota${a.period === "week" ? " this week" : a.day ? ` on ${a.day}` : ""}` : null,
        a.items_done != null ? `${a.items_done} items` : null,
      ];
      await hub.addEvent({ agentId: agent.id, ticket, type: "usage", body: `usage report: ${parts.filter(Boolean).join(", ")}`, source: "linear", sourceRef: ref, ts: when });
      break;
    }
    case "account_usage": {
      if (!authorEmail) break; // the account is the Linear user that posted the report
      await hub.recordAccountUsage({ account: authorEmail, reportedAt: a.as_of ? new Date(a.as_of) : when, weeklyUsedPct: a.weekly_used_pct,
        resetsAt: a.resets_at, onDemandUsd: a.on_demand_usd, note: a.note, sourceRef: ref.replace(/@[^#]*#/, "#"),
        periodStart: a.period_start, onDemandResetsAt: a.on_demand_resets_at, ticket, commentId: ref.split(/[@#]/)[0] });
      const bits = [a.weekly_used_pct != null ? `weekly quota ${a.weekly_used_pct}% used` : null, a.resets_at ? `resets ${a.resets_at}` : null,
        a.on_demand_usd != null ? `on-demand $${a.on_demand_usd}` : null];
      await hub.addEvent({ agentId: agent.id, ticket, type: "usage", body: `account ${authorEmail.split("@")[0]}: ${bits.filter(Boolean).join(", ")}`, source: "linear", sourceRef: ref, ts: when });
      break;
    }
    case "ack":
      if (!(await hub.ackDirective(agent, a.directive, a.note, { source: "linear", sourceRef: ref }))) {
        await hub.addEvent({
          agentId: agent.id, ticket, type: "alert", source: "linear", sourceRef: ref, ts: when,
          body: `ack for directive #${a.directive} ignored: it is not open for ${agent.name} (other bot/account, or already closed)`,
        });
      }
      break;
    case "decision": {
      const r = await fileDecision(hub, { askedBy: agent.name, account: authorEmail ?? null, ticket: a.ticket ?? ticket, title: a.title, context: a.context,
        options: a.options as any, recommended: a.recommended, links: a.links, category: a.category, priority: a.priority,
        dedupeKey: a.dedupe_key ? `${agent.name}:${a.dedupe_key}` : null, sourceRef: ref });
      await hub.addEvent({ agentId: agent.id, ticket, type: "note", body: `${r.created ? "asked" : "updated"} decision D-${r.decision.id}: ${a.title}`, source: "linear", sourceRef: ref, ts: when });
      break;
    }
    case "decision_done": {
      const d = await closeDecision(hub, a.id, a.note);
      await hub.addEvent({ agentId: agent.id, ticket, type: d ? "note" : "alert", source: "linear", sourceRef: ref, ts: when,
        body: d ? `closed decision D-${a.id}${a.note ? `: ${a.note}` : ""}` : `decision_done for D-${a.id} ignored: not open or decided` });
      break;
    }
    case "remember":
      await hub.remember(agent, a.scope ?? ticket, a.key, a.value, (a.kind as any) ?? "note");
      await hub.addEvent({ agentId: agent.id, ticket, type: "note", body: `remembered ${a.key}`, source: "linear", sourceRef: ref, ts: when });
      break;
  }
  return true;
}

/**
 * Reads Linear into the hub. With webhooks configured (src/linear/webhook.ts) it is the fallback: while deliveries
 * keep arriving, the full poll only runs every `webhookFallbackSec` as a safety net and the chat fast lane pauses;
 * after `webhookStaleSec` without a delivery (tunnel down, webhook disabled by Linear) normal polling resumes.
 */
export class LinearPoller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  lastRun: { at: Date; issues: number; applied: number; error?: string } | null = null;
  /** Last valid webhook delivery (any event). */
  lastWebhookAt: Date | null = null;
  /** Last webhook-triggered ingest. */
  lastWebhookRun: { at: Date; issues: number; applied: number; error?: string } | null = null;
  /** Full poll interval while webhooks are healthy (seconds). */
  webhookFallbackSec = 900;
  /** Webhooks count as healthy for this long after the last delivery (seconds; 0 = webhooks off). */
  webhookStaleSec = 0;
  private lastFullAt = 0;
  /** One ingest at a time: a poll and a webhook must not apply the same comment concurrently. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private hub: Hub, private client: LinearClient, private teamKeys: string[], private intervalSec: number, private backfillHours = 24,
    private now: () => number = Date.now) {}

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** True while webhook deliveries are recent enough to rely on. */
  webhookHealthy(): boolean {
    return this.webhookStaleSec > 0 && this.lastWebhookAt != null && this.now() - this.lastWebhookAt.getTime() < this.webhookStaleSec * 1000;
  }

  noteWebhook(at = new Date(this.now())) {
    this.lastWebhookAt = at;
  }

  /** "webhook" while deliveries arrive, "polling" otherwise (also when webhooks are configured but quiet). */
  mode(): "webhook" | "polling" {
    return this.webhookHealthy() ? "webhook" : "polling";
  }

  /** Webhook path: re-read these issues (Linear ids or identifiers) and ingest them. Issues outside the synced teams are skipped. */
  ingestIssues(ids: string[], since: Date) {
    return this.exclusive(async () => {
      const at = new Date(this.now());
      let issues = 0, applied = 0;
      try {
        for (const issue of await this.client.issuesWithComments(ids, since)) {
          if (issue.team && this.teamKeys.length && !this.teamKeys.includes(issue.team)) continue;
          issues++;
          applied += (await ingestIssue(this.hub, issue)).applied;
        }
        this.lastWebhookRun = { at, issues, applied };
      } catch (e) {
        this.lastWebhookRun = { at, issues, applied, error: (e as Error).message };
        throw e;
      }
      return { issues, applied };
    });
  }

  start() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalSec * 1000);
    if (this.chatPollSec > 0) this.chatTimer = setInterval(() => void this.tickChannels(), this.chatPollSec * 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.chatTimer) clearInterval(this.chatTimer);
  }

  private chatTimer: NodeJS.Timeout | null = null;
  private chatRunning = false;
  /** Seconds between fast reads of the chat channel tickets (0 = off). */
  chatPollSec = 15;

  /**
   * Fast lane for the chat: only the channel tickets, every few seconds, so Grok replies show up quickly.
   * The full poll still runs every LINEAR_POLL_SECONDS for everything else. Paused while webhooks are healthy.
   */
  async tickChannels() {
    if (this.chatRunning || this.webhookHealthy()) return;
    this.chatRunning = true;
    const startedAt = new Date(this.now());
    try {
      await this.exclusive(async () => {
        const rows = await this.hub.db.query<{ ticket: string }>(`SELECT ticket FROM chat_channels WHERE ticket IS NOT NULL`);
        if (!rows.length) return;
        const [cur] = await this.hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = 'linear:chat_cursor'`);
        const since = cur ? new Date(new Date(cur.value).getTime() - 30e3) : new Date(startedAt.getTime() - 3600e3);
        for (const issue of await this.client.issuesWithComments(rows.map((r) => r.ticket), since)) await ingestIssue(this.hub, issue);
        await this.hub.db.query(
          `INSERT INTO kv (key, value) VALUES ('linear:chat_cursor', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [startedAt.toISOString()],
        );
      });
    } catch (e) {
      console.error("[linear] channel poll failed:", (e as Error).message);
    } finally {
      this.chatRunning = false;
    }
  }

  private labelsAt = 0;

  /** Bot display names come from the Linear label descriptions ("Founders Bot 1 (owner: …)"); refreshed hourly. */
  private async refreshLabels() {
    if (Date.now() - this.labelsAt < 3600e3) return;
    this.labelsAt = Date.now();
    try {
      const labels = await this.client.botLabels();
      const map = Object.fromEntries(labels.filter((l) => l.description).map((l) => [l.name.toLowerCase(), l.description!]));
      await this.hub.db.query(
        `INSERT INTO kv (key, value) VALUES ('linear:bot_labels', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(map)],
      );
    } catch (e) {
      console.error("[linear] label refresh failed:", (e as Error).message);
    }
  }

  /** Full poll. Timer ticks are skipped while webhooks are healthy and the last full poll is recent; `force` (Sync now) always runs. */
  async tick(force = false) {
    if (this.running) return;
    if (!force && this.webhookHealthy() && this.now() - this.lastFullAt < this.webhookFallbackSec * 1000) return;
    this.running = true;
    const startedAt = new Date(this.now());
    this.lastFullAt = startedAt.getTime();
    await this.refreshLabels();
    try {
      await this.exclusive(async () => {
        const [row] = await this.hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = 'linear:cursor'`);
        // First run looks back LINEAR_BACKFILL_HOURS (default 24h); afterwards overlap by 2 minutes to tolerate clock skew (ingest is idempotent).
        const since = row ? new Date(new Date(row.value).getTime() - 120e3) : new Date(startedAt.getTime() - this.backfillHours * 3600e3);
        let issues = 0, applied = 0;
        for await (const issue of this.client.updatedIssues(this.teamKeys, since)) {
          issues++;
          applied += (await ingestIssue(this.hub, issue)).applied;
        }
        await this.hub.db.query(
          `INSERT INTO kv (key, value) VALUES ('linear:cursor', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [startedAt.toISOString()],
        );
        this.lastRun = { at: startedAt, issues, applied };
      });
    } catch (err) {
      this.lastRun = { at: startedAt, issues: 0, applied: 0, error: (err as Error).message };
      console.error("[linear] poll failed:", (err as Error).message);
    } finally {
      this.running = false;
    }
  }
}
