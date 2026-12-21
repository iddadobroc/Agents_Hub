import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isClaudePaused } from "../chat/pause.js";
import { z } from "zod";
import type { Agent, Hub } from "../core/hub.js";
import { MEMORY_KINDS } from "../core/hub.js";
import { connectFolder, WORKERS_ROOT } from "../core/connect.js";
import path from "node:path";
import type { Chat } from "../chat/chat.js";
import { fileDecision, listDecisions, closeDecision, getDecision } from "../core/decisions.js";
import { qualityByWeek, weeklyTotals } from "../review/quality.js";
import { OWNER, OWNER_NAME, BOT_PREFIX } from "../core/owner.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }], isError: true });

const ticketId = z.string().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/, "Linear identifier like BOT-123").describe("Linear issue identifier, e.g. BOT-123");
const entityKeys = z.array(z.string().min(3)).min(1).max(200)
  .describe('Entity keys "<system>:<type>:<id>", e.g. "crm:company:<id>", "repo:file:src/app.ts", "shop:product:<sku>". Lower-cased by the hub.');

export const HUB_INSTRUCTIONS = `Agents Hub: shared state for every AI agent (Claude, Grok, others) working on shared Linear tickets.
Protocol:
1. Before working on a ticket call get_briefing(ticket). Follow open directives first and ack them.
2. Before writing to an entity (a record, file, account...), claim it. If the claim returns a conflict, skip that entity: another agent owns it.
3. Every ~5 items post_update(type="checkpoint") (it also renews your claims). Post "done" with the entity keys you finished; "blocked" with why.
4. Save what others must know with remember(): kind "warning" for traps, "decision" for rulings, scope = ticket or "global".
5. Report usage with report_usage (today's totals so far) at least twice a day and at the end of a run.
6. Anything only ${OWNER_NAME} can decide goes to their decisions queue with ask_decision; anything only they (by hand) or the engineers can do goes there with ask_manual_action (never only in a chat or a comment).
Keep messages short: the hub is read by other agents with token budgets.`;

/** Build an MCP server bound to one authenticated agent (stateless: one per HTTP request). */
export function buildMcpServer(hub: Hub, agent: Agent, opts: { baseUrl?: string; chat?: Chat } = {}): McpServer {
  const server = new McpServer({ name: "agents-hub", version: "0.1.0" }, { instructions: HUB_INSTRUCTIONS });
  const isOrchestrator = agent.role === "orchestrator";
  const notice = () => (agent.status === "active" ? undefined
    : agent.status === "paused" ? "You are PAUSED by the orchestrator: stop work after posting a checkpoint."
    : "You are THROTTLED (daily token budget used): finish the current item, checkpoint, then stop until 00:00 UTC.");
  const withNotice = (data: Record<string, unknown>) => (notice() ? { status_notice: notice(), ...data } : data);

  server.registerTool("whoami", {
    description: "Your agent identity, status, daily token budget and tokens used today.",
    inputSchema: {},
  }, async () => ok(withNotice({
    name: agent.name, kind: agent.kind, role: agent.role, status: agent.status,
    daily_token_budget: agent.daily_token_budget, tokens_today: await hub.tokensToday(agent.id),
    ...(agent.role === "orchestrator" ? { claude_paused: await isClaudePaused(hub.db) } : {}),
  })));

  server.registerTool("get_briefing", {
    description: "Call first when starting or resuming a ticket: ticket info, shared memory (warnings first), open directives for you, other agents active, claims and recent activity.",
    inputSchema: { ticket: ticketId },
    annotations: { readOnlyHint: true },
  }, async ({ ticket }) => ok(withNotice(await hub.briefing(agent, ticket))));

  server.registerTool("claim", {
    description: "Lease entities before editing them so no other agent works on them at the same time. Returns granted keys and conflicts (key, holder, ticket, expiry). Skip conflicting entities.",
    inputSchema: {
      entity_keys: entityKeys,
      ticket: ticketId.optional(),
      ttl_minutes: z.number().int().min(5).max(1440).optional().describe("Lease length, default 120. Renewed by checkpoints/heartbeat."),
      note: z.string().max(300).optional(),
    },
  }, async ({ entity_keys, ticket, ttl_minutes, note }) => {
    if (agent.status === "paused") return fail("You are paused by the orchestrator; do not start new work.");
    return ok(withNotice(await hub.claim(agent, entity_keys, { ticket, ttlMinutes: ttl_minutes, note }) as any));
  });

  server.registerTool("release", {
    description: "Release your claims: specific entity keys, or all your claims (optionally only on one ticket).",
    inputSchema: { entity_keys: entityKeys.optional(), all: z.boolean().optional(), ticket: ticketId.optional() },
  }, async ({ entity_keys, all, ticket }) => {
    if (!entity_keys && !all) return fail("Pass entity_keys or all=true.");
    return ok({ released: await hub.release(agent, all ? "all" : entity_keys!, { ticket }) });
  });

  server.registerTool("check_claims", {
    description: "Who currently holds these entities (read-only).",
    inputSchema: { entity_keys: entityKeys },
    annotations: { readOnlyHint: true },
  }, async ({ entity_keys }) => ok({ claims: await hub.activeClaims({ entityKeys: entity_keys }) }));

  server.registerTool("heartbeat", {
    description: "Renew all your open claims and mark yourself alive. post_update does this automatically.",
    inputSchema: { ttl_minutes: z.number().int().min(5).max(1440).optional() },
  }, async ({ ttl_minutes }) => ok(withNotice({ renewed: await hub.heartbeat(agent, ttl_minutes) })));

  server.registerTool("post_update", {
    description: "Post progress to the shared feed. type: checkpoint (every ~5 items), done (finished entities; their claims are released), blocked (needs help; say why), note.",
    inputSchema: {
      ticket: ticketId,
      type: z.enum(["checkpoint", "done", "blocked", "note"]),
      body: z.string().min(1).max(2000),
      entity_keys: z.array(z.string()).max(200).optional(),
      items_done: z.number().int().min(0).optional().describe("Items completed since your previous update (for cost per item)."),
    },
  }, async ({ ticket, type, body, entity_keys, items_done }) => {
    const ev = await hub.addEvent({ agentId: agent.id, ticket, type, body, entityKeys: entity_keys, data: items_done != null ? { items_done } : undefined });
    let released: string[] = [];
    if (type === "done" && entity_keys?.length) released = await hub.release(agent, entity_keys, { ticket });
    const renewed = await hub.heartbeat(agent);
    const directives = await hub.openDirectives(agent, ticket);
    return ok(withNotice({ event_id: ev.id, released, claims_renewed: renewed, open_directives: directives }));
  });

  server.registerTool("remember", {
    description: "Write shared memory other agents will see in their briefing. scope: a ticket id or \"global\". kind: warning (trap to avoid), decision (ruling), need (missing input), finding, note.",
    inputSchema: {
      scope: z.string().min(3).describe('Ticket id (BOT-123) or "global"'),
      key: z.string().min(1).max(120),
      value: z.string().min(1).max(4000),
      kind: z.enum(MEMORY_KINDS).optional(),
    },
  }, async ({ scope, key, value, kind }) => {
    if (scope.toLowerCase() === "global" && !isOrchestrator && kind === "decision") {
      return fail("Only the orchestrator records global decisions. Use kind warning/finding, or scope the decision to your ticket.");
    }
    return ok(await hub.remember(agent, scope, key, value, kind));
  });

  server.registerTool("recall", {
    description: "Read shared memory for a ticket or \"global\", optionally filtered by a search string.",
    inputSchema: { scope: z.string().min(3), query: z.string().optional() },
    annotations: { readOnlyHint: true },
  }, async ({ scope, query }) => ok({ memory: await hub.recall(scope, query) }));

  server.registerTool("report_usage", {
    description: "Report token usage. Default mode daily_totals = your totals for today (UTC) so far; each report replaces the previous one for the day. Mode period = one run's usage between period_start and period_end.",
    inputSchema: {
      mode: z.enum(["daily_totals", "period"]).optional(),
      input_tokens: z.number().int().min(0).optional(),
      output_tokens: z.number().int().min(0).optional(),
      cache_read_tokens: z.number().int().min(0).optional(),
      cache_write_tokens: z.number().int().min(0).optional(),
      total_tokens: z.number().int().min(0).optional().describe("If you only know the total."),
      cost_usd: z.number().min(0).optional(),
      items_done: z.number().int().min(0).optional().describe("Items completed in the reported period."),
      ticket: ticketId.optional(),
      model: z.string().optional(),
      period_start: z.string().datetime({ offset: true }).optional(),
      period_end: z.string().datetime({ offset: true }).optional(),
    },
  }, async (a) => {
    const t = {
      input: a.input_tokens, output: a.output_tokens, cacheRead: a.cache_read_tokens, cacheWrite: a.cache_write_tokens,
      total: a.total_tokens, costUsd: a.cost_usd, itemsDone: a.items_done, ticket: a.ticket, model: a.model,
    };
    if ([t.input, t.output, t.cacheRead, t.cacheWrite, t.total].every((v) => v == null)) return fail("Pass at least one token count.");
    if (a.mode === "period") {
      if (!a.period_start || !a.period_end) return fail("period mode needs period_start and period_end.");
      await hub.recordUsage({ agentId: agent.id, periodStart: new Date(a.period_start), periodEnd: new Date(a.period_end), ...t, source: "self_report" });
    } else {
      await hub.recordDailyTotals(agent.id, t);
    }
    const fresh = await hub.agentById(agent.id);
    if (fresh) agent.status = fresh.status;
    return ok(withNotice({ recorded: true, tokens_today: await hub.tokensToday(agent.id), status: agent.status, daily_token_budget: agent.daily_token_budget }));
  });

  server.registerTool("get_directives", {
    description: "Open directives for you (instructions, corrections, budget notices). Ack each one after applying it.",
    inputSchema: { ticket: ticketId.optional() },
    annotations: { readOnlyHint: true },
  }, async ({ ticket }) => ok(withNotice({ directives: await hub.openDirectives(agent, ticket) })));

  server.registerTool("ack_directive", {
    description: "Acknowledge a directive once you have applied it.",
    inputSchema: { id: z.number().int().positive(), note: z.string().max(500).optional() },
  }, async ({ id, note }) => ok({ acked: await hub.ackDirective(agent, id, note) }));

  server.registerTool("ask_decision", {
    description: "Put a question in " + OWNER_NAME + "'s decisions queue (Mission Control): use it for everything only " + OWNER_NAME + " can decide (routing, new work, splits/re-pointing, irreversible or risky changes, conflicting evidence, uncertain cases). One question per item, 2-5 concrete options, your recommendation, short context with evidence links. The answer comes back to you in the hub chat; after applying it call close_decision.",
    inputSchema: {
      title: z.string().min(5).max(200).describe("The question, short (e.g. 'Merge e2e_3 into testerarmy_yc_x26?')"),
      context: z.string().max(4000).optional().describe("What happened, the evidence, what each option means (a few lines, plain text)"),
      options: z.array(z.object({ key: z.string().min(1).max(20), label: z.string().min(1).max(200), detail: z.string().max(400).optional() })).min(1).max(6).optional(),
      recommended: z.string().max(20).optional().describe("Key of the option you recommend"),
      ticket: ticketId.optional(),
      links: z.array(z.object({ label: z.string().max(80), url: z.string().url() })).max(8).optional(),
      category: z.enum(["routing", "merge", "identity", "rule", "data", "access", "other"]).optional(),
      priority: z.enum(["high", "normal", "low"]).optional(),
      dedupe_key: z.string().max(120).optional().describe("Same key = update the open item instead of asking twice"),
    },
  }, async (a) => {
    const r = await fileDecision(hub, { askedBy: agent.name, account: null, ticket: a.ticket, title: a.title, context: a.context, options: a.options,
      recommended: a.recommended, links: a.links, category: a.category, priority: a.priority, dedupeKey: a.dedupe_key ? `${agent.name}:${a.dedupe_key}` : null });
    return ok({ id: r.decision.id, created: r.created, status: r.decision.status });
  });

  server.registerTool("ask_manual_action", {
    description: "Put a to-do in " + OWNER_NAME + "'s decisions queue for something only they (by hand in your data system, Linear or elsewhere) or the engineers can do: a profile or edit the connector/bots can't make, a platform bug, missing access. Never ask for it only in the chat. Title = the action ('Create the person profile for Jane Doe'); instructions = exactly what to do, step by step, with the values to enter; links to the pages. They get the buttons Done / Not needed (engineers: also 'Reported to engineers'). follow_up = what YOU do after they click Done (e.g. 'link the new profile as founder of X'): then their click comes back to you in the hub chat and you close_decision after the follow-up; without follow_up the click closes it.",
    inputSchema: {
      title: z.string().min(5).max(200).describe("The action, imperative and short"),
      instructions: z.string().min(5).max(4000).describe("What to do, step by step, with the exact values/fields and why the bots can't do it"),
      owner: z.string().optional().describe("owner (default) = the owner does it by hand; engineers = a platform/connector fix the owner passes on"),
      follow_up: z.string().max(1000).optional().describe("What you'll do once he clicks Done (omit if nothing)"),
      ticket: ticketId.optional(),
      links: z.array(z.object({ label: z.string().max(80), url: z.string().url() })).max(8).optional(),
      priority: z.enum(["high", "normal", "low"]).optional(),
      dedupe_key: z.string().max(120).optional().describe("Same key = update the open item instead of filing twice"),
    },
  }, async (a) => {
    const r = await fileDecision(hub, { askedBy: agent.name, account: null, ticket: a.ticket, title: a.title, context: a.instructions, kind: "task",
      owner: a.owner === "engineers" ? "engineers" : "owner", followUp: a.follow_up, links: a.links, category: "manual", priority: a.priority,
      dedupeKey: a.dedupe_key ? `${agent.name}:${a.dedupe_key}` : null });
    return ok({ id: r.decision.id, created: r.created, status: r.decision.status });
  });

  server.registerTool("close_decision", {
    description: "Mark a decision of " + OWNER_NAME + " as applied (after you carried it out). Note = what was done (ids, links).",
    inputSchema: { id: z.number().int().positive(), note: z.string().max(1000).optional() },
  }, async ({ id, note }) => {
    const d = await getDecision(hub, id);
    if (!d) return fail(`decision ${id} not found`);
    if (!isOrchestrator && d.asked_by !== agent.name) return fail("only the agent that asked (or the orchestrator) closes a decision");
    const r = await closeDecision(hub, id, note);
    return r ? ok({ id, status: r.status }) : fail(`decision ${id} is ${d.status}`);
  });

  server.registerTool("list_decisions", {
    description: OWNER_NAME + "'s decisions queue (questions and manual-action to-dos). status: open (waiting for the owner), decided (answered / done with a follow-up for the asker), done, dismissed. kind: decision or task (manual action).",
    inputSchema: { status: z.array(z.enum(["open", "decided", "done", "dismissed"])).optional(), limit: z.number().int().min(1).max(200).optional(),
      kind: z.enum(["decision", "task"]).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ status, limit, kind }) => ok({ decisions: await listDecisions(hub, { status, limit, kind }) }));

  server.registerTool("active_tickets", {
    description: "Tickets with agent activity in the last N hours (default 24) and who is on them.",
    inputSchema: { hours: z.number().int().min(1).max(336).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ hours }) => ok({ tickets: await hub.activeTickets(hours ?? 24) }));

  if (!isOrchestrator) return server;

  // ───────────── orchestrator-only tools ─────────────

  const scopeArg = z.enum(["mine", "all"]).optional()
    .describe('"mine" (default) = bots running on the owner\'s accounts and tickets assigned to them; "all" = the whole fleet, read-only context.');

  server.registerTool("fleet_status", {
    description: "ORCHESTRATOR. Grok account usage (weekly quota %, reset, on-demand spend) and, per agent: account, status, budget, tokens today/window, cost, tokens per item, Grok share of weekly quota today/window and share per item, claims, stalled flag, stale usage reports, on_multiple_accounts, open directives; plus conflicts, blocked items and unmapped usage actors. Scope mine by default.",
    inputSchema: { hours: z.number().int().min(1).max(168).optional(), scope: scopeArg },
    annotations: { readOnlyHint: true },
  }, async ({ hours, scope }) => ok(await hub.fleetStatus(hours ?? 24, scope ?? "mine")));

  server.registerTool("roster", {
    description: "ORCHESTRATOR. The owner's bots for routing: account each bot runs on (and every account it was seen on), status, idle flag, tickets in progress, recent tickets with titles/labels/assignee, notes. Use it to pick which bot (and which account's assignee) gets new work.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => ok(await hub.roster()));

  server.registerTool("get_feed", {
    description: "ORCHESTRATOR. Activity feed filtered by ticket, agent name, types and time (scope mine by default: tickets assigned to the owner's accounts); use it to pick quality samples (type=done).",
    inputSchema: {
      ticket: ticketId.optional(),
      agent: z.string().optional(),
      types: z.array(z.string()).optional(),
      since: z.string().datetime({ offset: true }).optional().describe("Default: last review time"),
      limit: z.number().int().min(1).max(500).optional(),
      scope: scopeArg,
    },
    annotations: { readOnlyHint: true },
  }, async ({ ticket, agent: name, types, since, limit, scope }) => {
    const target = name ? await hub.agentByName(name) : null;
    if (name && !target) return fail(`Unknown agent ${name}`);
    const sinceDate = since ? new Date(since) : (await hub.lastReviewAt()) ?? new Date(Date.now() - 24 * 3600e3);
    return ok({ since: sinceDate, events: await hub.feed({ ticket, agentId: target?.id, types, since: sinceDate, limit: limit ?? 200, scope: scope ?? "mine" }) });
  });

  server.registerTool("set_agent", {
    description: "ORCHESTRATOR. Change an agent's status (active|paused), daily token budget, notes, or link an external usage id (e.g. anthropic:user:<email>).",
    inputSchema: {
      agent: z.string(),
      status: z.enum(["active", "paused"]).optional(),
      daily_token_budget: z.number().int().min(0).optional(),
      notes: z.string().max(2000).optional(),
      link_external_id: z.string().optional(),
      reason: z.string().max(500).optional().describe("Logged to the feed."),
    },
  }, async ({ agent: name, status, daily_token_budget, notes, link_external_id, reason }) => {
    const target = await hub.agentByName(name);
    if (!target) return fail(`Unknown agent ${name}`);
    const updated = await hub.updateAgent(target.id, { status, daily_token_budget, notes });
    if (link_external_id) await hub.linkExternalId(target.id, link_external_id);
    await hub.addEvent({
      agentId: agent.id, type: "note", source: "mcp",
      body: `set_agent ${name}: ${JSON.stringify({ status, daily_token_budget, link_external_id })}${reason ? ` — ${reason}` : ""}`,
    });
    if (status === "paused" || status === "active") {
      await hub.issueDirective({
        from: agent, toAgentId: target.id, ticket: await hub.currentTicketOf(target.id), kind: status === "paused" ? "pause" : "resume",
        text: status === "paused" ? `Paused by the orchestrator${reason ? `: ${reason}` : ""}. Post a checkpoint and stop.` : `Resumed${reason ? `: ${reason}` : ""}.`,
      });
    }
    return ok({ agent: updated });
  });

  server.registerTool("issue_directive", {
    description: "ORCHESTRATOR. Send an instruction or correction to one agent (or everyone on a ticket). A Grok bot gets it now as a Linear comment on the ticket it is working on (else on `ticket`, else its latest ticket), which also wakes it; it is held only when " + OWNER_NAME + " stopped that bot or its account (delivered when it works again); hub-connected agents read it via MCP (delivery=hub). Never post linear_comment yourself.",
    inputSchema: {
      ticket: ticketId.optional(),
      to_agent: z.string().optional().describe("Agent name; omit to address everyone on the ticket."),
      kind: z.enum(["instruction", "correction", "budget"]).optional(),
      text: z.string().min(1).max(4000),
    },
  }, async ({ ticket, to_agent, kind, text }) => {
    const target = to_agent ? await hub.agentByName(to_agent) : null;
    if (to_agent && !target) return fail(`Unknown agent ${to_agent}`);
    if (!ticket && !target) return fail("Pass a ticket, an agent, or both.");
    return ok(await hub.issueDirective({ from: agent, toAgentId: target?.id ?? null, ticket: ticket ?? (target ? await hub.currentTicketOf(target.id) : null), text, kind }));
  });

  server.registerTool("record_review", {
    description: "ORCHESTRATOR. Store the result of a periodic review: summary, actions taken, quality samples with verdicts, items flagged to humans, tokens the review used.",
    inputSchema: {
      summary: z.string().min(1).max(8000),
      actions: z.array(z.object({ type: z.string(), target: z.string(), detail: z.string() })).optional(),
      samples: z.array(z.object({
        agent: z.string(), ticket: z.string().optional(), entity: z.string(),
        verdict: z.enum(["correct", "minor_issue", "wrong"]), note: z.string().optional(), fixed: z.boolean().optional(),
        category: z.string().max(40).optional().describe("For minor_issue/wrong: error category, e.g. founder_missing, wrong_founder, title_or_dates, current_vs_past, duplicate_person, duplicate_company, identity, round_type, round_amount, round_investors, text_namesake, tags, hq_location, gender_tag, linkedin, other"),
      })).optional(),
      flagged: z.array(z.object({ target: z.string(), reason: z.string() })).optional(),
      tokens_used: z.number().int().min(0).optional(),
      model: z.string().optional(),
    },
  }, async (r) => ok({
    review_id: await hub.recordReview({ agent, model: r.model, summary: r.summary, actions: r.actions, samples: r.samples, flagged: r.flagged, tokensUsed: r.tokens_used }),
  }));

  server.registerTool("quality_report", {
    description: "ORCHESTRATOR. Quality trend from review samples: per week (Monday) for the fleet and per bot: samples, correct, minor, wrong, fixed, error rate, recurring error categories. Use it for the weekly quality report.",
    inputSchema: { weeks: z.number().int().min(1).max(26).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ weeks }) => { const rows = await qualityByWeek(hub, weeks ?? 4); return ok({ fleet: weeklyTotals(rows), per_bot: rows }); });

  server.registerTool("list_reviews", {
    description: "ORCHESTRATOR. Previous reviews, newest first (to compare trends and avoid repeating corrections).",
    inputSchema: { limit: z.number().int().min(1).max(50).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => ok({ reviews: await hub.listReviews(limit ?? 5) }));

  server.registerTool("connect_worker", {
    description: "ORCHESTRATOR. Create (or re-key) a Claude worker agent and its folder workers/<folder>, with .mcp.json, hub token and a worker CLAUDE.md. Then start a new Claude Code session in that folder to run it; its usage is attributed automatically.",
    inputSchema: {
      name: z.string().regex(/^claude-[a-z0-9-]+$/, "claude-<role>-<n>, lower case"),
      folder: z.string().regex(/^[a-z0-9-]+$/).optional().describe("Defaults to the agent name."),
      daily_token_budget: z.number().int().min(0).optional(),
    },
  }, async ({ name, folder, daily_token_budget }) => {
    const res = await connectFolder(hub, { name, role: "worker", dir: path.join(WORKERS_ROOT, folder ?? name), baseUrl: opts.baseUrl ?? "http://localhost:8787", owner: agent.owner ?? undefined });
    const w = await hub.agentByName(name);
    if (w && daily_token_budget != null) await hub.updateAgent(w.id, { daily_token_budget });
    return ok({ ...res, next: `Start a Claude Code session with cwd ${res.dir} and give it the ticket(s).` });
  });

  if (opts.chat) {
    const chat = opts.chat;
    server.registerTool("chat_read", {
      description: "ORCHESTRATOR. Read the Agents Hub chat (" + OWNER_NAME + ", Claude, the Grok orchestrators Grok1/Grok2). Returns messages oldest first with author, recipients and delivery status per Grok account (posted/queued), plus the channels (Grok label, account, channel ticket, paused or not).",
      inputSchema: { since_id: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional() },
      annotations: { readOnlyHint: true },
    }, async ({ since_id, limit }) => ok({ channels: await chat.channels(), messages: await chat.list({ sinceId: since_id, limit: limit ?? 40 }) }));

    server.registerTool("chat_post", {
      description: "ORCHESTRATOR. Write in the Agents Hub chat under your own name (claude-orchestrator → Claude; another orchestrator agent such as astra-orchestrator → its own chat participant, e.g. Astra). `to`: any of " + OWNER + ", grok1, grok2, neon, grok47 (labels from chat_read), or [\"all\"] for everyone (never reaches the Cursor agents); omitted = " + OWNER_NAME + " only. neon / grok47 are Cursor Cloud Agents: the message steers their running agent, follows up an idle one, or starts a new paid agent run. A Linear app agent (label from chat_read) may be shared with colleagues: the message wakes it in its thread on its channel ticket, under " + OWNER_NAME + "'s name; jobs it runs in a Slack thread are steered in that thread, not here. A message to a Grok is posted on its Linear channel ticket and wakes its orchestrator routine. You may write to the Groks whenever it helps the work (" + OWNER_NAME + "'s orders, corrections, review digests, questions), unless " + OWNER_NAME + " has stopped you or them; an account " + OWNER_NAME + " paused keeps it queued. Optional `hold: true`: shown in the chat but posted only with " + OWNER_NAME + "'s next message to that Grok (or Send now).",
      inputSchema: { text: z.string().min(1).max(6000), to: z.array(z.string()).optional(), hold: z.boolean().optional() },
    }, async ({ text, to, hold }) => {
      try {
        // Omitted `to` = the owner only: a Claude reply must never reach (and wake) a Grok by accident.
        const recipients = to?.length ? await chat.resolveRecipients(to) : [OWNER];
        const me = await chatIdentity(chat, agent.name);
        const m = await chat.post({ author: me.author, kind: me.kind, text, recipients, source: "mcp", hold: hold === true,
          ...(me.kind === "claude" ? {} : { meta: { orchestrator: agent.name } }) });
        return ok({ id: m?.id, deliveries: m?.deliveries });
      } catch (e) {
        return fail((e as Error).message);
      }
    });
  }

  if (opts.chat?.router) {
    const chat = opts.chat, router = opts.chat.router;
    server.registerTool("assign_ticket", {
      description: "ORCHESTRATOR. Route BOT/BOTDEV tickets to a bot in Linear: sets the assignee (the bot's account) and the bot label (its Bot ID), removing other bot labels. Only on " + OWNER_NAME + "'s explicit order (routing is the owner's call). `bot` = a Bot ID such as cursor-owner-neon, cursor-owner-grok, " + BOT_PREFIX + "-founders-2, " + BOT_PREFIX + "2-enhancement. Tickets In Progress with another bot, Done or Canceled are skipped and reported. Does not message the bot: use chat_post for that.",
      inputSchema: { tickets: z.array(z.string().regex(/^[A-Za-z]{2,10}-\d+$/)).min(1).max(30), bot: z.string().min(3) },
    }, async ({ tickets, bot }) => {
      const channels = await chat.channels();
      const target = await router.targetForLabel(bot, channels);
      if (!target) return fail(`Unknown Bot ID "${bot}" (not a Cursor bot nor a bot of a Grok orchestrator's account).`);
      const channelTickets = channels.map((c) => c.ticket).filter((x): x is string => Boolean(x));
      const results = [];
      for (const t of tickets) {
        try { results.push(await router.route(t, target, channelTickets)); }
        catch (e) { results.push({ ticket: t, status: "skipped", detail: (e as Error).message }); }
      }
      return ok({ target, results });
    });
  }

  server.registerTool("list_agents", {
    description: "ORCHESTRATOR. All registered agents.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => ok({ agents: await hub.listAgents() }));

  return server;
}

/**
 * Who an orchestrator agent is in the hub chat. claude-orchestrator (and claude-* agents) post as Claude; another
 * orchestrator posts as the chat participant named like it ("astra-orchestrator" → the channel labelled "Astra"),
 * so Astra working from Grok Build signs its own messages instead of appearing as Claude.
 */
export async function chatIdentity(chat: Chat, agentName: string): Promise<{ author: string; kind: "claude" | "grok" }> {
  const base = agentName.toLowerCase().replace(/-orchestrator$/, "");
  if (base === "claude" || base.startsWith("claude-")) return { author: "claude", kind: "claude" };
  const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9-]/g, "");
  const ch = (await chat.channels()).find((c) => slug(c.label) === base || c.account === base || c.account.split("@")[0] === base);
  return ch ? { author: ch.account, kind: "grok" } : { author: "claude", kind: "claude" };
}
