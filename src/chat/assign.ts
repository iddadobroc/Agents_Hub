/**
 * Ticket routing from the chat: when the owner writes to a bot in the hub chat and gives it a ticket
 * ("start BOT-123", "dai BOT-123 a Founders Bot 2"), the hub sets the two Linear fields that route work to a bot:
 * the assignee (the bot's account = its Linear user) and the bot label (its Bot ID). Claude uses the same code through
 * the MCP tool `assign_ticket`.
 *
 * Safety: only Todo/Backlog tickets are re-routed; a ticket In Progress with another bot, or Done, is left alone and
 * reported. Without a bot named, a message to a Grok orchestrator sets only the assignee and leaves the label to it.
 */
import type { Hub } from "../core/hub.js";
import { NAMED_ONLY, type Channel, type ChatMessage } from "./chat.js";
import { BOT_LABEL_RE } from "../linear/parse.js";
import { OWNER } from "../core/owner.js";

export interface RoutingIssue {
  id: string;
  identifier: string;
  team: string | null;
  statusType: string | null;
  status: string | null;
  assigneeEmail: string | null;
  labels: { id: string; name: string }[];
}

/** The Linear calls the router needs (LinearClient implements them; tests use a fake). */
export interface RoutingLinear {
  issueForRouting(id: string): Promise<RoutingIssue | null>;
  labelId(name: string, team: string | null): Promise<string | null>;
  userId(email: string): Promise<string | null>;
  updateIssue(id: string, input: { assigneeId?: string; addedLabelIds?: string[]; removedLabelIds?: string[] }): Promise<void>;
}

export interface RoutingBot { id: string; display: string; label: string; account: string }
export interface Target { account: string; label: string | null; name: string }
export interface RouteResult { ticket: string; status: "changed" | "unchanged" | "skipped"; detail: string }

/** Words that mean "work on this ticket" (English and Italian). */
const ASSIGN_RE = /\b(start|assign|give|take|pick\s+up|work\s+on|handle|avvia|avviare|assegna|assegnare|dai|prendi|lavora|lavorare|inizia|iniziare|comincia|fai\s+partire|passa|affida|occupati)\b/i;
const NEGATION_RE = /\b(don'?t|do\s+not|never|stop|non\s+(avviare|iniziare|prendere|lavorare|assegnare|dare|partire))\b/i;
const TICKET_RE = /\b([A-Z]{2,10}-\d{1,6})\b/g;
const LABEL_IN_TEXT_RE = /\b(?:grok|claude|cursor|gemini|gpt)-[a-z0-9-]*[a-z0-9]\b/gi;

export const ticketsIn = (text: string) => [...new Set([...text.matchAll(TICKET_RE)].map((m) => m[1].toUpperCase()))];
export const wantsAssignment = (text: string) => ASSIGN_RE.test(text) && !NEGATION_RE.test(text);

/** "Founders Bot 2, account 2 (owner: …)" → "Founders Bot 2". */
const displayOf = (description: string) => description.split(/[,(·]/)[0].trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class TicketRouter {
  constructor(
    private hub: Hub,
    private linear: RoutingLinear,
    private opts: { teamKeys: string[]; cursorBots: RoutingBot[] },
  ) {}

  private async labelDescriptions(): Promise<Record<string, string>> {
    const [row] = await this.hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = 'linear:bot_labels'`);
    try { return row ? JSON.parse(row.value) : {}; } catch { return {}; }
  }

  /** Bot ID of a Grok orchestrator = the bot label on its channel ticket (grok-owner, grok-owner2…). */
  private async orchestratorLabel(ch: Channel): Promise<string | null> {
    if (!ch.ticket) return null;
    const [t] = await this.hub.db.query<{ labels: string[] }>(`SELECT labels FROM tickets WHERE identifier = $1`, [ch.ticket]);
    return (t?.labels ?? []).find((l) => BOT_LABEL_RE.test(l))?.toLowerCase() ?? null;
  }

  /** The labels of the bots that a Grok orchestrator runs (its Bot ID + "-…"), with their display names. */
  private async grokBots(ch: Channel): Promise<{ label: string; display: string }[]> {
    const orch = await this.orchestratorLabel(ch);
    if (!orch) return [];
    const desc = await this.labelDescriptions();
    return Object.entries(desc).filter(([l]) => l.startsWith(orch + "-")).map(([label, d]) => ({ label, display: displayOf(d) }));
  }

  /**
   * Who a message gives its tickets to. One bot recipient only: a Cursor bot (label = its Bot ID), or a Grok
   * orchestrator (assignee = its account; label = the bot the text names, else none and the orchestrator picks).
   */
  async targetFor(msg: ChatMessage, channels: Channel[]): Promise<{ target?: Target; note?: string }> {
    const bots = channels.filter((c) => msg.recipients.includes(c.account));
    if (bots.length !== 1) return bots.length ? { note: "several bots addressed: tickets not routed (name one bot)" } : {};
    const ch = bots[0];
    if (ch.transport === "cursor") {
      const b = this.opts.cursorBots.find((x) => x.id === ch.account);
      return b ? { target: { account: b.account, label: b.id, name: ch.label } } : {};
    }
    if (ch.transport === "linear-app") return { note: `${ch.label} takes work from the message itself: no label or assignee set` };
    if (ch.transport === "linear-bot") {
      const t = await this.linearBotTarget(ch);
      return t ? { target: t } : {};
    }
    const known = await this.grokBots(ch);
    const named = new Set<string>();
    for (const m of msg.text.matchAll(LABEL_IN_TEXT_RE)) named.add(m[0].toLowerCase());
    const byId = known.filter((k) => named.has(k.label));
    const foreign = [...named].filter((l) => !known.some((k) => k.label === l) && !channels.some((c) => c.account === l));
    if (!byId.length && foreign.length) return { note: `${foreign.join(", ")} is not a bot of ${ch.label}: tickets not routed` };
    const byName = byId.length ? byId : known.filter((k) => k.display && new RegExp(`\\b${esc(k.display)}\\b`, "i").test(msg.text));
    if (byName.length > 1) return { note: `several bots named (${byName.map((b) => b.label).join(", ")}): tickets not routed` };
    return { target: { account: ch.account, label: byName[0]?.label ?? null, name: byName[0]?.display || ch.label } };
  }

  /** Target for a Bot ID (MCP tool): Cursor bot, or a Grok bot whose label starts with an orchestrator's Bot ID. */
  async targetForLabel(label: string, channels: Channel[]): Promise<Target | null> {
    const l = label.trim().toLowerCase();
    const c = this.opts.cursorBots.find((b) => b.id === l);
    if (c) return { account: c.account, label: c.id, name: c.display };
    const lb = channels.find((x) => x.transport === "linear-bot" && x.account === l);
    if (lb) return this.linearBotTarget(lb);
    for (const ch of channels.filter((x) => !NAMED_ONLY.has(x.transport ?? "linear"))) {
      const bot = (await this.grokBots(ch)).find((b) => b.label === l);
      if (bot) return { account: ch.account, label: bot.label, name: bot.display || bot.label };
    }
    return null;
  }

  /** A Linear-only bot with a chat channel (ChatGPT Dot): label = its Bot ID, assignee = the Linear user it posts as. */
  private async linearBotTarget(ch: Channel): Promise<Target | null> {
    const [a] = await this.hub.db.query<{ account: string }>(
      `SELECT account FROM agents WHERE linear_label = $1 AND account IS NOT NULL ORDER BY last_seen_at DESC NULLS LAST LIMIT 1`, [ch.account]);
    return a ? { account: a.account, label: ch.account, name: ch.label } : null;
  }

  /** Set assignee + bot label on one ticket (Todo/Backlog only). */
  async route(ticket: string, t: Target, channelTickets: string[] = []): Promise<RouteResult> {
    const id = ticket.toUpperCase();
    if (channelTickets.includes(id)) return { ticket: id, status: "skipped", detail: "chat channel ticket" };
    const issue = await this.linear.issueForRouting(id);
    if (!issue) return { ticket: id, status: "skipped", detail: "not found in Linear" };
    if (!issue.team || !this.opts.teamKeys.includes(issue.team)) return { ticket: id, status: "skipped", detail: `team ${issue.team ?? "?"} is not a bot team` };
    if (issue.statusType === "completed" || issue.statusType === "canceled") return { ticket: id, status: "skipped", detail: `${issue.status}: not re-opened` };
    const botLabels = issue.labels.filter((l) => BOT_LABEL_RE.test(l.name));
    const others = t.label ? botLabels.filter((l) => l.name.toLowerCase() !== t.label) : [];
    const otherAccount = issue.assigneeEmail && issue.assigneeEmail !== t.account;
    if (issue.statusType === "started" && (others.length || otherAccount)) {
      const who = [others.map((l) => l.name).join(", "), otherAccount ? issue.assigneeEmail!.split("@")[0] : ""].filter(Boolean).join(" / ");
      return { ticket: id, status: "skipped", detail: `In Progress with ${who}: not moved (move running work in Linear or ask Claude)` };
    }
    const input: { assigneeId?: string; addedLabelIds?: string[]; removedLabelIds?: string[] } = {};
    const changes: string[] = [];
    if (issue.assigneeEmail !== t.account) {
      const uid = await this.linear.userId(t.account);
      if (!uid) return { ticket: id, status: "skipped", detail: `no Linear user ${t.account}` };
      input.assigneeId = uid;
      changes.push(`assignee ${t.account.split("@")[0]}`);
    }
    if (t.label && !botLabels.some((l) => l.name.toLowerCase() === t.label)) {
      const lid = await this.linear.labelId(t.label, issue.team);
      if (!lid) return { ticket: id, status: "skipped", detail: `label ${t.label} not found` };
      input.addedLabelIds = [lid];
      changes.push(`label ${t.label}`);
    }
    if (others.length) {
      input.removedLabelIds = others.map((l) => l.id);
      changes.push(`removed ${others.map((l) => l.name).join(", ")}`);
    }
    if (!changes.length) return { ticket: id, status: "unchanged", detail: "already routed" };
    await this.linear.updateIssue(issue.id, input);
    return { ticket: id, status: "changed", detail: changes.join(", ") };
  }

  /** Chat hook: route the tickets of one of the owner's messages to the bot it is addressed to. Returns a note or null. */
  async fromChat(msg: ChatMessage, channels: Channel[]): Promise<string | null> {
    if (msg.author !== OWNER || msg.author_kind !== "human" || msg.source === "linear") return null;
    const tickets = ticketsIn(msg.text);
    if (!tickets.length || !wantsAssignment(msg.text)) return null;
    const { target, note } = await this.targetFor(msg, channels);
    if (!target) return note ?? null;
    const channelTickets = channels.map((c) => c.ticket).filter((x): x is string => Boolean(x));
    const results: RouteResult[] = [];
    for (const t of tickets) {
      try { results.push(await this.route(t, target, channelTickets)); }
      catch (e) { results.push({ ticket: t, status: "skipped", detail: (e as Error).message.slice(0, 120) }); }
    }
    const shown = results.filter((r) => r.detail !== "chat channel ticket");
    if (!shown.length) return null;
    const who = target.label ? `${target.name} (${target.label})` : `${target.name} (label left to the orchestrator)`;
    return `Linear routing for ${who}:\n` + shown.map((r) => `- ${r.ticket}: ${r.status === "changed" ? "set " + r.detail : r.detail}`).join("\n");
  }
}
