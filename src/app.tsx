import { Hono } from "hono";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Hub } from "./core/hub.js";
import { LINEAR_BOT_KINDS, MEMORY_KINDS } from "./core/hub.js";
import { buildMcpServer } from "./mcp/server.js";
import { connectFolder } from "./core/connect.js";
import { missionHtml } from "./web/mission.js";
import { buildLive } from "./web/live.js";
import type { CursorBridge } from "./cursor/bridge.js";
import type { Chat } from "./chat/chat.js";
import type { ClaudeRunner } from "./chat/runner.js";
import { type Standby, isStandbyMode } from "./chat/standby.js";
import { isChatModel, isChatEffort } from "./chat/runner.js";
import { setClaudePaused, setGrokReplySettings } from "./chat/pause.js";
import type { LimitsProbe } from "./usage/claude-limits.js";
import type { DeliveryChecker } from "./review/delivery-check.js";
import { onDemandState, setOnDemandSettings, resumeAfterStop, checkOnDemand, type OnDemandSettings } from "./core/ondemand.js";
import { Layout, fmt, fmtUsd, ago, BudgetBar } from "./web/layout.js";
import { listDecisions, decide, dismiss } from "./core/decisions.js";
import { qualityByWeek, weeklyTotals } from "./review/quality.js";
import { readFileSync } from "node:fs";
import { OWNER, OWNER_NAME } from "./core/owner.js";

export interface AppDeps {
  hub: Hub;
  baseUrl: string;
  chat?: Chat;
  runner?: ClaudeRunner;
  standby?: Standby;
  /** Claude plan limits (5-hour / weekly), refreshed while Mission Control is open. */
  limits?: LimitsProbe;
  /** Opus 5.5 quality check when a bot posts DONE. */
  checker?: DeliveryChecker;
  /** Combined on-demand budget of the Grok accounts. */
  onDemand?: { defaults: OnDemandSettings; accounts: string[] };
  linearStatus?: () => { enabled: boolean; lastRun: { at: Date; issues: number; applied: number; error?: string } | null };
  syncNow?: () => Promise<void>;
  /** Clean stop (backup + close the database), requested by scripts\stop-hub.ps1. */
  shutdown?: () => void;
  /** Cursor Cloud Agents bridge (Neon, Grok 4.7): pools, calibration. */
  cursor?: CursorBridge;
}

const LOCAL_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export function createApp(deps: AppDeps) {
  const { hub } = deps;
  const app = new Hono();

  // Browser tab icon: the same Agents Hub icon as the desktop shortcut.
  let favicon: Buffer | null = null;
  try { favicon = readFileSync(new URL("../assets/agents-hub.ico", import.meta.url)); } catch { /* no icon file */ }
  app.get("/favicon.ico", (c) => favicon
    ? c.body(new Uint8Array(favicon), 200, { "content-type": "image/x-icon", "cache-control": "public, max-age=86400" })
    : c.notFound());
  // PNG version under a versioned URL: browsers that cached "no icon" for /favicon.ico fetch this one.
  let faviconPng: Buffer | null = null;
  try { faviconPng = readFileSync(new URL("../assets/agents-hub.png", import.meta.url)); } catch { /* no icon file */ }
  app.get("/favicon.png", (c) => faviconPng
    ? c.body(new Uint8Array(faviconPng), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400" })
    : c.notFound());

  // Local-only: refuse anything not addressed to this machine (also blocks DNS-rebinding from web pages).
  app.use("*", async (c, next) => {
    const host = c.req.header("host") || new URL(c.req.url).host;
    if (!LOCAL_HOSTS.test(host)) return c.text("Agents Hub only serves localhost.", 403);
    if (c.req.method === "POST" && !c.req.path.startsWith("/mcp")) {
      const origin = c.req.header("origin");
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return c.text("Cross-origin form refused.", 403);
    }
    await next();
  });

  // ───────────── MCP endpoint (one stateless server per request, bound to the caller's agent) ─────────────
  app.all("/mcp", async (c) => {
    const auth = c.req.header("authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim() || c.req.query("token") || "";
    const agent = token ? await hub.agentByToken(token) : null;
    if (!agent) {
      return c.json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: pass the agent token as 'Authorization: Bearer <token>'." }, id: null }, 401);
    }
    const server = buildMcpServer(hub, agent, { baseUrl: deps.baseUrl, chat: deps.chat });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });

  app.get("/healthz", (c) => c.json({ ok: true }));

  // Clean shutdown for scripts\stop-hub.ps1 (custom header: browsers can't send it cross-origin).
  app.post("/api/shutdown", (c) => {
    if (c.req.header("x-agents-hub") !== "cli") return c.json({ error: "CLI only" }, 403);
    if (!deps.shutdown) return c.json({ error: "not available" }, 400);
    deps.shutdown();
    return c.json({ ok: true, stopping: true });
  });

  // ───────────── Mission Control (live page + its JSON API) ─────────────
  app.get("/", (c) => c.html(missionHtml));
  app.get("/api/live", async (c) => {
    void deps.limits?.maybeRefresh(); // background; the page shows the stored value meanwhile
    return c.json(await buildLive(hub, deps.chat, deps.runner, deps.limits, deps.checker, deps.onDemand, deps.cursor, deps.standby));
  });
  app.post("/api/claude/limits", async (c) => c.json({ limits: (await deps.limits?.maybeRefresh(true)) ?? null, error: deps.limits?.lastError ?? null }));

  app.post("/api/chat", async (c) => {
    if (!deps.chat) return c.json({ error: "chat not enabled" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const text = String(body?.text ?? "").trim();
    if (!text) return c.json({ error: "empty message" }, 400);
    if (text.length > 6000) return c.json({ error: "message too long" }, 400);
    try {
      const recipients = await deps.chat.resolveRecipients(Array.isArray(body.to) ? body.to.map(String) : []);
      if (body.model != null && !isChatModel(body.model)) return c.json({ error: `unknown model ${body.model}` }, 400);
      if (body.effort != null && !isChatEffort(body.effort)) return c.json({ error: `unknown effort ${body.effort}` }, 400);
      const meta: Record<string, unknown> = {};
      if (body.model) meta.model = body.model;
      if (body.effort) meta.effort = body.effort;
      const m = await deps.chat.post({ author: OWNER, kind: "human", text, recipients, source: "hub", meta });
      return c.json({ id: m?.id, deliveries: m?.deliveries });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // Decisions queue: the owner answers from Mission Control; the answer goes back to whoever asked.
  app.get("/api/decisions", async (c) => {
    const status = (c.req.query("status") ?? "open").split(",").filter(Boolean);
    return c.json({ decisions: await listDecisions(hub, { status }) });
  });
  app.post("/api/decisions/:id/decide", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const d = await decide(hub, deps.chat, Number(c.req.param("id")), String(body.option ?? ""), body.note ? String(body.note) : null, { notify: body.notify !== false });
      return c.json({ ok: true, decision: d });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.post("/api/decisions/:id/dismiss", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try { return c.json({ ok: true, decision: await dismiss(hub, deps.chat, Number(c.req.param("id")), body.note ? String(body.note) : null) }); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post("/api/ondemand", async (c) => {
    if (!deps.onDemand) return c.json({ error: "not configured" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const cur = (await onDemandState(hub, deps.onDemand.defaults)).settings;
    const n = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && v >= lo && v <= hi ? v : d);
    const s = { limit_usd: n(body.limit_usd, 1, 1e6, cur.limit_usd), warn_pct: n(body.warn_pct, 1, 100, cur.warn_pct), stop_pct: n(body.stop_pct, 1, 100, cur.stop_pct) };
    if (s.warn_pct > s.stop_pct) s.warn_pct = s.stop_pct;
    await setOnDemandSettings(hub, s);
    await deps.chat?.post({ author: OWNER, kind: "system", text: `On-demand budget set to $${s.limit_usd} for both accounts (warning at ${s.warn_pct}%, automatic stop at ${s.stop_pct}%).` });
    return c.json(await checkOnDemand(hub, deps.chat, deps.onDemand.defaults, deps.onDemand.accounts));
  });

  app.post("/api/ondemand/resume", async (c) => {
    if (!deps.onDemand) return c.json({ error: "not configured" }, 400);
    return c.json(await resumeAfterStop(hub, deps.chat, deps.onDemand.defaults, deps.onDemand.accounts));
  });

  app.post("/api/claude/grok-reply", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const model = body?.model ?? null, effort = body?.effort ?? null;
    if (model != null && !isChatModel(model)) return c.json({ error: `unknown model ${model}` }, 400);
    if (effort != null && !isChatEffort(effort)) return c.json({ error: `unknown effort ${effort}` }, 400);
    await setGrokReplySettings(hub.db, { model, effort });
    return c.json({ ok: true, model, effort });
  });

  // Standby orchestrator mode: auto (only while Claude is out of usage) | on (always) | off.
  app.post("/api/claude/standby", async (c) => {
    if (!deps.standby) return c.json({ error: "no standby bot configured" }, 400);
    const body = await c.req.json().catch(() => ({}));
    if (!isStandbyMode(body?.mode)) return c.json({ error: "mode must be auto, on or off" }, 400);
    await deps.standby.setMode(body.mode);
    const label = (await deps.standby.label()) ?? "the standby bot";
    await deps.chat?.post({ author: OWNER, kind: "system", text: body.mode === "on"
      ? `${label} stands in for Claude from now on (switched on by ${OWNER_NAME}): messages for Claude go to ${label}.`
      : body.mode === "auto" ? `Standby on auto: ${label} answers for Claude only while Claude has no usage left.`
      : `Standby off: messages for Claude always go to Claude.` });
    return c.json({ ok: true, mode: body.mode });
  });

  app.post("/api/claude/pause", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const paused = body?.paused === true;
    await setClaudePaused(hub.db, paused);
    deps.runner?.setPaused(paused);
    await deps.chat?.post({ author: OWNER, kind: "system", text: paused
      ? `Claude paused: no automatic replies, scheduled review or checks until ${OWNER_NAME} resumes it.`
      : `Claude resumed: it answers ${OWNER_NAME} and the Groks again.` });
    return c.json({ ok: true, paused });
  });

  // The owner types the "% used" Cursor shows for a pool: the hub derives the pool size from the cost it sees.
  app.post("/api/cursor/calibrate", async (c) => {
    if (!deps.cursor) return c.json({ error: "Cursor not configured" }, 400);
    const b = await c.req.json().catch(() => ({}));
    const pool = b.pool === "cursor" ? "cursor" : b.pool === "other" ? "other" : null;
    const pct = Number(String(b.pct ?? "").replace(",", ".").replace("%", ""));
    if (!pool || !(pct > 0 && pct <= 100)) return c.json({ error: "pool (other|cursor) and pct (0-100) needed" }, 400);
    const size = await deps.cursor.calibrate(pool, pct);
    return size ? c.json({ ok: true, size_usd: size }) : c.json({ error: "No cost seen yet in this pool: calibrate after the bot has run." }, 400);
  });

  // Pause / resume a Linear-only bot from Mission Control (Dot GPT card): same effect as set_agent over MCP.
  app.post("/api/agents/:name/status", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const status = body.status === "paused" ? "paused" : body.status === "active" ? "active" : null;
    if (!status) return c.json({ error: "status must be paused or active" }, 400);
    const target = await hub.agentByName(decodeURIComponent(c.req.param("name")));
    if (!target) return c.json({ error: "unknown agent" }, 404);
    await hub.updateAgent(target.id, { status });
    await hub.addEvent({ agentId: null, type: "note", body: `${OWNER_NAME} ${status === "paused" ? "paused" : "resumed"} ${target.name} from Mission Control` });
    await hub.issueDirective({
      from: null, toAgentId: target.id, ticket: await hub.currentTicketOf(target.id), kind: status === "paused" ? "pause" : "resume",
      text: status === "paused" ? `Paused by ${OWNER_NAME}. Post a checkpoint and stop.` : `Resumed by ${OWNER_NAME}.`,
    });
    return c.json({ ok: true, status });
  });

  app.post("/api/chat/:id/send", async (c) => {
    if (!deps.chat) return c.json({ error: "chat not enabled" }, 400);
    const sent = await deps.chat.sendHeld(Number(c.req.param("id")));
    return c.json({ ok: true, sent });
  });

  app.post("/api/channels/:account", async (c) => {
    if (!deps.chat) return c.json({ error: "chat not enabled" }, 400);
    const body = await c.req.json().catch(() => ({}));
    const account = decodeURIComponent(c.req.param("account")).toLowerCase();
    const channels = await deps.chat.channels();
    const ch = channels.find((x) => x.account === account);
    if (!ch) return c.json({ error: "unknown account" }, 404);
    if (typeof body.ticket === "string") await deps.chat.setChannel({ account, label: ch.label, ticket: body.ticket });
    let flushed = 0;
    if (typeof body.deliver === "boolean") {
      flushed = await deps.chat.setDeliver(account, body.deliver);
      // Pausing a Cursor agent also stops its running run at the next safe step (the owner's stop wins).
      if (ch.transport === "cursor" && !body.deliver) await deps.cursor?.stopRunning(account).catch(() => null);
      await deps.chat.post({ author: OWNER, kind: "system", text: `${ch.label} ${body.deliver ? `resumed${flushed ? `: ${flushed} queued message(s) delivered` : ""}` : "paused: messages for it will wait in the queue"}.` });
    }
    return c.json({ ok: true, flushed });
  });

  // Used by `npm run connect` while the hub is running (the embedded DB allows one process).
  app.post("/api/connect", async (c) => {
    // A custom header forces a CORS preflight that the hub never answers, so web pages cannot call this.
    if (c.req.header("x-agents-hub") !== "cli") return c.json({ error: "CLI only" }, 403);
    const body = await c.req.json().catch(() => ({}));
    if (!body?.name || !body?.dir) return c.json({ error: "name and dir required" }, 400);
    try {
      return c.json(await connectFolder(hub, { name: String(body.name), role: body.role, dir: String(body.dir), baseUrl: deps.baseUrl }));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // ───────────── Overview ─────────────
  app.get("/overview", async (c) => {
    const scope = c.req.query("scope") === "all" ? "all" : "mine";
    const fs = await hub.fleetStatus(24, scope);
    const feed = await hub.feed({ limit: 40, scope });
    const tickets = await hub.activeTickets(24, scope);
    const linear = deps.linearStatus?.();
    const tokensToday = fs.agents.reduce((s: number, a: any) => s + a.tokens_today, 0);
    const costWindow = fs.agents.reduce((s: number, a: any) => s + (a.cost_window ?? 0), 0);
    const alerts = fs.agents.filter((a: any) => a.status !== "active" || a.stalled);
    const noUsage = fs.agents.filter((a: any) => a.usage_report_stale).map((a: any) => a.name as string);
    return c.html(
      <Layout title="Overview" path="/overview" refresh={60}>
        <h1>Overview <ScopeToggle scope={scope} path="/" accounts={hub.myAccounts} /></h1>
        <div class="grid">
          <div class="card"><div class="n">{fs.agents.filter((a: any) => a.last_event_at && Date.now() - new Date(a.last_event_at).getTime() < 6 * 3600e3).length}</div><div class="l">agents active (6h)</div></div>
          <div class="card"><div class="n">{tickets.length}</div><div class="l">tickets with activity (24h)</div></div>
          <div class="card"><div class="n">{fmt(tokensToday)}</div><div class="l">tokens today (UTC)</div></div>
          <div class="card"><div class="n">{fmtUsd(costWindow)}</div><div class="l">est. cost 24h (where known)</div></div>
          <div class="card"><div class="n">{fs.conflicts_window.length}</div><div class="l">claim conflicts (24h)</div></div>
          <div class="card"><div class="n">{fs.blocked_window.length}</div><div class="l">blocked (24h)</div></div>
        </div>
        {hub.myAccounts.length ? (<>
          <h2>Grok accounts</h2>
          <div class="grid">
            {hub.myAccounts.map((acc) => {
              const u = (fs.accounts as any[]).find((x) => x.account === acc);
              return (
                <div class="card">
                  <div class="l">{shortAccount(acc)}</div>
                  {u ? (<>
                    <div class="n">{u.weekly_used_pct != null ? `${u.weekly_used_pct}%` : "–"}</div>
                    <div class="l">weekly quota used{u.resets_at ? ` · resets ${new Date(u.resets_at).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}</div>
                    {u.on_demand_usd != null ? <div class="l">on-demand this cycle: <b>{fmtUsd(u.on_demand_usd)}</b></div> : null}
                    <div class="l">reported {ago(u.reported_at)}</div>
                  </>) : <div class="l">no account usage report yet</div>}
                </div>
              );
            })}
          </div>
        </>) : null}
        <p class="muted">
          Linear sync: {linear?.enabled ? (linear.lastRun ? `${ago(linear.lastRun.at)}, ${linear.lastRun.issues} issues, ${linear.lastRun.applied} new actions${linear.lastRun.error ? ` — error: ${linear.lastRun.error}` : ""}` : "starting…") : "off (set LINEAR_API_KEY in .env)"}
          {" · "}Last orchestrator review: {fs.last_review_at ? ago(fs.last_review_at) : "never"}
          {linear?.enabled ? <form method="post" action="/sync" style="display:inline;margin-left:8px"><button>Sync now</button></form> : null}
        </p>

        {alerts.length ? (<>
          <h2>Needs attention</h2>
          <table><tr><th>Agent</th><th>Issue</th></tr>
            {alerts.map((a: any) => (
              <tr><td>{a.name}</td><td>
                {a.status !== "active" ? <span class={`chip s-${a.status}`}>{a.status}</span> : null}{" "}
                {a.stalled ? <span class="chip t-alert">stalled: holds {a.open_claims} claims, last activity {ago(a.last_event_at)}</span> : null}{" "}
              </td></tr>
            ))}
          </table>
        </>) : null}
        {noUsage.length ? <p class="muted">No usage report in 14h from {noUsage.length} Grok bot{noUsage.length > 1 ? "s" : ""} (they need the hub usage block from grok-protocol.md): {noUsage.join(", ")}</p> : null}

        <h2>Agents</h2>
        <div class="wrap"><table>
          <tr><th>Agent</th><th>Status</th><th>Working on (24h)</th><th class="num">Usage today</th><th>Budget</th><th class="num">Cost / item</th><th class="num">Claims</th><th>Last seen</th></tr>
          {fs.agents.map((a: any) => (
            <tr>
              <td><b>{a.name}</b> <span class="muted">{a.kind}{a.role === "orchestrator" ? " · orchestrator" : ""}</span>
                {a.account ? <div class="muted">{shortAccount(a.account)}{a.on_multiple_accounts ? <span class="t-alert"> · seen on 2 accounts</span> : null}</div> : null}</td>
              <td><span class={`s-${a.status}`}>{a.status}</span>{a.open_directives ? <span class="chip">{a.open_directives} directives</span> : null}</td>
              <td>{(a.tickets_window as string[]).slice(0, 4).map((t) => <a class="chip" href={`/tickets/${t}`}>{t}</a>)}</td>
              <td class="num">{a.tokens_today ? fmt(a.tokens_today) : null}{a.share_pct_today != null ? <div>{a.share_pct_today}% <span class="muted">of week</span></div> : null}{!a.tokens_today && a.share_pct_today == null ? "–" : null}</td>
              <td><BudgetBar used={a.tokens_today} budget={a.daily_token_budget} /></td>
              <td class="num">{a.tokens_per_item != null ? fmt(a.tokens_per_item) : null}{a.share_pct_per_item != null ? <div>{a.share_pct_per_item}% <span class="muted">/ item</span></div> : null}{a.tokens_per_item == null && a.share_pct_per_item == null ? "–" : null}</td>
              <td class="num">{a.open_claims}</td>
              <td class="muted">{ago(a.last_event_at ?? a.last_seen_at)}</td>
            </tr>
          ))}
        </table></div>

        <h2>Live feed</h2>
        <Feed rows={feed} />
      </Layout>,
    );
  });

  app.post("/sync", async (c) => {
    await deps.syncNow?.();
    return c.redirect("/overview");
  });

  // ───────────── Tickets ─────────────
  app.get("/tickets", async (c) => {
    const scope = c.req.query("scope") === "all" ? "all" : "mine";
    const tickets = await hub.activeTickets(24 * 14, scope);
    return c.html(
      <Layout title="Tickets" path="/tickets">
        <h1>Tickets with agent activity (14 days) <ScopeToggle scope={scope} path="/tickets" accounts={hub.myAccounts} /></h1>
        <table><tr><th>Ticket</th><th>Title</th><th>Status</th><th>Agents</th><th class="num">Events</th><th>Last activity</th></tr>
          {tickets.map((t) => (
            <tr><td><a href={`/tickets/${t.ticket}`}>{t.ticket}</a></td><td>{t.title ?? <span class="muted">not synced</span>}</td>
              <td>{t.status ?? "–"}</td><td>{t.agents.map((a) => <span class="chip">{a}</span>)}</td>
              <td class="num">{t.events}</td><td class="muted">{ago(t.last_ts)}</td></tr>
          ))}
        </table>
      </Layout>,
    );
  });

  app.get("/tickets/:id", async (c) => {
    const id = c.req.param("id").toUpperCase();
    const [t, memory, feed, claims] = await Promise.all([hub.ticket(id), hub.recall(id), hub.feed({ ticket: id, limit: 200 }), hub.activeClaims({ ticket: id })]);
    return c.html(
      <Layout title={id} path="/tickets">
        <h1>{id} {t?.title ? `· ${t.title}` : ""}</h1>
        <p class="muted">{t ? <>{t.status} · {t.assignee ?? "unassigned"} · {(t.labels as string[]).map((l) => <span class="chip">{l}</span>)} · <a href={t.url} target="_blank">open in Linear</a></> : "Not synced from Linear yet."}</p>
        <h2>Shared memory</h2>
        <MemoryTable rows={memory} />
        <form class="inline" method="post" action="/memory" style="margin-top:8px">
          <input type="hidden" name="scope" value={id} />
          <select name="kind">{MEMORY_KINDS.map((k) => <option>{k}</option>)}</select>
          <input name="key" placeholder="key" required />
          <input name="value" placeholder="value" required style="flex:1;min-width:240px" />
          <button>Save</button>
        </form>
        <h2>Active claims ({claims.length})</h2>
        <ClaimsTable rows={claims} />
        <h2>Directive to agents on this ticket</h2>
        <form method="post" action="/directives">
          <input type="hidden" name="ticket" value={id} />
          <textarea name="text" placeholder="Instruction or correction (posted as a Linear comment on this ticket)" required />
          <div class="form inline"><input name="to_agent" placeholder="agent name (blank = everyone)" /><select name="kind"><option>instruction</option><option>correction</option></select><button>Send</button></div>
        </form>
        <h2>Activity</h2>
        <Feed rows={feed} hideTicket />
      </Layout>,
    );
  });

  // ───────────── Claims ─────────────
  app.get("/claims", async (c) => {
    const claims = await hub.activeClaims();
    const conflicts = await hub.feed({ types: ["conflict"], limit: 50 });
    return c.html(
      <Layout title="Claims" path="/claims" refresh={60}>
        <h1>Active claims ({claims.length})</h1>
        <ClaimsTable rows={claims} showTicket />
        <h2>Recent conflicts (overlaps prevented)</h2>
        <Feed rows={conflicts} />
      </Layout>,
    );
  });

  // ───────────── Usage ─────────────
  app.get("/usage", async (c) => {
    const days = Number(c.req.query("days") ?? 7);
    const [byAgent, byTicket, agents] = await Promise.all([hub.usageByAgent(days), hub.usageByTicket(days), hub.listAgents()]);
    const dayList = [...new Set(byAgent.map((r) => r.day))].sort().reverse();
    const names = [...new Set(byAgent.map((r) => r.agent ?? `unmapped: ${r.external_actor}`))];
    const cell = (name: string, day: string) => byAgent.filter((r) => (r.agent ?? `unmapped: ${r.external_actor}`) === name && r.day === day).reduce((s, r) => s + r.total, 0);
    const max = Math.max(1, ...names.flatMap((n) => dayList.map((d) => cell(n, d))));
    const totals = names.map((n) => ({
      n, total: byAgent.filter((r) => (r.agent ?? `unmapped: ${r.external_actor}`) === n).reduce((s, r) => s + r.total, 0),
      cost: byAgent.filter((r) => (r.agent ?? `unmapped: ${r.external_actor}`) === n).reduce((s, r) => s + (r.cost ?? 0), 0),
      items: byAgent.filter((r) => (r.agent ?? `unmapped: ${r.external_actor}`) === n).reduce((s, r) => s + (r.items ?? 0), 0),
    })).sort((a, b) => b.total - a.total);
    return c.html(
      <Layout title="Usage" path="/usage">
        <h1>Usage — last {days} days</h1>
        <p class="muted">Sources: Grok self-reports (Linear hub blocks or MCP), local Claude Code transcripts (exact, cost is an API-price estimate). Tokens include cache reads.
          {" "}<a href="?days=1">1d</a> · <a href="?days=7">7d</a> · <a href="?days=30">30d</a></p>
        <h2>Per agent</h2>
        <table><tr><th>Agent</th><th class="num">Tokens</th><th class="num">Est. cost</th><th class="num">Items reported</th><th class="num">Tokens / item</th></tr>
          {totals.map((t) => <tr><td>{t.n}</td><td class="num">{fmt(t.total)}</td><td class="num">{t.cost ? fmtUsd(t.cost) : "–"}</td><td class="num">{t.items || "–"}</td><td class="num">{t.items ? fmt(t.total / t.items) : "–"}</td></tr>)}
        </table>
        <h2>Per day</h2>
        <div class="wrap"><table><tr><th>Agent</th>{dayList.map((d) => <th>{d.slice(5)}</th>)}</tr>
          {names.map((n) => (
            <tr><td>{n}</td>{dayList.map((d) => { const v = cell(n, d); return <td style="min-width:90px">{v ? <><div class="bar"><i style={`width:${(100 * v) / max}%`} /></div><span class="muted">{fmt(v)}</span></> : <span class="muted">–</span>}</td>; })}</tr>
          ))}
        </table></div>
        <h2>Grok bots — share of the weekly quota</h2>
        <p class="muted">The Grok usage view gives percentages, not tokens: each cell is the % of the account's weekly quota the bot used that day.</p>
        {(() => {
          const shareRows = byAgent.filter((r) => r.share != null && r.agent);
          if (!shareRows.length) return <p class="muted">No share reports yet (the account orchestrators post them twice a day).</p>;
          const bots = [...new Set(shareRows.map((r) => r.agent!))];
          const days = [...new Set(shareRows.map((r) => r.day))].sort().reverse();
          return (
            <div class="wrap"><table><tr><th>Bot</th>{days.map((d) => <th class="num">{d.slice(5)}</th>)}<th class="num">Total</th><th class="num">Items</th><th class="num">% / item</th></tr>
              {bots.map((b) => {
                const rows = byAgent.filter((r) => r.agent === b);
                const tot = rows.reduce((s, r) => s + (r.share ?? 0), 0);
                const items = rows.reduce((s, r) => s + (r.items ?? 0), 0);
                return <tr><td>{b}</td>{days.map((d) => { const v = rows.find((r) => r.day === d)?.share; return <td class="num">{v != null ? `${v}%` : "–"}</td>; })}
                  <td class="num">{Math.round(tot * 10) / 10}%</td><td class="num">{items || "–"}</td><td class="num">{items ? `${Math.round((1000 * tot) / items) / 1000}%` : "–"}</td></tr>;
              })}
            </table></div>
          );
        })()}
        <h2>Per ticket</h2>
        <table><tr><th>Ticket</th><th>Agents</th><th class="num">Tokens</th><th class="num">Items</th><th class="num">Tokens / item</th></tr>
          {byTicket.map((t) => <tr><td><a href={`/tickets/${t.ticket}`}>{t.ticket}</a></td><td>{t.agents.map((a) => <span class="chip">{a}</span>)}</td><td class="num">{fmt(t.total)}</td><td class="num">{t.items ?? "–"}</td><td class="num">{t.items ? fmt(t.total / t.items) : "–"}</td></tr>)}
        </table>
        <h2>Daily budgets</h2>
        <form class="inline" method="post" action="/agents/budget">
          <select name="agent">{agents.map((a) => <option>{a.name}</option>)}</select>
          <input name="daily_token_budget" type="number" min="0" step="100000" placeholder="tokens per day (0 = none)" required />
          <button>Set budget</button>
        </form>
      </Layout>,
    );
  });

  // ───────────── Directives ─────────────
  app.get("/directives", async (c) => {
    const rows = await hub.listDirectives(200);
    return c.html(
      <Layout title="Directives" path="/directives">
        <h1>Directives</h1>
        <table><tr><th>#</th><th>When</th><th>From → to</th><th>Ticket</th><th>Kind</th><th>Text</th><th>Status</th></tr>
          {rows.map((d: any) => (
            <tr><td>{d.id}</td><td class="muted">{ago(d.created_at)}</td><td>{d.from_agent ?? "hub"} → {d.to_agent ?? "everyone"}</td>
              <td>{d.ticket ? <a href={`/tickets/${d.ticket}`}>{d.ticket}</a> : "–"}</td><td>{d.kind}</td><td class="body">{d.text}</td>
              <td>{d.status}{d.acked_at ? <span class="muted"> {ago(d.acked_at)}</span> : null}
                {d.status === "open" ? <div class={d.delivery === "held" ? "t-alert" : "muted"}>{d.delivery === "held" ? "held: bot idle" : d.delivery === "hub" ? "via hub" : "posted"}</div> : null}</td></tr>
          ))}
        </table>
      </Layout>,
    );
  });

  app.post("/directives", async (c) => {
    const f = await c.req.parseBody();
    const to = String(f.to_agent ?? "").trim();
    const target = to ? await hub.agentByName(to) : null;
    if (to && !target) return c.text(`Unknown agent ${to}`, 400);
    const ticket = String(f.ticket ?? "").trim() || null;
    await hub.issueDirective({ from: null, toAgentId: target?.id ?? null, ticket, text: String(f.text), kind: String(f.kind || "instruction") });
    return c.redirect(ticket ? `/tickets/${ticket}` : "/directives");
  });

  // ───────────── Reviews ─────────────
  app.get("/quality", async (c) => {
    const rows = await qualityByWeek(hub, 8);
    const totals = weeklyTotals(rows);
    const pct = (n: number) => `${n}%`;
    const catList = (cats: Record<string, number>) => Object.entries(cats).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ×${v}`).join(", ");
    return c.html(
      <Layout title="Quality" path="/quality">
        <h1>Quality trend</h1>
        <p class="muted">From the orchestrator's review samples, checked in production Dealroom. Error rate = minor issues + wrong over sampled items. Categories show which mistakes recur; a category that keeps coming back means its Trap or rule isn't working.</p>
        {totals.length === 0 ? <p class="muted">No sampled reviews yet.</p> : <>
          <h2>Fleet, per week</h2>
          <table><tr><th>Week of</th><th>Samples</th><th>Correct</th><th>Minor</th><th>Wrong</th><th>Fixed by Claude</th><th>Error rate</th><th>Recurring categories</th></tr>
            {totals.map((t) => <tr><td>{t.week}</td><td>{t.samples}</td><td>{t.correct}</td><td>{t.minor}</td><td class={t.wrong ? "t-alert" : ""}>{t.wrong}</td><td>{t.fixed}</td>
              <td class={t.error_rate >= 20 ? "t-alert" : t.error_rate <= 5 ? "t-done" : ""}>{pct(t.error_rate)}</td><td>{catList(t.categories) || "—"}</td></tr>)}
          </table>
          <h2>Per bot</h2>
          <table><tr><th>Week of</th><th>Bot</th><th>Samples</th><th>Correct</th><th>Minor</th><th>Wrong</th><th>Error rate</th><th>Categories</th></tr>
            {rows.map((r) => <tr><td>{r.week}</td><td>{r.agent}</td><td>{r.samples}</td><td>{r.correct}</td><td>{r.minor}</td><td class={r.wrong ? "t-alert" : ""}>{r.wrong}</td>
              <td class={r.error_rate >= 20 ? "t-alert" : r.error_rate <= 5 ? "t-done" : ""}>{pct(r.error_rate)}</td><td>{catList(r.categories) || "—"}</td></tr>)}
          </table>
        </>}
      </Layout>,
    );
  });

  app.get("/reviews", async (c) => {
    const rows = await hub.listReviews(30);
    return c.html(
      <Layout title="Reviews" path="/reviews">
        <h1>Orchestrator reviews</h1>
        {rows.length === 0 ? <p class="muted">No review yet. The orchestrator records one at each scheduled run.</p> : null}
        {rows.map((r: any) => {
          const samples = r.samples as any[];
          const wrong = samples.filter((s) => s.verdict === "wrong").length;
          return (
            <div class="card" style="margin-bottom:12px">
              <b>Review #{r.id}</b> <span class="muted">{new Date(r.run_at).toLocaleString("en-GB")} · {r.agent ?? "?"} · {r.model ?? ""} · {fmt(r.tokens_used)} tokens</span>
              <p class="body">{r.summary}</p>
              {samples.length ? <p>Quality sample: {samples.length - wrong}/{samples.length} correct{wrong ? <span class="t-alert"> · {wrong} wrong</span> : null}</p> : null}
              {(r.actions as any[]).length ? <><b>Actions</b><ul>{(r.actions as any[]).map((a) => <li><span class="chip">{a.type}</span> {a.target}: {a.detail}</li>)}</ul></> : null}
              {(r.flagged as any[]).length ? <><b>Flagged to humans</b><ul>{(r.flagged as any[]).map((a) => <li>{a.target}: {a.reason}</li>)}</ul></> : null}
              {samples.length ? <details><summary>Samples</summary><table><tr><th>Agent</th><th>Ticket</th><th>Entity</th><th>Verdict</th><th>Note</th></tr>
                {samples.map((s) => <tr><td>{s.agent}</td><td>{s.ticket ?? ""}</td><td>{s.entity}</td><td class={s.verdict === "wrong" ? "t-alert" : s.verdict === "correct" ? "t-done" : ""}>{s.verdict}{s.fixed ? " (fixed)" : ""}</td><td>{s.note ?? ""}</td></tr>)}
              </table></details> : null}
            </div>
          );
        })}
      </Layout>,
    );
  });

  // ───────────── Memory ─────────────
  app.get("/memory", async (c) => {
    const global = await hub.recall("global", undefined, 200);
    return c.html(
      <Layout title="Memory" path="/memory">
        <h1>Global memory</h1>
        <p class="muted">Rules, traps and decisions every agent receives in its briefing. Ticket memory is on each ticket page.</p>
        <MemoryTable rows={global} />
        <form class="inline" method="post" action="/memory" style="margin-top:8px">
          <input type="hidden" name="scope" value="global" />
          <select name="kind">{MEMORY_KINDS.map((k) => <option>{k}</option>)}</select>
          <input name="key" placeholder="key" required />
          <input name="value" placeholder="value" required style="flex:1;min-width:240px" />
          <button>Save</button>
        </form>
      </Layout>,
    );
  });

  app.post("/memory", async (c) => {
    const f = await c.req.parseBody();
    const scope = String(f.scope);
    if (f.delete) await hub.forget(scope, String(f.key));
    else await hub.remember(null, scope, String(f.key), String(f.value), (String(f.kind || "note")) as any);
    return c.redirect(scope === "global" ? "/memory" : `/tickets/${scope}`);
  });

  // ───────────── Agents ─────────────
  app.get("/agents", async (c) => {
    const agents = await hub.listAgents();
    return c.html(
      <Layout title="Agents" path="/agents">
        <h1>Agents</h1>
        <table><tr><th>Name</th><th>Kind</th><th>Role</th><th>Account</th><th>MCP</th><th>Budget / day</th><th>Status</th><th>Usage ids</th><th></th></tr>
          {agents.map((a: any) => (
            <tr><td><b>{a.name}</b>{a.notes ? <div class="muted">{a.notes}</div> : null}</td><td>{a.kind}</td><td>{a.role}</td><td>{a.account ? shortAccount(a.account) : a.owner ?? "–"}{Object.keys(a.accounts_seen ?? {}).length > 1 ? <div class="muted">also: {Object.keys(a.accounts_seen).filter((x) => x !== a.account).map(shortAccount).join(", ")}</div> : null}</td>
              <td><TokenCell agent={a} /></td>
              <td class="num">{a.daily_token_budget ? fmt(a.daily_token_budget) : "–"}</td>
              <td class={`s-${a.status}`}>{a.status}</td>
              <td>{(a.external_ids as string[]).map((x) => <code>{x}</code>)}</td>
              <td>
                <form class="inline" method="post" action={`/agents/${a.id}/status`}>
                  <select name="status"><option selected={a.status === "active"}>active</option><option selected={a.status === "paused"}>paused</option></select>
                  <button>Set</button>
                </form>
                <form class="inline" method="post" action={`/agents/${a.id}/token`} style="margin-top:4px"><button>New MCP token</button></form>
              </td></tr>
          ))}
        </table>
        <h2>Register an agent</h2>
        <form class="inline" method="post" action="/agents">
          <input name="name" placeholder="name, e.g. claude-founders-1" required />
          <select name="role"><option>worker</option><option>orchestrator</option></select>
          <input name="owner" placeholder="owner" />
          <input name="daily_token_budget" type="number" min="0" placeholder="daily token budget" />
          <button>Create + MCP token</button>
        </form>
        <h2>Map Claude Code usage to an agent</h2>
        <p class="muted">Local Claude Code usage goes to <code>claude-code-local</code> unless a project folder is linked to an agent (folder names as in <code>~/.claude/projects</code>).</p>
        <form class="inline" method="post" action="/agents/link">
          <select name="agent">{agents.map((a) => <option>{a.name}</option>)}</select>
          <input name="external_id" placeholder="claude-code:project:C--Users-me-projects-…" required style="min-width:360px" />
          <button>Link</button>
        </form>
        <p class="muted">Grok bots are registered automatically the first time they post a CLAIM/CHECKPOINT/DONE or a <code>```hub</code> block on Linear.</p>
      </Layout>,
    );
  });

  const showToken = (c: any, name: string, token: string) => c.html(
    <Layout title="Token" path="/agents">
      <div class="notice">
        <h1>MCP token for {name}</h1>
        <p>Shown once. Store it now; generate a new one from the Agents page if lost.</p>
        <pre>{token}</pre>
        <p>Claude Code (run in a terminal):</p>
        <pre>{`claude mcp add --transport http agents-hub ${deps.baseUrl}/mcp --header "Authorization: Bearer ${token}"`}</pre>
        <p>Any other MCP client: URL <code>{deps.baseUrl}/mcp</code>, header <code>Authorization: Bearer &lt;token&gt;</code>.</p>
        <a href="/agents">Back to agents</a>
      </div>
    </Layout>,
  );

  app.post("/agents", async (c) => {
    const f = await c.req.parseBody();
    const { agent, token } = await hub.createAgent({
      name: String(f.name), role: f.role === "orchestrator" ? "orchestrator" : "worker", owner: String(f.owner || "") || undefined,
      daily_token_budget: f.daily_token_budget ? Number(f.daily_token_budget) : undefined,
    });
    // "<Bot ID>@<account local part>" (e.g. a new Grok bot not yet seen on Linear): bind it to that account now,
    // so its card shows before its first comment. A later comment from Linear still wins.
    const local = agent.name.includes("@") ? agent.name.split("@").pop()!.toLowerCase() : null;
    const email = local ? hub.myAccounts.find((a) => a.split("@")[0].toLowerCase() === local) : undefined;
    if (email) await hub.noteAccount(agent.name, email, new Date(0).toISOString());
    return showToken(c, agent.name, token!);
  });

  app.post("/agents/:id/token", async (c) => {
    const agent = await hub.agentById(Number(c.req.param("id")));
    if (!agent) return c.text("not found", 404);
    return showToken(c, agent.name, await hub.rotateToken(agent.id));
  });

  app.post("/agents/:id/status", async (c) => {
    const f = await c.req.parseBody();
    const id = Number(c.req.param("id"));
    const status = f.status === "paused" ? "paused" : "active";
    await hub.updateAgent(id, { status });
    await hub.issueDirective({ from: null, toAgentId: id, ticket: await hub.currentTicketOf(id), kind: status === "paused" ? "pause" : "resume",
      text: status === "paused" ? "Paused from the dashboard. Post a checkpoint and stop." : "Resumed from the dashboard." });
    return c.redirect("/agents");
  });

  app.post("/agents/budget", async (c) => {
    const f = await c.req.parseBody();
    const agent = await hub.agentByName(String(f.agent));
    if (!agent) return c.text("not found", 404);
    await hub.updateAgent(agent.id, { daily_token_budget: Number(f.daily_token_budget) || 0 });
    await hub.enforceBudget(agent.id);
    return c.redirect("/usage");
  });

  app.post("/agents/link", async (c) => {
    const f = await c.req.parseBody();
    const agent = await hub.agentByName(String(f.agent));
    if (!agent) return c.text("not found", 404);
    await hub.linkExternalId(agent.id, String(f.external_id).trim());
    return c.redirect("/agents");
  });

  return app;
}

// ───────────── shared components ─────────────

const shortAccount = (email: string) => email.split("@")[0];

function ScopeToggle(props: { scope: string; path: string; accounts: string[] }) {
  if (!props.accounts.length) return null;
  return (
    <span style="font-size:13px;font-weight:400;margin-left:10px">
      {props.scope === "mine"
        ? <><span class="chip">mine: {props.accounts.map(shortAccount).join(" + ")}</span> <a href={`${props.path}?scope=all`}>show whole fleet</a></>
        : <><span class="chip">whole fleet</span> <a href={props.path}>only mine</a></>}
    </span>
  );
}

function Feed(props: { rows: any[]; hideTicket?: boolean }) {
  if (!props.rows.length) return <p class="muted">Nothing yet.</p>;
  return (
    <div class="wrap"><table>
      <tr><th>When</th><th>Agent</th>{props.hideTicket ? null : <th>Ticket</th>}<th>Type</th><th>Details</th></tr>
      {props.rows.map((e) => (
        <tr>
          <td class="muted" title={new Date(e.ts).toISOString()}>{ago(e.ts)}</td>
          <td>{e.agent ?? <span class="muted">hub</span>}</td>
          {props.hideTicket ? null : <td>{e.ticket ? <a href={`/tickets/${e.ticket}`}>{e.ticket}</a> : ""}</td>}
          <td class={`t-${e.type}`}>{e.type}<div class="muted">{e.source}</div></td>
          <td><div class="body">{e.body}</div>{(e.entity_keys as string[]).length ? <div>{(e.entity_keys as string[]).slice(0, 8).map((k) => <code>{k}</code>)}{e.entity_keys.length > 8 ? ` +${e.entity_keys.length - 8}` : ""}</div> : null}</td>
        </tr>
      ))}
    </table></div>
  );
}

function ClaimsTable(props: { rows: any[]; showTicket?: boolean }) {
  if (!props.rows.length) return <p class="muted">No active claims.</p>;
  return (
    <table><tr><th>Entity</th><th>Agent</th>{props.showTicket ? <th>Ticket</th> : null}<th>Claimed</th><th>Expires</th><th>Note</th></tr>
      {props.rows.map((c) => (
        <tr><td><code>{c.entity_key}</code></td><td>{c.agent}</td>{props.showTicket ? <td>{c.ticket ? <a href={`/tickets/${c.ticket}`}>{c.ticket}</a> : "–"}</td> : null}
          <td class="muted">{ago(c.claimed_at)}</td><td class="muted">{new Date(c.expires_at).toLocaleTimeString("en-GB")}</td><td>{c.note ?? ""}</td></tr>
      ))}
    </table>
  );
}

function MemoryTable(props: { rows: any[] }) {
  if (!props.rows.length) return <p class="muted">Empty.</p>;
  return (
    <table><tr><th>Kind</th><th>Key</th><th>Value</th><th>By</th><th>Updated</th><th></th></tr>
      {props.rows.map((m) => (
        <tr><td><span class={`chip ${m.kind === "warning" ? "t-alert" : ""}`}>{m.kind}</span></td><td>{m.key}</td><td class="body">{m.value}</td>
          <td>{m.author ?? "human"}</td><td class="muted">{ago(m.updated_at)}</td>
          <td><form method="post" action="/memory"><input type="hidden" name="scope" value={m.scope} /><input type="hidden" name="key" value={m.key} /><input type="hidden" name="delete" value="1" /><button style="background:var(--bad)">Delete</button></form></td></tr>
      ))}
    </table>
  );
}

function TokenCell(props: { agent: any }) {
  const a = props.agent;
  return <span class="muted">{a.has_token ? "token set" : LINEAR_BOT_KINDS.has(a.kind) ? "via Linear" : "no token"}</span>;
}
