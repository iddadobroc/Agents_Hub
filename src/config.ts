import "dotenv/config";

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function cursorBots(): { id: string; label: string; display: string; model: string; params: Record<string, string>; usageModel: string; protocolTicket: string; account: string }[] {
  const raw = process.env.CURSOR_BOTS;
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as Record<string, unknown>[];
    const fallback = (process.env.MY_ACCOUNTS || "").split(",")[0]?.trim().toLowerCase() || "";
    return list.map((b) => ({
      id: String(b.id), label: String(b.label ?? b.id), display: String(b.display ?? b.label ?? b.id), model: String(b.model),
      params: (b.params as Record<string, string>) ?? {}, usageModel: String(b.usageModel ?? b.model),
      protocolTicket: String(b.protocolTicket ?? ""), account: String(b.account ?? fallback).toLowerCase(),
    }));
  } catch (e) {
    console.error("[config] CURSOR_BOTS is not valid JSON:", (e as Error).message);
    return [];
  }
}

export const config = {
  port: num("PORT", 8787),
  baseUrl: process.env.HUB_BASE_URL || `http://localhost:${num("PORT", 8787)}`,
  databaseUrl: process.env.DATABASE_URL || "",
  pgliteDir: process.env.PGLITE_DIR || "./data/pglite",
  adminToken: process.env.HUB_ADMIN_TOKEN || "",
  linear: {
    apiKey: process.env.LINEAR_API_KEY || "",
    teamKeys: (process.env.LINEAR_TEAM_KEYS || "BOT,BOTDEV").split(",").map((s) => s.trim()).filter(Boolean),
    pollSeconds: num("LINEAR_POLL_SECONDS", 120),
    /** Fast read of the chat channel tickets only, so Grok replies appear quickly. */
    chatPollSeconds: num("LINEAR_CHAT_POLL_SECONDS", 15),
    /** Signing secret of the Linear webhook pointing at <public URL>/webhooks/linear. Set = webhooks on, polling becomes the fallback. */
    webhookSecret: process.env.LINEAR_WEBHOOK_SECRET || "",
    /** Full poll interval while webhooks are arriving (safety net for missed deliveries). */
    webhookFallbackPollSeconds: num("LINEAR_WEBHOOK_FALLBACK_POLL_SECONDS", 900),
    /** Without a delivery for this long, normal polling (and the chat fast lane) resumes. */
    webhookStaleMinutes: num("LINEAR_WEBHOOK_STALE_MINUTES", 30),
    /** Workspace slug in your Linear URLs (linear.app/<slug>/issue/…), for ticket links in Mission Control. */
    workspace: process.env.LINEAR_WORKSPACE || "",
  },
  anthropic: {
    adminKey: process.env.ANTHROPIC_ADMIN_KEY || "",
    pollMinutes: num("ANTHROPIC_USAGE_POLL_MINUTES", 60),
  },
  defaultDailyBudget: num("DEFAULT_DAILY_TOKEN_BUDGET", 0),
  /** Your Linear accounts (one per Grok account). Scope "mine" = tickets assigned to them + bots posting as them. */
  myAccounts: (process.env.MY_ACCOUNTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** How far back the first Linear sync (or a sync after a cursor reset) reads. */
  linearBackfillHours: num("LINEAR_BACKFILL_HOURS", 24),
  /** Claude answering in the hub chat (headless Claude Code on the user's own login). */
  chat: {
    // The orchestrator is Opus 5.5 by default (Davide, 23 Nov): answers to Davide and the Groks, corrections, instructions.
    model: process.env.CHAT_MODEL || "claude-opus-5-5",
    // Pinned effort (Davide, 23 Nov): independent of the user's Claude Code settings. low | medium | high | xhigh | max.
    effort: process.env.CHAT_EFFORT || "high",
    maxRunsPerHour: num("CHAT_MAX_RUNS_PER_HOUR", 20),
    /** Anti-loop: Claude replies to one Grok per hour without a message from Davide. */
    maxGrokRepliesPerHour: num("CHAT_MAX_GROK_REPLIES_PER_HOUR", 15),
    // Long enough for small fixes in Linear/Dealroom, not for big jobs (those need Davide's OK first).
    timeoutMs: num("CHAT_TIMEOUT_SECONDS", 900) * 1000,
  },
  /** Opus 5.5 quality check as soon as one of your bots posts DONE (src/review/delivery-check.ts). */
  /** Combined on-demand budget of Davide's Grok accounts per billing cycle (Davide, 24 Nov 2026). Editable in Mission Control. */
  onDemand: {
    limit_usd: num("ONDEMAND_LIMIT_USD", 1000),
    warn_pct: num("ONDEMAND_WARN_PCT", 80),
    stop_pct: num("ONDEMAND_STOP_PCT", 95),
  },
  deliveryChecks: {
    enabled: (process.env.DELIVERY_CHECKS || "on").toLowerCase() !== "off",
    maxPerHour: num("DELIVERY_CHECKS_PER_HOUR", 4),
    maxPerDay: num("DELIVERY_CHECKS_PER_DAY", 20),
    timeoutMs: num("DELIVERY_CHECK_TIMEOUT_MINUTES", 20) * 60e3,
    pauseAtFiveHourPct: num("DELIVERY_CHECK_PAUSE_AT_5H_PCT", 90),
  },
  /** Grok orchestrator routine webhooks, by chat label: GROK2_WEBHOOK_URL / _KEY / _AUTH (bearer | header:<Name> | query:<param>). */
  webhooks: (label: string) => {
    const p = label.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    const url = process.env[`${p}_WEBHOOK_URL`];
    return url ? { url, key: process.env[`${p}_WEBHOOK_KEY`] || undefined, auth: process.env[`${p}_WEBHOOK_AUTH`] || "bearer" } : null;
  },
  /** Cursor Cloud Agents (Neon, Grok 4.7): chat, replies, usage and directives through the API (src/cursor/bridge.ts). */
  cursor: {
    apiKey: process.env.CURSOR_API_KEY || "",
    /** Team key with read:* scope (from a team admin): usage events of the whole user, IDE included. Optional. */
    adminKey: process.env.CURSOR_ADMIN_API_KEY || "",
    cycleDay: num("CURSOR_CYCLE_DAY", 1),
    // Pool sizes (USD of included usage per cycle) until they are calibrated in Mission Control ("Calibrate %").
    poolSizes: {
      ...(process.env.CURSOR_POOL_OTHER_USD ? { other: num("CURSOR_POOL_OTHER_USD", 0) } : {}),
      ...(process.env.CURSOR_POOL_CURSOR_USD ? { cursor: num("CURSOR_POOL_CURSOR_USD", 0) } : {}),
    },
    repoUrl: process.env.CURSOR_AGENT_REPO || "",
    pollSeconds: num("CURSOR_POLL_SECONDS", 60),
    followupHours: num("CURSOR_FOLLOWUP_HOURS", 12),
    since: new Date(process.env.CURSOR_SINCE || "2026-01-01T00:00:00Z"),
    /**
     * The Cursor bots, as a JSON array in CURSOR_BOTS (kept in .env: names, tickets and accounts are private), e.g.
     * [{"id":"cursor-me-neon","label":"Neon","display":"Neon Bot","model":"gemini-4-neon","params":{"reasoning_effort":"high"},
     *   "usageModel":"gemini-4-neon-high","protocolTicket":"DEV-2","account":"me@example.com"}]
     * `account` (the Linear user the bot posts as) defaults to the first of MY_ACCOUNTS.
     */
    bots: cursorBots(),
  },
  /** Default claim lifetime when an agent does not pass one. */
  defaultClaimTtlMinutes: 120,
};
