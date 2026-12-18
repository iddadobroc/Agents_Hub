import type { Db } from "../db/client.js";
import { config } from "../config.js";
import { guessKind, json, newAgentToken, normEntityKeys, sha256, startOfUtcDay } from "./util.js";
import { OWNER_NAME } from "./owner.js";

export type AgentKind = "claude" | "grok" | "cursor" | "gemini" | "gpt" | "other";
/** Bots that work through Linear comments (no hub token): Grok, and Cursor bots (cursor-*, gemini-*, gpt-*). */
export const LINEAR_BOT_KINDS = new Set(["grok", "cursor", "gemini", "gpt"]);
export type AgentStatus = "active" | "paused" | "throttled";

export interface Agent {
  id: number;
  name: string;
  kind: AgentKind;
  owner: string | null;
  role: "worker" | "orchestrator";
  linear_label: string | null;
  external_ids: string[];
  daily_token_budget: number;
  status: AgentStatus;
  notes: string | null;
  created_at: Date;
  last_seen_at: Date | null;
  has_token: boolean;
  account: string | null;
  accounts_seen: Record<string, string>;
}

export const EVENT_TYPES = [
  "claim", "release", "checkpoint", "done", "blocked", "note",
  "directive", "correction", "usage", "alert", "conflict", "ack",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const MEMORY_KINDS = ["warning", "decision", "need", "finding", "note"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** Soft alert threshold as a share of the daily budget. */
export const SOFT_BUDGET_SHARE = 0.8;
/** An agent holding claims with no activity for this long is reported as stalled. */
export const STALL_HOURS = 3;

export interface ClaimResult {
  granted: { entity_key: string; expires_at: Date; renewed: boolean }[];
  conflicts: { entity_key: string; held_by: string; ticket: string | null; expires_at: Date }[];
}

/** Optional outbound channel (Linear) used to wake agents that only listen to Linear comments. */
export interface Notifier {
  /** `parentId`: reply in that comment's thread. */
  postComment(ticket: string, body: string, parentId?: string): Promise<string | null>;
}

/** A bot that is a Linear app user (e.g. a shared team agent): it signs its comments and wakes on a mention or a reply in its thread. */
export interface LinearApp { id: string; email: string; mention: string; ticket: string }

const AGENT_COLS = `id, name, kind, owner, role, linear_label, external_ids, daily_token_budget::float8 AS daily_token_budget,
  status, notes, created_at, last_seen_at, (token_hash IS NOT NULL) AS has_token, account, accounts_seen`;

export class Hub {
  /** Lower-cased Linear emails of the hub owner's accounts (one per Grok account). Empty = everything is "mine". */
  myAccounts: string[];
  /** Set by the chat module: receives every Linear comment so channel-ticket comments become chat messages. */
  chatIngest: ((ticket: string, c: { id: string; body: string; created_at: string; author_email: string | null }) => Promise<unknown>) | null = null;
  /** Cursor bots: a directive is also steered into the bot's running Cursor agent (src/cursor/bridge.ts). */
  directiveForward: ((to: Agent, id: number, comment: string) => Promise<string | null>) | null = null;

  /** Linear app agents (LINEAR_BOTS with `email` and `mention`), by hub agent name. */
  linearApps: LinearApp[] = [];

  constructor(public db: Db, public notifier: Notifier | null = null, opts: { myAccounts?: string[] } = {}) {
    this.myAccounts = (opts.myAccounts ?? []).map((s) => s.toLowerCase());
  }

  private get scopeAll() {
    return this.myAccounts.length === 0;
  }

  /** SQL condition: the ticket alias is assigned to one of my accounts. Pushes the param. */
  private myTicketCond(params: unknown[], alias = "t"): string {
    params.push(json(this.myAccounts));
    return `${alias}.assignee_email IN (SELECT jsonb_array_elements_text($${params.length}::jsonb))`;
  }

  /** SQL condition: the agent alias is mine (runs on one of my accounts, or a local Claude agent). */
  private myAgentCond(params: unknown[], alias = "a"): string {
    params.push(json(this.myAccounts));
    return `(${alias}.account IN (SELECT jsonb_array_elements_text($${params.length}::jsonb)) OR (${alias}.account IS NULL AND ${alias}.kind = 'claude'))`;
  }

  /**
   * Record which account a bot posted from (the Linear user behind the Grok account's connector).
   * The latest comment wins; every account seen is kept with its last timestamp.
   */
  async noteAccount(agentName: string, email: string, ts: string, displayName?: string | null) {
    const agent = await this.ensureAgent(agentName, { owner: displayName ?? undefined, linear_label: agentName.split("@")[0] });
    const e = email.toLowerCase();
    await this.db.query(
      `UPDATE agents SET
         accounts_seen = accounts_seen || jsonb_build_object($2::text, GREATEST(COALESCE((accounts_seen->>$2::text)::timestamptz, $3::timestamptz), $3::timestamptz)),
         account = CASE WHEN account_seen_at IS NULL OR $3::timestamptz >= account_seen_at THEN $2::text ELSE account END,
         owner = CASE WHEN account_seen_at IS NULL OR $3::timestamptz >= account_seen_at THEN COALESCE($4::text, owner) ELSE owner END,
         account_seen_at = GREATEST(COALESCE(account_seen_at, $3::timestamptz), $3::timestamptz)
       WHERE id = $1`,
      [agent.id, e, new Date(ts).toISOString(), displayName ?? null],
    );
  }

  // ───────────────────────── agents ─────────────────────────

  async createAgent(input: {
    name: string; kind?: AgentKind; owner?: string; role?: "worker" | "orchestrator";
    linear_label?: string; daily_token_budget?: number; notes?: string; withToken?: boolean;
  }): Promise<{ agent: Agent; token: string | null }> {
    const token = input.withToken === false ? null : newAgentToken();
    const rows = await this.db.query<Agent>(
      `INSERT INTO agents (name, kind, owner, role, linear_label, daily_token_budget, notes, token_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (name) DO UPDATE SET
         kind = EXCLUDED.kind, owner = COALESCE(EXCLUDED.owner, agents.owner), role = EXCLUDED.role,
         linear_label = COALESCE(EXCLUDED.linear_label, agents.linear_label),
         daily_token_budget = EXCLUDED.daily_token_budget, notes = COALESCE(EXCLUDED.notes, agents.notes),
         token_hash = COALESCE(EXCLUDED.token_hash, agents.token_hash)
       RETURNING ${AGENT_COLS}`,
      [
        input.name.trim(), input.kind ?? guessKind(input.name), input.owner ?? null, input.role ?? "worker",
        input.linear_label ?? null, input.daily_token_budget ?? config.defaultDailyBudget, input.notes ?? null,
        token ? sha256(token) : null,
      ],
    );
    return { agent: rows[0], token };
  }

  /** Issue a fresh MCP token for an existing agent (the old one stops working). */
  async rotateToken(agentId: number): Promise<string> {
    const token = newAgentToken();
    await this.db.query(`UPDATE agents SET token_hash = $2 WHERE id = $1`, [agentId, sha256(token)]);
    return token;
  }

  async agentByToken(token: string): Promise<Agent | null> {
    const rows = await this.db.query<Agent>(
      `UPDATE agents SET last_seen_at = now() WHERE token_hash = $1 RETURNING ${AGENT_COLS}`,
      [sha256(token)],
    );
    return rows[0] ?? null;
  }

  async agentByName(name: string): Promise<Agent | null> {
    const rows = await this.db.query<Agent>(`SELECT ${AGENT_COLS} FROM agents WHERE lower(name) = lower($1)`, [name.trim()]);
    return rows[0] ?? null;
  }

  async agentById(id: number): Promise<Agent | null> {
    const rows = await this.db.query<Agent>(`SELECT ${AGENT_COLS} FROM agents WHERE id = $1`, [id]);
    return rows[0] ?? null;
  }

  /** Used by the Linear sync: bots seen on Linear are registered automatically (no MCP token). */
  async ensureAgent(name: string, extra: { owner?: string; linear_label?: string } = {}): Promise<Agent> {
    const existing = await this.agentByName(name);
    if (existing) {
      await this.db.query(`UPDATE agents SET last_seen_at = now() WHERE id = $1`, [existing.id]);
      return existing;
    }
    const { agent } = await this.createAgent({ name, owner: extra.owner, linear_label: extra.linear_label ?? name, withToken: false });
    return agent;
  }

  async agentByExternalId(externalId: string): Promise<Agent | null> {
    const rows = await this.db.query<Agent>(
      `SELECT ${AGENT_COLS} FROM agents WHERE external_ids @> $1::jsonb`, [json([externalId])],
    );
    return rows[0] ?? null;
  }

  async linkExternalId(agentId: number, externalId: string): Promise<void> {
    await this.db.query(
      `UPDATE agents SET external_ids = (
         SELECT jsonb_agg(DISTINCT x) FROM jsonb_array_elements(external_ids || $2::jsonb) x)
       WHERE id = $1`,
      [agentId, json([externalId])],
    );
    // Re-attribute usage rows that arrived before the mapping existed.
    await this.db.query(`UPDATE usage SET agent_id = $1 WHERE agent_id IS NULL AND external_actor = $2`, [agentId, externalId]);
  }

  /**
   * Agents created by mistake from a file name in a comment ("grok-protocol.md" → "grok-protocol"): removed when they
   * never did anything (no events, usage, claims or directives).
   */
  async pruneNonBots(isNotBot: (label: string) => boolean): Promise<string[]> {
    const removed: string[] = [];
    for (const a of await this.listAgents()) {
      if (a.has_token || !isNotBot(String(a.name).split("@")[0])) continue;
      const [used] = await this.db.query<{ n: number }>(
        `SELECT ((SELECT count(*) FROM events WHERE agent_id = $1) + (SELECT count(*) FROM usage WHERE agent_id = $1)
           + (SELECT count(*) FROM claims WHERE agent_id = $1) + (SELECT count(*) FROM directives WHERE to_agent_id = $1 OR from_agent_id = $1))::int AS n`, [a.id],
      );
      if (used.n > 0) continue;
      try { await this.db.query(`DELETE FROM agents WHERE id = $1`, [a.id]); removed.push(a.name); } catch { /* referenced elsewhere: keep */ }
    }
    return removed;
  }

  async listAgents(): Promise<Agent[]> {
    return this.db.query<Agent>(`SELECT ${AGENT_COLS} FROM agents ORDER BY role DESC, kind, name`);
  }

  async updateAgent(id: number, patch: Partial<Pick<Agent, "status" | "daily_token_budget" | "notes" | "owner" | "linear_label">>) {
    const fields = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!fields.length) return this.agentById(id);
    const sets = fields.map(([k], i) => `${k} = $${i + 2}`).join(", ");
    const rows = await this.db.query<Agent>(
      `UPDATE agents SET ${sets} WHERE id = $1 RETURNING ${AGENT_COLS}`, [id, ...fields.map(([, v]) => v)],
    );
    return rows[0] ?? null;
  }

  // ───────────────────────── events (feed) ─────────────────────────

  async addEvent(e: {
    agentId: number | null; ticket?: string | null; type: EventType; body?: string;
    entityKeys?: string[]; data?: unknown; source?: string; sourceRef?: string | null; ts?: Date;
  }): Promise<{ id: number; duplicate: boolean }> {
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO events (agent_id, ticket, type, body, entity_keys, data, source, source_ref, ts)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,COALESCE($9::timestamptz, now()))
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        e.agentId, e.ticket?.toUpperCase() ?? null, e.type, e.body ?? "", json(normEntityKeys(e.entityKeys)),
        e.data === undefined ? null : json(e.data), e.source ?? "mcp", e.sourceRef ?? null, e.ts?.toISOString() ?? null,
      ],
    );
    return rows[0] ? { id: Number(rows[0].id), duplicate: false } : { id: 0, duplicate: true };
  }

  async feed(opts: { ticket?: string; agentId?: number; since?: Date; limit?: number; types?: string[]; scope?: "mine" | "all" } = {}) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.scope === "mine" && !this.scopeAll) {
      const tc = this.myTicketCond(params);
      const ac = this.myAgentCond(params);
      where.push(`(${tc} OR (e.ticket IS NULL AND ${ac}))`);
    }
    if (opts.ticket) { params.push(opts.ticket.toUpperCase()); where.push(`e.ticket = $${params.length}`); }
    if (opts.agentId) { params.push(opts.agentId); where.push(`e.agent_id = $${params.length}`); }
    if (opts.since) { params.push(opts.since.toISOString()); where.push(`e.ts > $${params.length}`); }
    if (opts.types?.length) { params.push(json(opts.types)); where.push(`e.type IN (SELECT jsonb_array_elements_text($${params.length}::jsonb))`); }
    params.push(Math.min(opts.limit ?? 50, 500));
    return this.db.query<{
      id: number; ts: Date; agent: string | null; agent_kind: string | null; ticket: string | null;
      type: string; body: string; entity_keys: string[]; data: any; source: string;
    }>(
      `SELECT e.id, e.ts, a.name AS agent, a.kind AS agent_kind, e.ticket, e.type, e.body, e.entity_keys, e.data, e.source
       FROM events e LEFT JOIN agents a ON a.id = e.agent_id LEFT JOIN tickets t ON t.identifier = e.ticket
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY e.ts DESC, e.id DESC LIMIT $${params.length}`,
      params,
    );
  }

  // ───────────────────────── claims (anti-overlap) ─────────────────────────

  /**
   * Lease entities. `at` = when the claim was made (a Linear comment's time); the lease runs from then, so a claim
   * replayed from an old comment whose lease already ended is only recorded in the feed, not re-opened.
   */
  async claim(agent: Agent, entityKeys: string[], opts: { ticket?: string; ttlMinutes?: number; note?: string; source?: string; sourceRef?: string; at?: Date } = {}): Promise<ClaimResult> {
    const keys = normEntityKeys(entityKeys);
    const ttl = Math.max(1, Math.min(opts.ttlMinutes ?? config.defaultClaimTtlMinutes, 24 * 60));
    const ticket = opts.ticket?.toUpperCase() ?? null;
    const result: ClaimResult = { granted: [], conflicts: [] };
    if (!keys.length) return result;
    const base = Math.min(opts.at?.getTime() ?? Date.now(), Date.now());
    const expiresAt = new Date(base + ttl * 60e3);
    if (expiresAt.getTime() <= Date.now()) {
      await this.addEvent({ agentId: agent.id, ticket, type: "claim", body: opts.note ?? `claimed ${keys.length} entities`, entityKeys: keys, source: opts.source, sourceRef: opts.sourceRef, ts: opts.at });
      return result;
    }

    await this.db.tx(async (db) => {
      await db.query(
        `UPDATE claims SET released_at = expires_at
         WHERE released_at IS NULL AND expires_at < now() AND entity_key IN (SELECT jsonb_array_elements_text($1::jsonb))`,
        [json(keys)],
      );
      const open = await db.query<{ id: number; entity_key: string; agent_id: number; agent: string; ticket: string | null; expires_at: Date }>(
        `SELECT c.id, c.entity_key, c.agent_id, a.name AS agent, c.ticket, c.expires_at
         FROM claims c JOIN agents a ON a.id = c.agent_id
         WHERE c.released_at IS NULL AND c.entity_key IN (SELECT jsonb_array_elements_text($1::jsonb))`,
        [json(keys)],
      );
      const byKey = new Map(open.map((o) => [o.entity_key, o]));
      for (const key of keys) {
        const held = byKey.get(key);
        if (held && held.agent_id !== agent.id) {
          result.conflicts.push({ entity_key: key, held_by: held.agent, ticket: held.ticket, expires_at: held.expires_at });
          continue;
        }
        if (held) {
          const [row] = await db.query<{ expires_at: Date }>(
            `UPDATE claims SET expires_at = GREATEST(expires_at, $2::timestamptz), ticket = COALESCE($3, ticket)
             WHERE id = $1 RETURNING expires_at`,
            [held.id, expiresAt.toISOString(), ticket],
          );
          result.granted.push({ entity_key: key, expires_at: row.expires_at, renewed: true });
        } else {
          const [row] = await db.query<{ expires_at: Date }>(
            `INSERT INTO claims (entity_key, agent_id, ticket, note, claimed_at, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING expires_at`,
            [key, agent.id, ticket, opts.note ?? null, new Date(base).toISOString(), expiresAt.toISOString()],
          );
          result.granted.push({ entity_key: key, expires_at: row.expires_at, renewed: false });
        }
      }
    });

    const fresh = result.granted.filter((g) => !g.renewed).map((g) => g.entity_key);
    if (fresh.length) {
      await this.addEvent({ agentId: agent.id, ticket, type: "claim", body: opts.note ?? `claimed ${fresh.length} entities`, entityKeys: fresh, source: opts.source, sourceRef: opts.sourceRef, ts: opts.at });
    }
    if (result.conflicts.length) {
      await this.addEvent({
        agentId: agent.id, ticket, type: "conflict",
        body: result.conflicts.map((c) => `${c.entity_key} held by ${c.held_by}${c.ticket ? ` (${c.ticket})` : ""}`).join("; "),
        entityKeys: result.conflicts.map((c) => c.entity_key), source: opts.source,
        sourceRef: opts.sourceRef ? `${opts.sourceRef}:conflict` : null, ts: opts.at,
      });
    }
    return result;
  }

  async release(agent: Agent, entityKeys: string[] | "all", opts: { ticket?: string; source?: string } = {}): Promise<string[]> {
    const rows = entityKeys === "all"
      ? await this.db.query<{ entity_key: string }>(
          `UPDATE claims SET released_at = now() WHERE released_at IS NULL AND agent_id = $1
           ${opts.ticket ? "AND ticket = $2" : ""} RETURNING entity_key`,
          opts.ticket ? [agent.id, opts.ticket.toUpperCase()] : [agent.id])
      : await this.db.query<{ entity_key: string }>(
          `UPDATE claims SET released_at = now() WHERE released_at IS NULL AND agent_id = $1
           AND entity_key IN (SELECT jsonb_array_elements_text($2::jsonb)) RETURNING entity_key`,
          [agent.id, json(normEntityKeys(entityKeys))]);
    const keys = rows.map((r) => r.entity_key);
    if (keys.length) {
      await this.addEvent({ agentId: agent.id, ticket: opts.ticket, type: "release", body: `released ${keys.length} entities`, entityKeys: keys, source: opts.source });
      await this.notifyFreedWaiters(keys);
    }
    return keys;
  }

  /** Remember that a bot was told to skip these entities (live conflict), so it hears when they are free. */
  async addClaimWaiters(agentId: number, ticket: string | null, conflicts: { entity_key: string; held_by: string }[]) {
    for (const c of conflicts) {
      await this.db.query(
        `INSERT INTO claim_waiters (agent_id, entity_key, ticket, held_by) VALUES ($1,$2,$3,$4)
         ON CONFLICT (agent_id, entity_key) WHERE closed_at IS NULL
         DO UPDATE SET ticket = COALESCE(EXCLUDED.ticket, claim_waiters.ticket), held_by = EXCLUDED.held_by`,
        [agentId, c.entity_key, ticket?.toUpperCase() ?? null, c.held_by],
      );
    }
  }

  /**
   * Tell bots waiting on entities that are no longer held (released, or lease ended) that they can claim them now:
   * one directive per bot and ticket. `keys` limits the check (after a release); without it every open waiter is
   * checked (periodic sweep, catches lease expiry). Waiters older than 24h are dropped silently.
   */
  async notifyFreedWaiters(keys?: string[]): Promise<number> {
    await this.db.query(`UPDATE claim_waiters SET closed_at = now() WHERE closed_at IS NULL AND created_at < now() - interval '24 hours'`);
    const rows = await this.db.query<{ id: number; agent_id: number; entity_key: string; ticket: string | null; holder_id: number | null; last_by: string | null; last_released: Date | null }>(
      `SELECT w.id, w.agent_id, w.entity_key, w.ticket,
              (SELECT c.agent_id FROM claims c WHERE c.entity_key = w.entity_key AND c.released_at IS NULL AND c.expires_at > now() LIMIT 1) AS holder_id,
              l.name AS last_by, l.released_at AS last_released
       FROM claim_waiters w
       LEFT JOIN LATERAL (SELECT a.name, c.released_at FROM claims c JOIN agents a ON a.id = c.agent_id
                          WHERE c.entity_key = w.entity_key ORDER BY c.claimed_at DESC LIMIT 1) l ON true
       WHERE w.closed_at IS NULL ${keys ? "AND w.entity_key IN (SELECT jsonb_array_elements_text($1::jsonb))" : ""}`,
      keys ? [json(keys)] : [],
    );
    // The waiter got the entity itself in the meantime: nothing to tell.
    const own = rows.filter((r) => r.holder_id != null && Number(r.holder_id) === Number(r.agent_id)).map((r) => r.id);
    if (own.length) await this.db.query(`UPDATE claim_waiters SET closed_at = now() WHERE id = ANY($1)`, [own]);
    const free = rows.filter((r) => r.holder_id == null);
    const groups = new Map<string, typeof free>();
    for (const r of free) {
      const k = `${r.agent_id}|${r.ticket ?? ""}`;
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    let sent = 0;
    for (const items of groups.values()) {
      const { agent_id, ticket } = items[0];
      const lines = items.map((r) => `- ${r.entity_key} (${r.last_by ? (r.last_released ? `released by ${r.last_by}` : `lease of ${r.last_by} ended`) : "released"})`);
      const d = await this.issueDirective({
        from: null, toAgentId: Number(agent_id), ticket, kind: "instruction",
        text: `These entities you were told to skip are free now: claim them and continue.\n${lines.join("\n")}`,
      });
      await this.db.query(`UPDATE claim_waiters SET closed_at = now(), directive_id = $2 WHERE id = ANY($1)`, [items.map((r) => r.id), d.id]);
      sent++;
    }
    return sent;
  }

  /** Renew every open claim the agent holds (call it at each checkpoint). */
  async heartbeat(agent: Agent, ttlMinutes = config.defaultClaimTtlMinutes) {
    const rows = await this.db.query<{ entity_key: string }>(
      `UPDATE claims SET expires_at = now() + ($2 || ' minutes')::interval
       WHERE agent_id = $1 AND released_at IS NULL AND expires_at > now() RETURNING entity_key`,
      [agent.id, String(Math.max(1, Math.min(ttlMinutes, 24 * 60)))],
    );
    await this.db.query(`UPDATE agents SET last_seen_at = now() WHERE id = $1`, [agent.id]);
    return rows.length;
  }

  /** Release every claim on a ticket that reached a terminal Linear state (Done, Canceled, Duplicate). */
  async releaseTicketClaims(ticket: string): Promise<number> {
    // Bots waiting for entities on behalf of this ticket can no longer use them.
    await this.db.query(`UPDATE claim_waiters SET closed_at = now() WHERE ticket = $1 AND closed_at IS NULL`, [ticket.toUpperCase()]);
    const rows = await this.db.query<{ entity_key: string }>(
      `UPDATE claims SET released_at = now() WHERE ticket = $1 AND released_at IS NULL RETURNING entity_key`, [ticket.toUpperCase()],
    );
    if (rows.length) {
      await this.addEvent({ agentId: null, ticket, type: "release", body: `ticket closed: released ${rows.length} claims`, source: "system" });
    }
    // Directives about a closed ticket can no longer be acted on.
    await this.db.query(`UPDATE directives SET status = 'done' WHERE ticket = $1 AND status = 'open'`, [ticket.toUpperCase()]);
    if (rows.length) await this.notifyFreedWaiters(rows.map((r) => r.entity_key));
    return rows.length;
  }

  async activeClaims(opts: { entityKeys?: string[]; ticket?: string; agentId?: number } = {}) {
    const where = ["c.released_at IS NULL", "c.expires_at > now()"];
    const params: unknown[] = [];
    if (opts.entityKeys) { params.push(json(normEntityKeys(opts.entityKeys))); where.push(`c.entity_key IN (SELECT jsonb_array_elements_text($${params.length}::jsonb))`); }
    if (opts.ticket) { params.push(opts.ticket.toUpperCase()); where.push(`c.ticket = $${params.length}`); }
    if (opts.agentId) { params.push(opts.agentId); where.push(`c.agent_id = $${params.length}`); }
    return this.db.query<{ entity_key: string; agent: string; ticket: string | null; note: string | null; claimed_at: Date; expires_at: Date }>(
      `SELECT c.entity_key, a.name AS agent, c.ticket, c.note, c.claimed_at, c.expires_at
       FROM claims c JOIN agents a ON a.id = c.agent_id WHERE ${where.join(" AND ")}
       ORDER BY c.claimed_at DESC LIMIT 1000`,
      params,
    );
  }

  // ───────────────────────── shared memory ─────────────────────────

  async remember(agent: Agent | null, scope: string, key: string, value: string, kind: MemoryKind = "note") {
    const s = scope.toLowerCase() === "global" ? "global" : scope.toUpperCase();
    await this.db.query(
      `INSERT INTO memory (scope, key, value, kind, author_id) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (scope, key) DO UPDATE SET value = EXCLUDED.value, kind = EXCLUDED.kind, author_id = EXCLUDED.author_id, updated_at = now()`,
      [s, key.trim(), value, kind, agent?.id ?? null],
    );
    return { scope: s, key: key.trim(), kind };
  }

  async forget(scope: string, key: string) {
    const s = scope.toLowerCase() === "global" ? "global" : scope.toUpperCase();
    await this.db.query(`DELETE FROM memory WHERE scope = $1 AND key = $2`, [s, key]);
  }

  async recall(scope: string, query?: string, limit = 50) {
    const s = scope.toLowerCase() === "global" ? "global" : scope.toUpperCase();
    const params: unknown[] = [s];
    let filter = "";
    if (query) { params.push(`%${query}%`); filter = `AND (m.key ILIKE $2 OR m.value ILIKE $2)`; }
    params.push(limit);
    // Warnings and decisions first: they are what prevents repeated mistakes.
    return this.db.query<{ scope: string; key: string; value: string; kind: MemoryKind; author: string | null; updated_at: Date }>(
      `SELECT m.scope, m.key, m.value, m.kind, a.name AS author, m.updated_at
       FROM memory m LEFT JOIN agents a ON a.id = m.author_id
       WHERE m.scope = $1 ${filter}
       ORDER BY CASE m.kind WHEN 'warning' THEN 0 WHEN 'decision' THEN 1 WHEN 'need' THEN 2 ELSE 3 END, m.updated_at DESC
       LIMIT $${params.length}`,
      params,
    );
  }

  // ───────────────────────── tickets ─────────────────────────

  async upsertTicket(t: {
    identifier: string; linear_id?: string; title?: string; team?: string; status?: string; assignee?: string | null; assignee_email?: string | null;
    labels?: string[]; parent?: string | null; url?: string; description?: string; updated_at?: string | Date;
  }) {
    await this.db.query(
      `INSERT INTO tickets (identifier, linear_id, title, team, status, assignee, labels, parent, url, description, updated_at, assignee_email, synced_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12, now())
       ON CONFLICT (identifier) DO UPDATE SET
         linear_id = COALESCE(EXCLUDED.linear_id, tickets.linear_id), title = COALESCE(EXCLUDED.title, tickets.title),
         team = COALESCE(EXCLUDED.team, tickets.team), status = COALESCE(EXCLUDED.status, tickets.status),
         assignee = EXCLUDED.assignee, assignee_email = EXCLUDED.assignee_email, labels = EXCLUDED.labels, parent = EXCLUDED.parent,
         url = COALESCE(EXCLUDED.url, tickets.url), description = COALESCE(EXCLUDED.description, tickets.description),
         updated_at = EXCLUDED.updated_at, synced_at = now()`,
      [
        t.identifier.toUpperCase(), t.linear_id ?? null, t.title ?? null, t.team ?? null, t.status ?? null, t.assignee ?? null,
        json(t.labels ?? []), t.parent ?? null, t.url ?? null, t.description ?? null,
        t.updated_at ? new Date(t.updated_at).toISOString() : null, t.assignee_email?.toLowerCase() ?? null,
      ],
    );
  }

  async ticket(identifier: string) {
    const rows = await this.db.query(`SELECT * FROM tickets WHERE identifier = $1`, [identifier.toUpperCase()]);
    return rows[0] ?? null;
  }

  async activeTickets(sinceHours = 72, scope: "mine" | "all" = "all") {
    const params: unknown[] = [String(sinceHours)];
    const mine = scope === "mine" && !this.scopeAll ? `AND ${this.myTicketCond(params)}` : "";
    return this.db.query<{ ticket: string; title: string | null; status: string | null; url: string | null; last_ts: Date; agents: string[]; events: number }>(
      `SELECT e.ticket, t.title, t.status, t.url, max(e.ts) AS last_ts,
              coalesce(jsonb_agg(DISTINCT a.name) FILTER (WHERE a.name IS NOT NULL), '[]') AS agents, count(*)::int AS events
       FROM events e LEFT JOIN tickets t ON t.identifier = e.ticket LEFT JOIN agents a ON a.id = e.agent_id
       WHERE e.ticket IS NOT NULL AND e.ts > now() - ($1 || ' hours')::interval ${mine}
       GROUP BY e.ticket, t.title, t.status, t.url ORDER BY last_ts DESC LIMIT 200`,
      params,
    );
  }

  // ───────────────────────── usage & budgets ─────────────────────────

  async recordUsage(u: {
    agentId: number | null; externalActor?: string | null; periodStart: Date; periodEnd: Date;
    input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number; costUsd?: number | null;
    itemsDone?: number | null; ticket?: string | null; model?: string | null; source: "self_report" | "claude_code_local" | "anthropic_admin" | "cursor_api"; sourceRef?: string | null;
  }): Promise<{ inserted: boolean }> {
    const input = u.input ?? 0, output = u.output ?? 0, cr = u.cacheRead ?? 0, cw = u.cacheWrite ?? 0;
    const total = u.total ?? input + output + cr + cw;
    const rows = await this.db.query(
      `INSERT INTO usage (agent_id, external_actor, period_start, period_end, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, total_tokens, cost_usd, items_done, ticket, model, source, source_ref)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (source, source_ref) WHERE source_ref IS NOT NULL DO UPDATE SET
         input_tokens = EXCLUDED.input_tokens, output_tokens = EXCLUDED.output_tokens, cache_read_tokens = EXCLUDED.cache_read_tokens,
         cache_write_tokens = EXCLUDED.cache_write_tokens, total_tokens = EXCLUDED.total_tokens, cost_usd = EXCLUDED.cost_usd,
         period_end = EXCLUDED.period_end, items_done = COALESCE(EXCLUDED.items_done, usage.items_done),
         ticket = COALESCE(EXCLUDED.ticket, usage.ticket),
         agent_id = COALESCE(usage.agent_id, EXCLUDED.agent_id), reported_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [
        u.agentId, u.externalActor ?? null, u.periodStart.toISOString(), u.periodEnd.toISOString(), input, output, cr, cw, total,
        u.costUsd ?? null, u.itemsDone ?? null, u.ticket?.toUpperCase() ?? null, u.model ?? null, u.source, u.sourceRef ?? null,
      ],
    );
    if (u.agentId) await this.enforceBudget(u.agentId);
    return { inserted: Boolean(rows[0]?.inserted) };
  }

  /** Tokens attributed to the agent for the current UTC day. */
  async tokensToday(agentId: number): Promise<number> {
    const [row] = await this.db.query<{ t: number }>(
      `SELECT coalesce(sum(total_tokens), 0)::float8 AS t FROM usage WHERE agent_id = $1 AND period_end > $2`,
      [agentId, startOfUtcDay().toISOString()],
    );
    return Number(row?.t ?? 0);
  }

  /**
   * Throttle an agent that is over its daily budget, and lift the throttle on a new day.
   * Throttling posts a directive so Linear-only bots get told to stop.
   */
  async enforceBudget(agentId: number): Promise<AgentStatus | null> {
    const agent = await this.agentById(agentId);
    if (!agent || agent.daily_token_budget <= 0) return agent?.status ?? null;
    const used = await this.tokensToday(agentId);
    if (agent.status === "active" && used > agent.daily_token_budget) {
      await this.updateAgent(agentId, { status: "throttled" });
      const msg = `Daily token budget exceeded (${Math.round(used).toLocaleString("en")} / ${agent.daily_token_budget.toLocaleString("en")}). ` +
        `Finish the current item, post a checkpoint, then stop until 00:00 UTC.`;
      await this.addEvent({ agentId, type: "alert", body: msg, source: "system" });
      const ticket = await this.currentTicketOf(agentId);
      await this.issueDirective({ from: null, toAgentId: agentId, ticket, text: msg, kind: "budget" });
      return "throttled";
    }
    if (agent.status === "active" && used > agent.daily_token_budget * SOFT_BUDGET_SHARE) {
      const flag = `soft_alert:${agentId}:${startOfUtcDay().toISOString().slice(0, 10)}`;
      const [seen] = await this.db.query(`INSERT INTO kv (key, value) VALUES ($1, '1') ON CONFLICT DO NOTHING RETURNING key`, [flag]);
      if (seen) {
        const msg = `You have used ${Math.round((100 * used) / agent.daily_token_budget)}% of today's token budget. ` +
          `Save tokens: skip re-reading pages you already read, batch Dealroom reads, keep checkpoints short.`;
        await this.addEvent({ agentId, type: "alert", body: msg, source: "system" });
        await this.issueDirective({ from: null, toAgentId: agentId, ticket: await this.currentTicketOf(agentId), text: msg, kind: "budget" });
      }
      return agent.status;
    }
    if (agent.status === "throttled" && used <= agent.daily_token_budget) {
      await this.updateAgent(agentId, { status: "active" });
      await this.addEvent({ agentId, type: "alert", body: "Budget reset: agent active again.", source: "system" });
      return "active";
    }
    return agent.status;
  }

  /**
   * Grok-style report: "today's totals so far". Each new report for the same agent and UTC day replaces
   * the previous one, so twice-daily reports never double count.
   */
  async recordDailyTotals(agentId: number, t: {
    input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number; costUsd?: number | null;
    itemsDone?: number | null; ticket?: string | null; model?: string | null; day?: string; source?: "self_report";
  }) {
    const dayStart = t.day ? new Date(`${t.day}T00:00:00Z`) : startOfUtcDay();
    const dayKey = dayStart.toISOString().slice(0, 10);
    const end = new Date(Math.min(Date.now(), dayStart.getTime() + 24 * 3600e3 - 1000));
    return this.recordUsage({
      agentId, periodStart: dayStart, periodEnd: end, input: t.input, output: t.output, cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite, total: t.total, costUsd: t.costUsd, itemsDone: t.itemsDone, ticket: t.ticket, model: t.model,
      source: "self_report", sourceRef: `daily:${agentId}:${dayKey}`,
    });
  }

  /** Share (%) of the account's weekly quota this bot used on a UTC day. Latest report for that day wins. */
  async recordDailyShare(agentId: number, sharePct: number, day?: string) {
    const dayStart = day ? new Date(`${day}T00:00:00Z`) : startOfUtcDay();
    const end = new Date(Math.min(Date.now(), dayStart.getTime() + 24 * 3600e3 - 1000));
    const ref = `daily-share:${agentId}:${dayStart.toISOString().slice(0, 10)}`;
    await this.db.query(
      `INSERT INTO usage (agent_id, period_start, period_end, total_tokens, share_pct, source, source_ref)
       VALUES ($1,$2,$3,0,$4,'self_report',$5)
       ON CONFLICT (source, source_ref) WHERE source_ref IS NOT NULL DO UPDATE SET share_pct = EXCLUDED.share_pct, reported_at = now()`,
      [agentId, dayStart.toISOString(), end.toISOString(), sharePct, ref],
    );
  }

  /** Account-level Grok usage (weekly quota %, reset time, on-demand spend). Raises an alert when on-demand spend grows. */
  async recordAccountUsage(u: { account: string; reportedAt: Date; weeklyUsedPct?: number; resetsAt?: string; onDemandUsd?: number; note?: string; sourceRef?: string;
    periodStart?: string; onDemandResetsAt?: string; ticket?: string; commentId?: string }) {
    const account = u.account.toLowerCase();
    const [prev] = await this.db.query<{ on_demand_usd: number | null }>(
      `SELECT on_demand_usd::float8 AS on_demand_usd FROM account_usage WHERE account = $1 AND on_demand_usd IS NOT NULL ORDER BY reported_at DESC LIMIT 1`, [account],
    );
    const rows = await this.db.query(
      `INSERT INTO account_usage (account, reported_at, weekly_used_pct, resets_at, on_demand_usd, note, source_ref, period_start, on_demand_resets_at, ticket, comment_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (source_ref) DO UPDATE SET reported_at = EXCLUDED.reported_at, weekly_used_pct = EXCLUDED.weekly_used_pct,
         resets_at = EXCLUDED.resets_at, on_demand_usd = EXCLUDED.on_demand_usd, note = EXCLUDED.note, period_start = EXCLUDED.period_start,
         on_demand_resets_at = EXCLUDED.on_demand_resets_at
       RETURNING (xmax = 0) AS inserted`,
      [account, u.reportedAt.toISOString(), u.weeklyUsedPct ?? null, u.resetsAt ? new Date(u.resetsAt).toISOString() : null,
       u.onDemandUsd ?? null, u.note ?? null, u.sourceRef ?? null, u.periodStart ?? null,
       u.onDemandResetsAt ? new Date(u.onDemandResetsAt).toISOString() : null, u.ticket ?? null, u.commentId ?? null],
    );
    if ((rows[0] as any)?.inserted && u.onDemandUsd != null && prev?.on_demand_usd != null && u.onDemandUsd > prev.on_demand_usd) {
      await this.addEvent({ agentId: null, type: "alert", source: "system", ts: u.reportedAt,
        body: `On-demand spend on ${account.split("@")[0]} grew from $${prev.on_demand_usd.toFixed(2)} to $${u.onDemandUsd.toFixed(2)}.` });
    }
  }

  /** Latest usage report per account (scope: the owner's accounts, or all when none are configured). */
  async accountUsage() {
    const params: unknown[] = [];
    const cond = this.scopeAll ? "TRUE" : (params.push(json(this.myAccounts)), `account IN (SELECT jsonb_array_elements_text($1::jsonb))`);
    return this.db.query<{ account: string; reported_at: Date; weekly_used_pct: number | null; resets_at: Date | null; on_demand_usd: number | null; note: string | null;
      period_start: string | null; on_demand_resets_at: Date | null; ticket: string | null; comment_id: string | null }>(
      `SELECT DISTINCT ON (account) account, reported_at, weekly_used_pct::float8 AS weekly_used_pct, resets_at,
              on_demand_usd::float8 AS on_demand_usd, note, to_char(period_start, 'YYYY-MM-DD') AS period_start, on_demand_resets_at, ticket, comment_id
       FROM account_usage WHERE ${cond} ORDER BY account, reported_at DESC`,
      params,
    );
  }

  /** A Grok bot's share of its account's weekly limit for the current period (latest report wins). */
  async recordWeekShare(agentId: number, sharePct: number, periodStart?: string) {
    let start = periodStart?.slice(0, 10);
    if (!start) {
      // The period is the account's weekly window: its reset time minus 7 days.
      const [r] = await this.db.query<{ d: string | null }>(
        `SELECT to_char((au.resets_at - interval '7 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d
         FROM account_usage au JOIN agents a ON lower(a.account) = au.account
         WHERE a.id = $1 AND au.resets_at IS NOT NULL ORDER BY au.reported_at DESC LIMIT 1`, [agentId],
      );
      start = r?.d ?? new Date(Date.now() - 6 * 86400e3).toISOString().slice(0, 10);
    }
    await this.db.query(
      `INSERT INTO bot_week_share (agent_id, period_start, share_pct, reported_at) VALUES ($1,$2,$3, now())
       ON CONFLICT (agent_id, period_start) DO UPDATE SET share_pct = EXCLUDED.share_pct, reported_at = now()`,
      [agentId, start, sharePct],
    );
  }

  /** Items completed today so far (no tokens), for bots that can't see their own token usage. Latest report wins. */
  async recordDailyItems(agentId: number, itemsDone: number, day?: string) {
    const dayStart = day ? new Date(`${day}T00:00:00Z`) : startOfUtcDay();
    const end = new Date(Math.min(Date.now(), dayStart.getTime() + 24 * 3600e3 - 1000));
    return this.recordUsage({
      agentId, periodStart: dayStart, periodEnd: end, total: 0, itemsDone,
      source: "self_report", sourceRef: `daily-items:${agentId}:${dayStart.toISOString().slice(0, 10)}`,
    });
  }

  async budgetSweep() {
    const agents = await this.db.query<{ id: number }>(`SELECT id FROM agents WHERE daily_token_budget > 0`);
    for (const a of agents) await this.enforceBudget(a.id);
  }

  async currentTicketOf(agentId: number): Promise<string | null> {
    const [row] = await this.db.query<{ ticket: string }>(
      `SELECT ticket FROM events WHERE agent_id = $1 AND ticket IS NOT NULL
         AND ticket NOT IN (SELECT ticket FROM chat_channels WHERE ticket IS NOT NULL) ORDER BY ts DESC LIMIT 1`, [agentId],
    );
    return row?.ticket ?? null;
  }

  async usageByAgent(days = 7) {
    return this.db.query<{ agent: string | null; external_actor: string | null; day: string; total: number; input: number; output: number; cost: number | null; items: number | null; share: number | null }>(
      `SELECT a.name AS agent, CASE WHEN u.agent_id IS NULL THEN u.external_actor END AS external_actor,
              to_char(date_trunc('day', u.period_end AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
              sum(u.total_tokens)::float8 AS total, sum(u.input_tokens)::float8 AS input, sum(u.output_tokens)::float8 AS output,
              sum(u.cost_usd)::float8 AS cost, sum(u.items_done)::int AS items, sum(u.share_pct)::float8 AS share
       FROM usage u LEFT JOIN agents a ON a.id = u.agent_id
       WHERE u.period_end > now() - ($1 || ' days')::interval
       GROUP BY 1, 2, 3 ORDER BY day DESC, total DESC`,
      [String(days)],
    );
  }

  async usageByTicket(days = 7) {
    return this.db.query<{ ticket: string; total: number; cost: number | null; items: number | null; agents: string[] }>(
      `SELECT u.ticket, sum(u.total_tokens)::float8 AS total, sum(u.cost_usd)::float8 AS cost, sum(u.items_done)::int AS items,
              coalesce(jsonb_agg(DISTINCT a.name) FILTER (WHERE a.name IS NOT NULL), '[]') AS agents
       FROM usage u LEFT JOIN agents a ON a.id = u.agent_id
       WHERE u.ticket IS NOT NULL AND u.period_end > now() - ($1 || ' days')::interval
       GROUP BY u.ticket ORDER BY total DESC LIMIT 100`,
      [String(days)],
    );
  }

  // ───────────────────────── directives ─────────────────────────

  /**
   * Where a Linear-only bot is working right now: a ticket that is not closed and on which it was active within
   * STALL_HOURS. Prefers `preferTicket`. Null = the bot is idle, and a Linear comment would wake it.
   */
  async workingTicket(agentId: number, preferTicket?: string | null): Promise<string | null> {
    const rows = await this.db.query<{ ticket: string }>(
      `SELECT e.ticket FROM events e LEFT JOIN tickets t ON t.identifier = e.ticket
       WHERE e.agent_id = $1 AND e.ticket IS NOT NULL AND e.ts > now() - ($2 || ' hours')::interval
         AND coalesce(t.status, '') NOT IN ('Done', 'Canceled', 'Duplicate')
         AND e.ticket NOT IN (SELECT ticket FROM chat_channels WHERE ticket IS NOT NULL)
       GROUP BY e.ticket ORDER BY max(e.ts) DESC`,
      [agentId, String(STALL_HOURS)],
    );
    const tickets = rows.map((r) => r.ticket);
    if (preferTicket && tickets.includes(preferTicket.toUpperCase())) return preferTicket.toUpperCase();
    return tickets[0] ?? null;
  }

  /** The owner stopped this bot (status paused) or its whole Grok account (its chat channel is paused).
   *  Cursor/other agents post as the same Linear user but don't run on the Grok account: only their own pause counts. */
  private async stoppedByOwner(agent: Agent): Promise<boolean> {
    if (agent.status === "paused") return true;
    if (!agent.account || agent.kind !== "grok") return false;
    const rows = await this.db.query(`SELECT 1 FROM chat_channels WHERE account = $1 AND deliver = false LIMIT 1`, [agent.account.toLowerCase()]);
    return rows.length > 0;
  }

  /** The bot's most recent ticket (open or closed). */
  private async lastTicket(agentId: number): Promise<string | null> {
    // Never a chat channel / usage tracker ticket: a directive there would land in the hub chat.
    return this.currentTicketOf(agentId);
  }

  /** Is any Linear-only bot working on this (open) ticket right now? */
  private async ticketHasWorkingBot(ticket: string): Promise<boolean> {
    const rows = await this.db.query(
      `SELECT 1 FROM events e JOIN agents a ON a.id = e.agent_id LEFT JOIN tickets t ON t.identifier = e.ticket
       WHERE e.ticket = $1 AND a.token_hash IS NULL AND e.ts > now() - ($2 || ' hours')::interval
         AND coalesce(t.status, '') NOT IN ('Done', 'Canceled', 'Duplicate') LIMIT 1`,
      [ticket.toUpperCase(), String(STALL_HOURS)],
    );
    return rows.length > 0;
  }

  /**
   * Record a directive and deliver it right away (23 Nov: Claude may instruct the bots while they work;
   * only a stop from the owner holds it):
   * - agents with a hub token (Claude workers) read it through MCP: nothing is posted to Linear;
   * - a Linear-only bot gets it as a comment on the ticket it is working on, else on the ticket named in the
   *   directive, else on its most recent ticket;
   * - held (posted when the bot next works, see deliverHeldDirectives) only when the owner stopped that bot
   *   (status paused) or its whole account (chat channel paused), or when there is no ticket to post on.
   */
  async issueDirective(d: { from: Agent | null; toAgentId: number | null; ticket: string | null; text: string; kind?: string }) {
    const to = d.toAgentId ? await this.agentById(d.toAgentId) : null;
    let deliverOn: string | null = null;
    let stopped = false;
    // A Linear app agent only wakes in its own thread: a plain comment on its work ticket would reach nobody.
    const app = to ? this.linearApps.find((x) => x.id === to.name) : undefined;
    if (to && !to.has_token) {
      // The pause/resume notice itself must reach the bot.
      stopped = d.kind === "pause" || d.kind === "resume" ? false : await this.stoppedByOwner(to);
      if (!stopped) deliverOn = app?.ticket ?? (await this.workingTicket(to.id, d.ticket)) ?? d.ticket?.toUpperCase() ?? (await this.lastTicket(to.id));
    } else if (!to && d.ticket) deliverOn = d.ticket.toUpperCase();
    const delivery: "posted" | "hub" | "held" = to?.has_token ? "hub" : deliverOn ? "posted" : "held";

    const [row] = await this.db.query<{ id: number }>(
      `INSERT INTO directives (from_agent_id, to_agent_id, ticket, text, kind, delivery) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [d.from?.id ?? null, d.toAgentId, d.ticket?.toUpperCase() ?? null, d.text, d.kind ?? "instruction", delivery],
    );
    const id = Number(row.id);
    await this.addEvent({
      agentId: d.from?.id ?? null, ticket: d.ticket, type: d.kind === "correction" ? "correction" : "directive",
      body: `${to ? `→ ${to.name}: ` : ""}${d.text}${delivery === "held" ? (stopped ? " [held: stopped by " + OWNER_NAME + ", delivered when it works again]" : " [held: no ticket to post on]") : ""}`,
      data: { directive_id: id, to: to?.name ?? null, kind: d.kind ?? "instruction", delivery }, source: "system",
    });

    const comment = renderDirectiveComment(id, to?.name ?? null, d.kind ?? "instruction",
      deliverOn && d.ticket && deliverOn !== d.ticket.toUpperCase() ? `(About ${d.ticket.toUpperCase()}.) ${d.text}` : d.text);
    const posted = deliverOn ? await this.postDirective(id, deliverOn, comment, app) : false;
    let steered: string | null = null;
    if (to && to.kind !== "grok" && LINEAR_BOT_KINDS.has(to.kind) && !stopped && this.directiveForward) {
      try { steered = await this.directiveForward(to, id, comment); } catch (e) {
        await this.addEvent({ agentId: null, ticket: d.ticket, type: "alert", body: `Directive #${id}: Cursor steer failed: ${(e as Error).message}`, source: "system" });
      }
    }
    return {
      id, delivery, linear_posted: posted, linear_comment: comment, ...(steered ? { cursor_agent: steered } : {}),
      note: delivery === "held" ? (stopped ? OWNER_NAME + " has stopped this bot or its account: nothing was posted. It will be delivered when the bot works again." : "No ticket to post on: pass `ticket`. Held until the bot next works.")
        : delivery === "hub" ? "Hub-connected agent: it reads this with get_directives / get_briefing." : `Posted on ${deliverOn}.`,
    };
  }

  /**
   * Post to a Linear app agent on its channel ticket. The first comment mentions it, which opens its agent session;
   * later ones reply in that thread, so it keeps one conversation (a new mention would open a new, empty session).
   */
  async postToLinearApp(app: LinearApp, body: string): Promise<string | null> {
    if (!this.notifier) return null;
    const key = `linear_app:thread:${app.id}:${app.ticket}`;
    const [root] = await this.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [key]);
    if (root) {
      try { return await this.notifier.postComment(app.ticket, body, root.value); }
      catch (e) {
        // Only a deleted thread starts a new one: after a network error the reply may have been posted.
        if (!/not found|parent/i.test((e as Error).message)) throw e;
      }
    }
    const id = await this.notifier.postComment(app.ticket, `${body}\n\n${app.mention}`);
    if (id) await this.db.query(`INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, id]);
    return id;
  }

  private async postDirective(id: number, ticket: string, comment: string, app?: LinearApp): Promise<boolean> {
    if (!this.notifier) return false;
    try {
      const commentId = app ? await this.postToLinearApp(app, comment) : await this.notifier.postComment(ticket, comment);
      if (commentId) {
        await this.db.query(`UPDATE directives SET linear_comment_id = $2, delivery = 'posted' WHERE id = $1`, [id, commentId]);
        await this.db.query(`INSERT INTO own_comments (comment_id, ticket) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [commentId, ticket]);
      }
      return Boolean(commentId);
    } catch (err) {
      await this.addEvent({ agentId: null, ticket, type: "alert", body: `Could not post directive #${id} to Linear: ${(err as Error).message}`, source: "system" });
      return false;
    }
  }

  /**
   * The bot is working again (a live claim/checkpoint/done on `ticket`): post its held directives there, plus held
   * ticket-wide directives for that ticket. This never wakes anyone: the bot is already running.
   */
  async deliverHeldDirectives(agent: Agent, ticket: string): Promise<number> {
    const held = await this.db.query<{ id: number; to_agent: string | null; ticket: string | null; text: string; kind: string }>(
      `SELECT d.id, t.name AS to_agent, d.ticket, d.text, d.kind FROM directives d LEFT JOIN agents t ON t.id = d.to_agent_id
       WHERE d.status = 'open' AND d.delivery = 'held' AND (d.to_agent_id = $1 OR (d.to_agent_id IS NULL AND d.ticket = $2))
       ORDER BY d.created_at`,
      [agent.id, ticket.toUpperCase()],
    );
    let n = 0;
    for (const h of held) {
      const text = h.ticket && h.ticket !== ticket.toUpperCase() ? `(About ${h.ticket}.) ${h.text}` : h.text;
      const app = this.linearApps.find((x) => x.id === h.to_agent);
      if (await this.postDirective(h.id, app?.ticket ?? ticket.toUpperCase(), renderDirectiveComment(h.id, h.to_agent, h.kind, text), app)) n++;
    }
    return n;
  }

  async openDirectives(agent: Agent, ticket?: string) {
    const params: unknown[] = [agent.id];
    let ticketFilter = "";
    if (ticket) { params.push(ticket.toUpperCase()); ticketFilter = `OR (d.to_agent_id IS NULL AND d.ticket = $2)`; }
    return this.db.query<{ id: number; created_at: Date; from_agent: string | null; ticket: string | null; text: string; kind: string }>(
      `SELECT d.id, d.created_at, f.name AS from_agent, d.ticket, d.text, d.kind
       FROM directives d LEFT JOIN agents f ON f.id = d.from_agent_id
       WHERE d.status = 'open' AND (d.to_agent_id = $1 ${ticketFilter})
       ORDER BY d.created_at`,
      params,
    );
  }

  async listDirectives(limit = 100) {
    return this.db.query(
      `SELECT d.id, d.created_at, f.name AS from_agent, t.name AS to_agent, d.ticket, d.text, d.kind, d.status, d.acked_at, d.delivery
       FROM directives d LEFT JOIN agents f ON f.id = d.from_agent_id LEFT JOIN agents t ON t.id = d.to_agent_id
       ORDER BY d.created_at DESC LIMIT $1`,
      [limit],
    );
  }

  async ackDirective(agent: Agent, id: number, note?: string, opts: { source?: string; sourceRef?: string } = {}) {
    const rows = await this.db.query<{ id: number; ticket: string | null }>(
      `UPDATE directives SET status = 'acked', acked_at = now()
       WHERE id = $1 AND status = 'open' AND (to_agent_id = $2 OR to_agent_id IS NULL) RETURNING id, ticket`,
      [id, agent.id],
    );
    if (rows[0]) {
      await this.addEvent({ agentId: agent.id, ticket: rows[0].ticket, type: "ack", body: `ack directive #${id}${note ? `: ${note}` : ""}`, source: opts.source, sourceRef: opts.sourceRef });
    }
    return Boolean(rows[0]);
  }

  // ───────────────────────── reviews ─────────────────────────

  async recordReview(r: { agent: Agent | null; model?: string; summary: string; actions?: unknown[]; samples?: unknown[]; flagged?: unknown[]; tokensUsed?: number }) {
    const [row] = await this.db.query<{ id: number }>(
      `INSERT INTO reviews (agent_id, model, summary, actions, samples, flagged, tokens_used)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7) RETURNING id`,
      [r.agent?.id ?? null, r.model ?? null, r.summary, json(r.actions ?? []), json(r.samples ?? []), json(r.flagged ?? []), r.tokensUsed ?? null],
    );
    await this.addEvent({ agentId: r.agent?.id ?? null, type: "note", body: `Review #${row.id}: ${r.summary.slice(0, 280)}`, source: "system" });
    return Number(row.id);
  }

  async listReviews(limit = 20) {
    return this.db.query(
      `SELECT r.*, a.name AS agent FROM reviews r LEFT JOIN agents a ON a.id = r.agent_id ORDER BY r.run_at DESC LIMIT $1`, [limit],
    );
  }

  async lastReviewAt(): Promise<Date | null> {
    const [row] = await this.db.query<{ run_at: Date }>(`SELECT max(run_at) AS run_at FROM reviews`);
    return row?.run_at ?? null;
  }

  // ───────────────────────── briefing & fleet status ─────────────────────────

  /** Everything an agent needs before starting or resuming work on a ticket, in one call. */
  async briefing(agent: Agent, ticket: string) {
    const t = ticket.toUpperCase();
    const [info, ticketMemory, globalMemory, recent, claims, directives] = await Promise.all([
      this.ticket(t),
      this.recall(t),
      this.recall("global", undefined, 30),
      this.feed({ ticket: t, limit: 30 }),
      this.activeClaims({ ticket: t }),
      this.openDirectives(agent, t),
    ]);
    const others = [...new Set(recent.filter((e) => e.agent && e.agent !== agent.name && Date.now() - new Date(e.ts).getTime() < 6 * 3600e3).map((e) => e.agent!))];
    return {
      you: { name: agent.name, status: agent.status, daily_token_budget: agent.daily_token_budget, tokens_today: await this.tokensToday(agent.id) },
      ticket: info ?? { identifier: t, note: "Not synced from Linear yet; read it with your Linear connector." },
      other_agents_active_last_6h: others,
      open_directives_for_you: directives,
      ticket_memory: ticketMemory,
      global_memory: globalMemory,
      active_claims_on_ticket: claims,
      recent_activity: recent.map((e) => ({ ts: e.ts, agent: e.agent, type: e.type, body: e.body, entity_keys: e.entity_keys })),
    };
  }

  /**
   * The owner's bots for routing decisions: which account each runs on, what it is doing, and what kind of work it
   * has done recently (ticket titles, labels, assignee).
   */
  async roster() {
    const params: unknown[] = [];
    const cond = this.scopeAll ? "TRUE" : this.myAgentCond(params);
    const agents = await this.db.query<any>(
      `SELECT a.name, a.linear_label AS label, a.kind, a.role, a.status, a.account, a.notes, a.daily_token_budget::float8 AS daily_token_budget,
         (SELECT max(ts) FROM events e WHERE e.agent_id = a.id) AS last_event_at,
         (SELECT coalesce(jsonb_agg(s.x ORDER BY s.last DESC), '[]') FROM (
            SELECT jsonb_build_object('ticket', e.ticket, 'title', t.title, 'status', t.status, 'assignee', t.assignee,
                                      'labels', t.labels) AS x, max(e.ts) AS last
            FROM events e LEFT JOIN tickets t ON t.identifier = e.ticket
            WHERE e.agent_id = a.id AND e.ticket IS NOT NULL AND e.ts > now() - interval '14 days'
            GROUP BY e.ticket, t.title, t.status, t.assignee, t.labels ORDER BY max(e.ts) DESC LIMIT 8) s) AS recent_tickets
       FROM agents a WHERE ${cond} ORDER BY a.account NULLS LAST, a.name`,
      params,
    );
    return {
      accounts: this.myAccounts,
      account_usage: await this.accountUsage(),
      convention:
        "A Grok bot is <label>@<account>: two accounts can run different bots with the same Bot ID/label. Route with BOTH fields on the " +
        "ticket: assignee = the account (its Linear user), label = the bot. A label alone may wake the same-named bot on the other account.",
      bots: agents.map((a) => ({
        ...a,
        idle_6h: !a.last_event_at || Date.now() - new Date(a.last_event_at).getTime() > 6 * 3600e3,
        in_progress: (a.recent_tickets as any[]).filter((t) => t.status === "In Progress").map((t) => t.ticket),
      })),
    };
  }

  async fleetStatus(sinceHours = 24, scope: "mine" | "all" = "mine") {
    const since = new Date(Date.now() - sinceHours * 3600e3);
    const dayStart = startOfUtcDay();
    const params: unknown[] = [dayStart.toISOString(), since.toISOString()];
    const agentFilter = scope === "mine" && !this.scopeAll ? `WHERE ${this.myAgentCond(params)}` : "";
    const agents = await this.db.query(
      `SELECT a.id, a.name, a.kind, a.role, a.owner, a.account, a.accounts_seen, a.status, a.daily_token_budget::float8 AS daily_token_budget, a.last_seen_at,
         (SELECT coalesce(sum(total_tokens),0)::float8 FROM usage u WHERE u.agent_id = a.id AND u.period_end > $1) AS tokens_today,
         (SELECT coalesce(sum(total_tokens),0)::float8 FROM usage u WHERE u.agent_id = a.id AND u.period_end > $2) AS tokens_window,
         (SELECT sum(cost_usd)::float8 FROM usage u WHERE u.agent_id = a.id AND u.period_end > $2) AS cost_window,
         (SELECT max(reported_at) FROM usage u WHERE u.agent_id = a.id) AS last_usage_report,
         (SELECT count(*)::int FROM events e WHERE e.agent_id = a.id AND e.type = 'done' AND e.ts > $2) AS done_events_window,
         (SELECT coalesce(sum(items_done),0)::int FROM usage u WHERE u.agent_id = a.id AND u.period_end > $2) AS items_reported_window,
         (SELECT sum(share_pct)::float8 FROM usage u WHERE u.agent_id = a.id AND u.period_end > $1) AS share_pct_today,
         (SELECT sum(share_pct)::float8 FROM usage u WHERE u.agent_id = a.id AND u.period_end > $2) AS share_pct_window,
         (SELECT count(*)::int FROM claims c WHERE c.agent_id = a.id AND c.released_at IS NULL AND c.expires_at > now()) AS open_claims,
         (SELECT count(*)::int FROM directives d WHERE d.to_agent_id = a.id AND d.status = 'open') AS open_directives,
         (SELECT coalesce(jsonb_agg(DISTINCT e.ticket), '[]') FROM events e WHERE e.agent_id = a.id AND e.ticket IS NOT NULL AND e.ts > $2) AS tickets_window,
         (SELECT max(ts) FROM events e WHERE e.agent_id = a.id) AS last_event_at
       FROM agents a ${agentFilter} ORDER BY a.role DESC, a.kind, a.name`,
      params,
    );
    const enriched = agents.map((a: any) => {
      const items = Math.max(a.items_reported_window, a.done_events_window);
      return {
        ...a,
        tokens_per_item: items > 0 && a.tokens_window > 0 ? Math.round(a.tokens_window / items) : null,
        // Grok: % of the weekly quota per item (the only cost signal the Grok usage view gives).
        share_pct_per_item: items > 0 && a.share_pct_window ? Math.round((1000 * a.share_pct_window) / items) / 1000 : null,
        budget_used_pct: a.daily_token_budget > 0 ? Math.round((100 * a.tokens_today) / a.daily_token_budget) : null,
        stalled: a.open_claims > 0 && (!a.last_event_at || Date.now() - new Date(a.last_event_at).getTime() > STALL_HOURS * 3600e3),
        // Same Bot ID posting from more than one account in the last 48h: label routing can't tell them apart.
        on_multiple_accounts: Object.entries((a.accounts_seen ?? {}) as Record<string, string>)
          .filter(([, t]) => Date.now() - new Date(t).getTime() < 48 * 3600e3).length > 1,
        usage_report_stale: LINEAR_BOT_KINDS.has(a.kind) && a.last_event_at && (!a.last_usage_report || Date.now() - new Date(a.last_usage_report).getTime() > 14 * 3600e3),
      };
    });
    const [conflicts, blocked, unmapped] = await Promise.all([
      this.feed({ types: ["conflict"], since, limit: 100, scope }),
      this.feed({ types: ["blocked"], since, limit: 100, scope }),
      this.db.query(
        `SELECT external_actor, sum(total_tokens)::float8 AS total FROM usage
         WHERE agent_id IS NULL AND period_end > $1 GROUP BY external_actor ORDER BY total DESC LIMIT 20`,
        [since.toISOString()],
      ),
    ]);
    return {
      scope: scope === "mine" && !this.scopeAll ? { mine: this.myAccounts } : "all",
      window_hours: sinceHours,
      generated_at: new Date().toISOString(),
      last_review_at: await this.lastReviewAt(),
      accounts: await this.accountUsage(),
      agents: enriched,
      conflicts_window: conflicts,
      blocked_window: blocked,
      unmapped_usage_actors: unmapped,
    };
  }
}

export function renderDirectiveComment(id: number, to: string | null, kind: string, text: string): string {
  // "grok-owner-founders@owner-2" → Bot ID grok-owner-founders on the owner-2 account.
  const [botId, account] = (to ?? "").split("@");
  const target = to ? ` → \`${botId}\`${account ? ` (account ${account})` : ""}` : "";
  return [
    `**HUB DIRECTIVE #${id}**${target} · ${kind}`,
    "",
    text,
    "",
    `_Acknowledge with \`ack_directive(${id})\` on the Agents Hub MCP, or reply with:_`,
    "```hub",
    `{"type":"ack","directive":${id},"agent":"${to ? botId : "<your Bot ID>"}"}`,
    "```",
  ].join("\n");
}
