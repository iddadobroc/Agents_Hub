import "dotenv/config";

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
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
    webhookSecret: process.env.LINEAR_WEBHOOK_SECRET || "",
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
  /** Default claim lifetime when an agent does not pass one. */
  defaultClaimTtlMinutes: 120,
};
