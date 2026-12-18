/** Data for the Mission Control page, polled by the browser every few seconds. */
import type { Hub } from "../core/hub.js";
import type { Chat } from "../chat/chat.js";
import type { ClaudeRunner } from "../chat/runner.js";
import { CHAT_MODELS, CHAT_EFFORTS } from "../chat/runner.js";
import { loadLimits, type LimitsProbe } from "../usage/claude-limits.js";
import { getGrokReplySettings } from "../chat/pause.js";
import type { Standby } from "../chat/standby.js";
import type { DeliveryChecker } from "../review/delivery-check.js";
import { onDemandState, type OnDemandSettings } from "../core/ondemand.js";
import { listDecisions, needsHumanTickets } from "../core/decisions.js";
import type { CursorBridge } from "../cursor/bridge.js";
import { config } from "../config.js";
import { BOT_PREFIX, ORCHESTRATOR_AGENT, ORCHESTRATOR_LABEL, PREFIX_STRIP } from "../core/owner.js";

/** Linear link of a ticket, when LINEAR_WORKSPACE is set. */
const issueUrl = (id: string | null | undefined) =>
  id && config.linear.workspace ? `https://linear.app/${config.linear.workspace}/issue/${id}` : null;

/** "Founders Bot 1 (owner: Alex Doe)" → "Founders Bot 1"; fallback: prettified Bot ID. */
export function displayName(label: string, descriptions: Record<string, string>): string {
  const d = descriptions[label];
  if (d) {
    const short = d.split(/\s+[·(]|\.\s/)[0].trim();
    if (short && short.length <= 40) return short;
  }
  return label.replace(PREFIX_STRIP, "").replace(/^(grok|claude|cursor|gemini|gpt)-/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || label;
}

export async function labelDescriptions(hub: Hub): Promise<Record<string, string>> {
  const [row] = await hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = 'linear:bot_labels'`);
  if (!row) return {};
  try { return JSON.parse(row.value); } catch { return {}; }
}

export async function buildLive(hub: Hub, chat: Chat | undefined, runner: ClaudeRunner | undefined, limitsProbe?: LimitsProbe, checker?: DeliveryChecker, onDemand?: { defaults: OnDemandSettings; accounts: string[] }, cursor?: CursorBridge, standby?: Standby) {
  const [fleet, descriptions, channels, messages] = await Promise.all([
    hub.fleetStatus(24, "mine"),
    labelDescriptions(hub),
    chat ? chat.channels() : Promise.resolve([]),
    chat ? chat.list({ limit: 80 }) : Promise.resolve([]),
  ]);

  // Latest event of every agent, with the ticket title: "what is it doing right now".
  const last = await hub.db.query<{ agent_id: number; ts: Date; type: string; body: string; ticket: string | null; title: string | null; status: string | null }>(
    `SELECT DISTINCT ON (e.agent_id) e.agent_id, e.ts, e.type, e.body, e.ticket, t.title, t.status
     FROM events e LEFT JOIN tickets t ON t.identifier = e.ticket
     WHERE e.agent_id IS NOT NULL AND e.ts > now() - interval '14 days'
     ORDER BY e.agent_id, e.ts DESC`,
  );
  const lastBy = new Map(last.map((l) => [l.agent_id, l]));
  const items = await hub.db.query<{ agent_id: number; items: number }>(
    `SELECT agent_id, coalesce(sum(items_done), 0)::int AS items FROM usage
     WHERE agent_id IS NOT NULL AND period_end > date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' GROUP BY agent_id`,
  );
  const itemsBy = new Map(items.map((i) => [i.agent_id, i.items]));
  // Cursor bots: tokens and cost read from the Cloud Agents API (src/cursor/bridge.ts), today (UTC) and in the Cursor
  // billing cycle (starts on CURSOR_CYCLE_DAY).
  const cycleDay = Number(process.env.CURSOR_CYCLE_DAY || 1), nowD = new Date();
  const cycleStart = new Date(Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth() - (nowD.getUTCDate() >= cycleDay ? 0 : 1), cycleDay));
  const cursorUse = await hub.db.query<{ agent_id: number; tokens_today: number; cost_today: number; cost_month: number }>(
    `SELECT agent_id,
       coalesce(sum(total_tokens) FILTER (WHERE period_end > date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)::float8 AS tokens_today,
       coalesce(sum(cost_usd) FILTER (WHERE period_end > date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)::float8 AS cost_today,
       coalesce(sum(cost_usd), 0)::float8 AS cost_month
     FROM usage WHERE source = 'cursor_api' AND agent_id IS NOT NULL AND period_end > $1 GROUP BY agent_id`, [cycleStart.toISOString()],
  );
  const cursorBy = new Map(cursorUse.map((c) => [c.agent_id, c]));
  const accounts = fleet.accounts as any[];

  const bots = foldLegacyGrokBots((fleet.agents as any[])
    .filter((a) => a.name !== "claude-code-local" && a.role !== "orchestrator" && !ORCHESTRATOR_AGENT.test(a.name))
    .map((a) => {
      const label = String(a.name).split("@")[0];
      const ev = lastBy.get(a.id);
      const ageMin = ev ? (Date.now() - new Date(ev.ts).getTime()) / 60e3 : Infinity;
      // Only Grok bots belong to a Grok account (channel, pause, quota); Cursor and other agents post as the same
      // Linear user but are shown in their own "Other agents" group (2 Dec).
      const ch = a.kind === "grok" ? channels.find((c) => c.account === a.account) : undefined;
      // Working = holds a live claim, or acted in the last 20 min on a ticket that is still open.
      // A bot whose last ticket is closed (or that just posted DONE) has finished, even minutes later.
      const closed = ev && (ev.type === "done" || ["Done", "Canceled", "Duplicate"].includes(ev.status ?? ""));
      let state: "working" | "finished" | "recent" | "idle" | "paused" | "throttled" | "account_paused" =
        a.open_claims > 0 && !closed ? "working"
        : closed && ageMin < 180 ? "finished"
        // A usage report (the Grok orchestrator posts them for every bot on its channel ticket) isn't work.
        : ev?.type === "usage" ? "idle"
        : ageMin < 20 ? "working" : ageMin < 180 ? "recent" : "idle";
      if (a.status === "paused") state = "paused";
      if (a.status === "throttled") state = "throttled";
      if (ch && !ch.deliver && state !== "working") state = "account_paused";
      return {
        name: a.name, label, display: displayName(label, descriptions), kind: a.kind, account: a.account,
        account_label: ch?.label ?? (a.kind !== "grok" && a.kind !== "claude" && a.account ? "Other agents" : a.account ? String(a.account).split("@")[0] : "Claude"),
        group: a.kind === "grok" || a.kind === "claude" ? (a.account ?? "claude") : a.kind === "other" && !a.account ? "claude" : "other",
        state, status: a.status,
        last: ev ? { ts: ev.ts, type: ev.type, text: String(ev.body).split("\n")[0].replace(/[*_`#>]/g, "").slice(0, 140), ticket: ev.ticket, title: ev.title } : null,
        items_today: itemsBy.get(a.id) ?? 0,
        share_today: a.share_pct_today,
        cursor: cursorBy.get(a.id) ?? null,
        open_claims: a.open_claims,
      };
    }), descriptions, hub.myAccounts)
    .sort((x, y) => (x.account ?? "").localeCompare(y.account ?? "") || x.display.localeCompare(y.display));

  // Claude usage: plan limits (5-hour / weekly, as in Claude's "Your usage limits" card) and where the use goes,
  // per kind of session and per model. Shares are weighted by API list price (how plan limits roughly count usage),
  // over local Claude Code sessions only: claude.ai chats and other devices are not visible here.
  const limits = await loadLimits(hub.db);
  const claudeUsage = await claudeBreakdown(hub, limits);
  const [runsToday] = await hub.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM chat_runs WHERE started_at > date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
  );

  const lastGrokMsg = (account: string) => [...messages].reverse().find((m) => m.author === account);
  const orchestrators = [
    {
      id: "claude", name: "Claude", role: "Lead orchestrator",
      state: runner?.state.paused ? "paused" : runner?.state.running ? "thinking" : runner?.state.enabled ? "online" : "offline",
      detail: runner?.state.lastError ? `last error: ${runner.state.lastError}` : runner?.state.lastRunAt ? `last reply ${runner.state.lastRunAt}` : "ready",
      limits, chat_replies_today: runsToday?.n ?? 0,
      delivery_checks: checker?.state ?? null,
      model: runner?.state.lastModel ?? runner?.state.defaultModel ?? null,
      default_model: runner?.state.defaultModel ?? null,
      effort: runner?.state.lastEffort ?? runner?.state.defaultEffort ?? null,
      default_effort: runner?.state.defaultEffort ?? null,
      grok_reply: await (async () => { const g = await getGrokReplySettings(hub.db);
        return { model: g.model ?? runner?.state.defaultModel ?? null, effort: g.effort ?? runner?.state.defaultEffort ?? null }; })(),
      standby: standby && (await standby.label()) ? {
        bot: standby.opts.bot, label: await standby.label(), mode: await standby.mode(), out: await standby.out(), active: await standby.active(),
      } : null,
    },
    ...(await Promise.all(channels.map(async (c) => {
      const u = accounts.find((x) => x.account === c.account);
      const lm = lastGrokMsg(c.account);
      const queued = messages.filter((m) => m.deliveries?.[c.account]?.status === "queued").length;
      return {
        id: c.account, name: c.label, transport: c.transport ?? "linear",
        role: c.transport === "cursor" ? `Cursor agent · ${c.account}` : c.transport === "linear-bot" ? `Linear bot · ${c.account}` : c.transport === "linear-app" ? "Linear app agent" : `Grok orchestrator · ${c.account.split("@")[0]}`,
        state: !c.deliver ? "paused" : !c.ticket ? "offline" : lm && Date.now() - new Date(lm.ts).getTime() < 20 * 60e3 ? "online" : "idle",
        channel_ticket: c.ticket, deliver: c.deliver, queued,
        quota: u ? { weekly_used_pct: u.weekly_used_pct, resets_at: u.resets_at, on_demand_usd: u.on_demand_usd, reported_at: u.reported_at,
          stale: Date.now() - new Date(u.reported_at).getTime() > 6 * 3600e3 } : null,
        usage_panel: await grokUsagePanel(hub, c.account, u, descriptions),
        last_message_at: lm?.ts ?? null,
      };
    }))),
  ];

  return {
    now: new Date().toISOString(),
    orchestrators,
    cursor: cursor ? await cursor.summary() : null,
    bots,
    chat: messages,
    runner: runner?.state ?? null,
    claude_usage: { limits, limits_error: limitsProbe?.lastError ?? null, ...claudeUsage },
    on_demand: onDemand ? await onDemandState(hub, onDemand.defaults) : null,
    models: CHAT_MODELS,
    efforts: CHAT_EFFORTS,
    alerts: (await hub.feed({ types: ["alert"], scope: "mine", limit: 5 })).map((e) => ({ ts: e.ts, text: e.body })),
    decisions: await decisionsLive(hub, channels, descriptions),
  };
}

export const SESSION_KINDS: Record<string, string> = {
  orchestrator: "Orchestrator sessions",
  review: "Scheduled reviews",
  chat: "Mission Control chat",
  worker: "Claude workers",
  other: "Other Claude Code",
};

/** Share of Claude Code use per kind of session and per model, for the 5-hour window, today and this week. */
async function claudeBreakdown(hub: Hub, limits: Awaited<ReturnType<typeof loadLimits>>) {
  const now = Date.now();
  const fiveStart = limits?.five_hour?.resets_at ? new Date(limits.five_hour.resets_at).getTime() - 5 * 3600e3 : now - 5 * 3600e3;
  const weekStart = limits?.seven_day?.resets_at ? new Date(limits.seven_day.resets_at).getTime() - 7 * 86400e3 : now - 7 * 86400e3;
  const day = new Date(); day.setHours(0, 0, 0, 0);
  const windows = { five_hour: fiveStart, today: day.getTime(), week: weekStart };
  const out: Record<string, { since: string; total_cost: number; tokens: number; by_kind: { kind: string; label: string; share: number }[]; by_model: { model: string; share: number }[] }> = {};
  for (const [name, since] of Object.entries(windows)) {
    const rows = await hub.db.query<{ kind: string; model: string | null; cost: number; tokens: number }>(
      `SELECT coalesce(u.session_kind, CASE WHEN a.name = 'claude-orchestrator' THEN 'orchestrator' WHEN a.name = 'claude-code-local' THEN 'other' ELSE 'worker' END) AS kind,
              u.model, coalesce(sum(u.cost_usd), 0)::float8 AS cost, coalesce(sum(u.total_tokens), 0)::float8 AS tokens
       FROM usage u LEFT JOIN agents a ON a.id = u.agent_id
       WHERE u.source = 'claude_code_local' AND u.period_end > $1 GROUP BY 1, 2`,
      [new Date(since).toISOString()],
    );
    const total = rows.reduce((s, r) => s + r.cost, 0);
    const group = (key: (r: (typeof rows)[number]) => string) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + r.cost);
      return [...m.entries()].filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]).map(([k, c]) => [k, total ? Math.round((c / total) * 1000) / 10 : 0] as const);
    };
    out[name] = {
      since: new Date(since).toISOString(),
      total_cost: total,
      tokens: rows.reduce((s, r) => s + r.tokens, 0),
      by_kind: group((r) => r.kind).map(([kind, share]) => ({ kind, label: SESSION_KINDS[kind] ?? kind, share })),
      by_model: group((r) => r.model ?? "unknown").map(([model, share]) => ({ model, share })),
    };
  }
  return { windows: out };
}

/**
 * "Usage & Billing" for one Grok account, from the bots' own reports (the hub can't read Grok's page):
 * weekly limit used, period and reset, each bot's share of the limit this period, per-day split, on-demand spend.
 * Missing numbers stay null (shown as "—"): nothing is estimated.
 */
async function grokUsagePanel(hub: Hub, account: string, latest: any, descriptions: Record<string, string>) {
  if (!latest) return null;
  const resets = latest.resets_at ? new Date(latest.resets_at) : null;
  const periodStart: string = latest.period_start ?? (resets ? new Date(resets.getTime() - 7 * 86400e3).toISOString().slice(0, 10) : new Date(Date.now() - 6 * 86400e3).toISOString().slice(0, 10));
  const name = (n: string) => { const label = n.split("@")[0]; return { bot_id: label, display: ORCHESTRATOR_LABEL.test(label) ? "Grok orchestrator" : displayName(label, descriptions) }; };
  const week = await hub.db.query<{ name: string; share: number }>(
    `SELECT a.name, s.share_pct::float8 AS share FROM bot_week_share s JOIN agents a ON a.id = s.agent_id
     WHERE lower(a.account) = $1 AND s.period_start = $2 ORDER BY s.share_pct DESC`, [account, periodStart],
  );
  const daily = await hub.db.query<{ name: string; day: string; share: number }>(
    `SELECT a.name, to_char(u.period_start AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, max(u.share_pct)::float8 AS share
     FROM usage u JOIN agents a ON a.id = u.agent_id
     WHERE lower(a.account) = $1 AND u.share_pct IS NOT NULL AND u.period_start >= $2::date GROUP BY 1, 2 ORDER BY 2`, [account, periodStart],
  );
  // No weekly report yet: the per-bot split comes from the daily reports, marked as such.
  let bots = week.map((w) => ({ ...name(w.name), share_pct: w.share }));
  let botsSource = "week";
  if (!bots.length && daily.length) {
    const sum = new Map<string, number>();
    for (const d of daily) sum.set(d.name, (sum.get(d.name) ?? 0) + d.share);
    bots = [...sum.entries()].sort((a, b) => b[1] - a[1]).map(([n, v]) => ({ ...name(n), share_pct: Math.round(v * 10) / 10 }));
    botsSource = "days";
  }
  const days = new Map<string, { day: string; total: number; bots: { bot_id: string; share_pct: number }[] }>();
  for (const d of daily) {
    const e = days.get(d.day) ?? { day: d.day, total: 0, bots: [] };
    e.total += d.share; e.bots.push({ bot_id: d.name.split("@")[0], share_pct: d.share });
    days.set(d.day, e);
  }
  const [t] = latest.ticket ? await hub.db.query<{ url: string | null }>(`SELECT url FROM tickets WHERE identifier = $1`, [latest.ticket]) : [];
  return {
    weekly_used_pct: latest.weekly_used_pct, period_start: periodStart, resets_at: latest.resets_at,
    on_demand_usd: latest.on_demand_usd, on_demand_resets_at: latest.on_demand_resets_at,
    as_of: latest.reported_at, stale: Date.now() - new Date(latest.reported_at).getTime() > 6 * 3600e3,
    source: latest.ticket ? { ticket: latest.ticket, url: t?.url ? t.url + (latest.comment_id ? "#comment-" + String(latest.comment_id).slice(0, 8) : "") : null } : null,
    // Reports on another scale (share of all usage instead of points of the weekly limit) can't add up to more than
    // the account's own figure: hide them rather than show wrong numbers.
    ...(() => {
      const limit = latest.weekly_used_pct;
      const sumBots = bots.reduce((x, b) => x + b.share_pct, 0);
      const dayList = [...days.values()];
      const badBots = limit != null && sumBots > limit + 1;
      // A single day can't use more than the whole week's total: such days were reported on the old scale.
      const oldScale = limit != null ? dayList.filter((d) => d.total > limit + 1) : [];
      const goodDays = dayList.filter((d) => !oldScale.includes(d));
      return {
        bots: badBots ? [] : bots, bots_source: botsSource, days: goodDays,
        bots_note: badBots ? `The per-bot reports add up to more than the account's ${limit}%: they use another scale (share of all usage). Waiting for a report in the new format.` : null,
        days_note: oldScale.length ? `Hidden: ${oldScale.map((d) => d.day.slice(5)).join(", ")}, reported on another scale (share of all usage).` : null,
      };
    })(),
  };
}

/** The owner's decisions queue for Mission Control: open items, answered ones still being applied, recently closed. */
async function decisionsLive(hub: Hub, channels: { account: string; label: string }[], descriptions: Record<string, string>) {
  const who = (askedBy: string, account: string | null) => {
    const label = askedBy.split("@")[0];
    const grok = channels.find((c) => c.account === account)?.label ?? null;
    if (label === "claude-orchestrator" || askedBy === "claude") return { kind: "claude", name: "Claude", grok: null };
    if (label.startsWith("claude-")) return { kind: "claude", name: label, grok: null };
    return { kind: "grok", name: ORCHESTRATOR_LABEL.test(label) ? `${grok ?? "Grok"} orchestrator` : displayName(label, descriptions), grok };
  };
  const shape = (d: Awaited<ReturnType<typeof listDecisions>>[number]) => ({ ...d, who: who(d.asked_by, d.account), ticket_url: issueUrl(d.ticket) });
  const [open, decided, closed, needs] = await Promise.all([
    listDecisions(hub, { status: ["open"], limit: 100 }),
    listDecisions(hub, { status: ["decided"], limit: 50 }),
    listDecisions(hub, { status: ["done", "dismissed"], limit: 20, sinceHours: 48 }),
    needsHumanTickets(hub, hub.myAccounts),
  ]);
  return { open: open.map(shape), decided: decided.map(shape), closed: closed.map(shape), needs_human: needs.map((t: any) => ({ ...t, url: t.url || issueUrl(t.identifier) })) };
}

/**
 * Account 2's bots got their own labels (<prefix>2-*); their older history sits under the account-1-style
 * name on the same account (<prefix>-founders@<account-2>). Fold only on Grok2: one card per bot,
 * newest activity, claims and today's numbers summed.
 */
export function foldLegacyGrokBots<B extends { name: string; label: string; display: string; kind: string; account: string | null; state: string; last: { ts: Date | string } | null; items_today: number; share_today: number | null; open_claims: number }>(
  bots: B[], descriptions: Record<string, string>, accounts: readonly string[] = [],
): B[] {
  // MY_ACCOUNTS defines Grok1/Grok2. Even a checkpoint can come from the wrong account
  // (e.g. Claude commenting on a Grok2 ticket). Infer from activity only on unconfigured hubs.
  const is2 = (b: B) => b.kind === "grok" && b.label.startsWith(`${BOT_PREFIX}2-`);
  const secondAccounts = new Set<string | null>();
  if (accounts[1]) secondAccounts.add(accounts[1]);
  if (!accounts.length) {
    for (const b of bots) if (is2(b) && b.last) secondAccounts.add(b.account);
  }
  const out = new Map<string, B>();
  const rank = (s: string) => ["working", "finished", "recent", "paused", "throttled", "account_paused", "idle"].indexOf(s);
  for (const b of bots) {
    if (is2(b) && !secondAccounts.has(b.account)) continue; // ghost card on the wrong account
    const legacy = b.kind === "grok" && secondAccounts.has(b.account) && b.label.startsWith(`${BOT_PREFIX}-`);
    const label = legacy ? `${BOT_PREFIX}2-` + b.label.slice(BOT_PREFIX.length + 1) : b.label;
    const key = `${label}@${b.account ?? ""}`;
    const cur: B = legacy ? { ...b, label, name: b.name.replace(b.label, label), display: displayName(label, descriptions) } : b;
    const prev = out.get(key);
    if (!prev) { out.set(key, cur); continue; }
    const t = (x: B) => (x.last ? new Date(x.last.ts).getTime() : 0);
    const newest = t(cur) > t(prev) ? cur : prev;
    const canonical = legacy ? prev : cur; // keep the <prefix>2-* name and status
    out.set(key, {
      ...canonical, last: newest.last,
      state: canonical.state === "paused" || canonical.state === "throttled" ? canonical.state : rank(cur.state) < rank(prev.state) ? cur.state : prev.state,
      items_today: prev.items_today + cur.items_today,
      share_today: prev.share_today == null && cur.share_today == null ? null : (prev.share_today ?? 0) + (cur.share_today ?? 0),
      open_claims: prev.open_claims + cur.open_claims,
    });
  }
  return [...out.values()];
}
