/**
 * Combined on-demand budget for the owner's Grok accounts: one limit for both accounts together
 * (e.g. $1,000 = 500+500 or 700+300), per billing cycle. Source: the on_demand_usd each Grok orchestrator reports.
 * - at WARN_PCT of the limit: alert + a note to the owner in the hub chat;
 * - at STOP_PCT: automatic stop — every grok-owner-* bot on both accounts is paused (pause directive on its ticket),
 *   both Grok orchestrators get a STOP message in the chat, and the owner is told. It stays stopped until the owner resumes
 *   (Mission Control button) or a new billing cycle starts.
 * Stale data is a risk too: while an account is on on-demand (weekly quota at 100%) and its last report is older than
 * STALE_H hours, the owner gets a warning.
 */
import type { Hub } from "./hub.js";
import type { Chat } from "../chat/chat.js";
import { OWNER, OWNER_NAME, BOT_PREFIX, WORKER_SQL_REGEX } from "./owner.js";

export interface OnDemandSettings { limit_usd: number; warn_pct: number; stop_pct: number }
export interface OnDemandState {
  settings: OnDemandSettings;
  cycle: string | null;              // billing-cycle reset date (YYYY-MM-DD) shared by the accounts
  total_usd: number;
  per_account: { account: string; usd: number | null; weekly_used_pct: number | null; as_of: string | null; on_demand_active: boolean }[];
  level: "ok" | "warn" | "stopped";
  stopped_at: string | null;
  stale_accounts: string[];
}

const KEY_SETTINGS = "ondemand:settings";
const STALE_H = 2;

export async function getOnDemandSettings(hub: Hub, defaults: OnDemandSettings): Promise<OnDemandSettings> {
  const [r] = await hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [KEY_SETTINGS]);
  try { return { ...defaults, ...(r ? JSON.parse(r.value) : {}) }; } catch { return defaults; }
}

export async function setOnDemandSettings(hub: Hub, s: OnDemandSettings) {
  await hub.db.query(`INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [KEY_SETTINGS, JSON.stringify(s)]);
}

const flagKey = (kind: string, cycle: string | null) => `ondemand:${kind}:${cycle ?? "current"}`;
async function getFlag(hub: Hub, key: string) {
  const [r] = await hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [key]);
  return r?.value ?? null;
}
async function setFlag(hub: Hub, key: string, value: string | null) {
  if (value == null) await hub.db.query(`DELETE FROM kv WHERE key = $1`, [key]);
  else await hub.db.query(`INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, value]);
}

/** Current combined spend and level (no side effects). */
export async function onDemandState(hub: Hub, defaults: OnDemandSettings): Promise<OnDemandState> {
  const settings = await getOnDemandSettings(hub, defaults);
  const acc = await hub.accountUsage();
  const cycles = acc.map((a) => (a.on_demand_resets_at ? new Date(a.on_demand_resets_at).toISOString().slice(0, 10) : null)).filter(Boolean) as string[];
  const cycle = cycles.sort()[0] ?? null;
  const per = acc.map((a) => ({
    account: a.account, usd: a.on_demand_usd, weekly_used_pct: a.weekly_used_pct,
    as_of: a.reported_at ? new Date(a.reported_at).toISOString() : null,
    on_demand_active: (a.weekly_used_pct ?? 0) >= 100,
  }));
  const total = Math.round(per.reduce((s, a) => s + (a.usd ?? 0), 0) * 100) / 100;
  const stoppedAt = await getFlag(hub, flagKey("stopped", cycle));
  const level = stoppedAt ? "stopped" : total >= settings.limit_usd * settings.warn_pct / 100 ? "warn" : "ok";
  const stale = per.filter((a) => a.on_demand_active && (!a.as_of || Date.now() - Date.parse(a.as_of) > STALE_H * 3600e3)).map((a) => a.account);
  return { settings, cycle, total_usd: total, per_account: per, level, stopped_at: stoppedAt, stale_accounts: stale };
}

/** Grok bots to stop: the owner's workers on both accounts (grok-owner-* on account 1, grok-owner2-* on account 2;
 *  not the orchestrators grok-owner / grok-owner2). */
async function ownerBots(hub: Hub, accounts: string[]) {
  return hub.db.query<{ id: number; name: string; status: string }>(
    `SELECT id, name, status FROM agents WHERE name ~ $2 AND lower(coalesce(account,'')) = ANY($1)`, [accounts, WORKER_SQL_REGEX],
  );
}

/** Run the check; acts at most once per level per billing cycle. Returns the state after acting. */
export async function checkOnDemand(hub: Hub, chat: Chat | undefined, defaults: OnDemandSettings, accounts: string[]): Promise<OnDemandState> {
  const st = await onDemandState(hub, defaults);
  const { limit_usd, warn_pct, stop_pct } = st.settings;
  const money = (v: number) => `$${v.toFixed(2)}`;
  const split = st.per_account.map((a) => `${a.account.split("@")[0]} ${a.usd == null ? "n/a" : money(a.usd)}`).join(", ");

  if (!st.stopped_at && st.total_usd >= limit_usd * stop_pct / 100) {
    const at = new Date().toISOString();
    await setFlag(hub, flagKey("stopped", st.cycle), at);
    const bots = await ownerBots(hub, accounts);
    for (const b of bots) {
      if (b.status !== "paused") {
        await hub.updateAgent(b.id, { status: "paused" });
        await hub.issueDirective({ from: null, toAgentId: b.id, ticket: await hub.currentTicketOf(b.id), kind: "pause",
          text: `BUDGET STOP: on-demand spend ${money(st.total_usd)} of the ${money(limit_usd)} limit (both accounts). Post a checkpoint now and stop. Don't start anything until ${OWNER_NAME} resumes.` });
      }
    }
    await hub.addEvent({ agentId: null, type: "alert", source: "system", body: `On-demand budget STOP: ${money(st.total_usd)} of ${money(limit_usd)} (${split}). All ${BOT_PREFIX} / ${BOT_PREFIX}2 bots paused.` });
    await chat?.post({ author: "claude", kind: "claude", recipients: await chat.resolveRecipients(["grok1", "grok2"]),
      text: `BUDGET STOP (automatic, ${OWNER_NAME}'s on-demand limit): combined on-demand spend is ${money(st.total_usd)} of ${money(limit_usd)} (${split}).\nAction needed: stop every bot of your account now (checkpoint, release claims), start nothing new, and don't run routines that spend quota until ${OWNER_NAME} says go.` });
    await chat?.post({ author: "claude", kind: "claude", recipients: [OWNER],
      text: `Stop automatico: la spesa on-demand ha raggiunto ${money(st.total_usd)} su ${money(limit_usd)} (${split}). Ho messo in pausa tutti i bot ${BOT_PREFIX} e ${BOT_PREFIX}2 dei due account e ho detto ai Grok di fermarsi. Per ripartire: pulsante "Resume bots" in Mission Control (o alza il limite).` });
    return { ...st, level: "stopped", stopped_at: at };
  }
  if (st.level === "warn" && !(await getFlag(hub, flagKey("warned", st.cycle)))) {
    await setFlag(hub, flagKey("warned", st.cycle), new Date().toISOString());
    await hub.addEvent({ agentId: null, type: "alert", source: "system", body: `On-demand budget at ${money(st.total_usd)} of ${money(limit_usd)} (${split}); automatic stop at ${stop_pct}%.` });
    await chat?.post({ author: "claude", kind: "claude", recipients: [OWNER],
      text: `Attenzione: la spesa on-demand è a ${money(st.total_usd)} su ${money(limit_usd)} (${split}). Lo stop automatico dei bot scatta a ${money(limit_usd * stop_pct / 100)}.` });
  }
  for (const acc of st.stale_accounts) {
    const k = `ondemand:stale:${acc}:${new Date().toISOString().slice(0, 13)}`;
    if (!(await getFlag(hub, k)) && !(await getFlag(hub, `ondemand:stale:${acc}:${new Date(Date.now() - 3600e3).toISOString().slice(0, 13)}`))) {
      await setFlag(hub, k, "1");
      await hub.addEvent({ agentId: null, type: "alert", source: "system",
        body: `${acc.split("@")[0]} is on on-demand (weekly quota 100%) but hasn't reported its spend for over ${STALE_H}h: the budget check can't see it.` });
    }
  }
  return st;
}

/** The owner's "Resume bots": clears the stop for this cycle and reactivates the bots that were paused by it. */
export async function resumeAfterStop(hub: Hub, chat: Chat | undefined, defaults: OnDemandSettings, accounts: string[]) {
  const st = await onDemandState(hub, defaults);
  await setFlag(hub, flagKey("stopped", st.cycle), null);
  const bots = await ownerBots(hub, accounts);
  for (const b of bots) {
    if (b.status === "paused") {
      await hub.updateAgent(b.id, { status: "active" });
      await hub.issueDirective({ from: null, toAgentId: b.id, ticket: await hub.currentTicketOf(b.id), kind: "resume", text: "Resumed by " + OWNER_NAME + " after the budget stop." });
    }
  }
  await chat?.post({ author: OWNER, kind: "system", text: `Bots resumed by ${OWNER_NAME} (on-demand ${"$" + st.total_usd.toFixed(2)} of ${"$" + st.settings.limit_usd.toFixed(2)}).` });
  return onDemandState(hub, defaults);
}
