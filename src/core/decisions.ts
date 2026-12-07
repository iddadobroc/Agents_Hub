/**
 * Decisions queue: everything that waits on the owner, from Claude, the Grok orchestrators and
 * their bots, in one list on Mission Control instead of scattered chat messages and ticket comments.
 *
 * - Claude files items with the MCP tool `ask_decision`; Grok bots with a ```hub {"type":"decision", …}``` block on
 *   any ticket.
 * - the owner answers with a button (+ an optional note). The answer goes back to whoever asked through the hub chat:
 *   to Claude (which starts a Claude run) or to that account's Grok orchestrator (posted on its channel ticket).
 * - The asker applies it and closes the item (`close_decision`, or a `decision_done` hub block).
 *
 * Manual actions: kind "task" = something only the owner (by hand) or the engineers can do, e.g.
 * creating a profile the bots can't create. The context is the instruction; the buttons are "Done" (+ "Reported to
 * engineers" for engineers' tasks) and "Not needed". A task without follow_up is closed at once by the click; with a
 * follow_up (what the asker does after it, e.g. "link jane_doe_1 as founder"), the click is sent to the asker like a
 * decision answer and the asker closes it.
 */
import type { Hub } from "./hub.js";
import type { Chat } from "../chat/chat.js";
import { OWNER, OWNER_NAME } from "./owner.js";

export interface DecisionOption { key: string; label: string; detail?: string }
export interface Decision {
  id: number; created_at: string; updated_at: string; asked_by: string; account: string | null; ticket: string | null;
  title: string; context: string; links: { label: string; url: string }[]; options: DecisionOption[]; recommended: string | null;
  category: string | null; priority: string; status: "open" | "decided" | "done" | "dismissed";
  decision: string | null; decision_label: string | null; decision_note: string | null; decided_at: string | null;
  done_at: string | null; done_note: string | null;
  kind: "decision" | "task"; owner: "owner" | "engineers" | null; follow_up: string | null;
}

export interface NewDecision {
  askedBy: string; account?: string | null; ticket?: string | null; title: string; context?: string;
  links?: { label: string; url: string }[]; options?: (DecisionOption | string)[]; recommended?: string | null;
  category?: string | null; priority?: string | null; dedupeKey?: string | null; sourceRef?: string | null;
  /** "task" = a manual action for the owner or the engineers (default "decision"). */
  kind?: "decision" | "task" | null; owner?: "owner" | "engineers" | null; followUp?: string | null;
}

const PRIORITIES = new Set(["high", "normal", "low"]);

/** Buttons of a manual action: always "Done" first; engineers' tasks also "Reported to engineers". */
export function taskOptions(owner: string | null | undefined, raw?: (DecisionOption | string)[]): DecisionOption[] {
  const extra = raw?.length ? normaliseOptions(raw).filter((o) => o.key !== "done") : [];
  const base: DecisionOption[] = owner === "engineers"
    ? [{ key: "done", label: "Done, fixed" }, { key: "reported", label: "Reported to engineers", detail: "they'll fix it; nothing left for me" }]
    : [{ key: "done", label: "Done" }];
  return [...base, ...extra.filter((o) => !base.some((b) => b.key === o.key))].slice(0, 6);
}

/** Options as given (objects or plain strings) → [{key, label}], keys a, b, c… when missing. Never empty. */
export function normaliseOptions(raw: (DecisionOption | string)[] | undefined): DecisionOption[] {
  const out: DecisionOption[] = [];
  for (const [i, o] of (raw ?? []).entries()) {
    const key = typeof o === "string" ? String.fromCharCode(97 + i) : String(o.key ?? String.fromCharCode(97 + i));
    const label = typeof o === "string" ? o : String(o.label ?? o.key ?? "");
    if (!label.trim()) continue;
    out.push({ key: key.trim().toLowerCase(), label: label.trim().slice(0, 200), ...(typeof o !== "string" && o.detail ? { detail: String(o.detail).slice(0, 400) } : {}) });
  }
  // A question without options still gets an answer: approve or not.
  return out.length ? out.slice(0, 6) : [{ key: "yes", label: "Yes, go ahead" }, { key: "no", label: "No" }];
}

const rowToDecision = (r: any): Decision => ({
  ...r, id: Number(r.id),
  created_at: new Date(r.created_at).toISOString(), updated_at: new Date(r.updated_at).toISOString(),
  decided_at: r.decided_at ? new Date(r.decided_at).toISOString() : null, done_at: r.done_at ? new Date(r.done_at).toISOString() : null,
});

/** File a decision. With a dedupe key, an item that is still open (or decided, not yet done) is updated instead. */
export async function fileDecision(hub: Hub, d: NewDecision): Promise<{ decision: Decision; created: boolean }> {
  const kind = d.kind === "task" ? "task" : "decision";
  const owner = kind === "task" ? (d.owner === "engineers" ? "engineers" : "owner") : null;
  const followUp = kind === "task" && d.followUp?.trim() ? d.followUp.trim().slice(0, 1000) : null;
  const options = kind === "task" ? taskOptions(owner, d.options) : normaliseOptions(d.options);
  const recommended = kind === "task" ? "done"
    : d.recommended && options.some((o) => o.key === String(d.recommended).toLowerCase()) ? String(d.recommended).toLowerCase() : null;
  const priority = d.priority && PRIORITIES.has(d.priority) ? d.priority : "normal";
  if (d.sourceRef) {
    const [seen] = await hub.db.query(`SELECT * FROM decisions WHERE source_ref = $1`, [d.sourceRef]);
    if (seen) return { decision: rowToDecision(seen), created: false };
  }
  if (d.dedupeKey) {
    const [prev] = await hub.db.query(`SELECT * FROM decisions WHERE dedupe_key = $1 AND status IN ('open','decided') ORDER BY id DESC LIMIT 1`, [d.dedupeKey]);
    if (prev) {
      const [upd] = await hub.db.query(
        `UPDATE decisions SET context = $2, options = $3::jsonb, recommended = $4, links = $5::jsonb, priority = $6,
           follow_up = COALESCE($7, follow_up), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [prev.id, d.context ?? prev.context, JSON.stringify(options), recommended, JSON.stringify(d.links ?? prev.links ?? []), priority, followUp]);
      return { decision: rowToDecision(upd), created: false };
    }
  }
  const [row] = await hub.db.query(
    `INSERT INTO decisions (asked_by, account, ticket, title, context, links, options, recommended, category, priority, dedupe_key, source_ref, kind, owner, follow_up)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [d.askedBy, d.account?.toLowerCase() ?? null, d.ticket?.toUpperCase() ?? null, d.title.slice(0, 200), (d.context ?? "").slice(0, 4000),
     JSON.stringify((d.links ?? []).slice(0, 8)), JSON.stringify(options), recommended, d.category ?? (kind === "task" ? "manual" : null), priority, d.dedupeKey ?? null, d.sourceRef ?? null,
     kind, owner, followUp]);
  return { decision: rowToDecision(row), created: true };
}

export async function getDecision(hub: Hub, id: number): Promise<Decision | null> {
  const [r] = await hub.db.query(`SELECT * FROM decisions WHERE id = $1`, [id]);
  return r ? rowToDecision(r) : null;
}

export async function listDecisions(hub: Hub, opts: { status?: string[]; limit?: number; sinceHours?: number; kind?: "decision" | "task" } = {}): Promise<Decision[]> {
  const status = opts.status?.length ? opts.status : ["open"];
  const rows = await hub.db.query(
    `SELECT * FROM decisions WHERE status = ANY($1) AND ($2::int IS NULL OR updated_at > now() - make_interval(hours => $2::int))
       AND ($4::text IS NULL OR kind = $4)
     ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at ASC LIMIT $3`,
    [status, opts.sinceHours ?? null, opts.limit ?? 100, opts.kind ?? null]);
  return rows.map(rowToDecision);
}

/** Who must hear the owner's answer: the Grok account's orchestrator, or Claude. */
function recipientOf(d: Decision): string { return d.account ?? "claude"; }

/** A Grok orchestrator passes the answer to its bot; a Cursor bot (account = its own Bot ID) gets it directly. */
const passTo = (d: Decision) => d.account && d.asked_by.split("@")[0] !== d.account ? `pass it to ${d.asked_by.split("@")[0]}, ` : "";

function answerText(d: Decision, verb: "decided" | "dismissed"): string {
  if (d.kind === "task") return taskAnswerText(d, verb);
  const opt = d.options.find((o) => o.key === d.decision);
  const head = `Decision D-${d.id}${d.ticket ? ` (${d.ticket})` : ""}, asked by ${d.asked_by}: "${d.title}"`;
  const body = verb === "dismissed"
    ? "→ " + OWNER_NAME + " dismissed it: no action needed. Don't ask again unless something changes."
    : `→ ${opt?.label ?? d.decision_label ?? d.decision}${opt?.detail ? ` (${opt.detail})` : ""}`;
  const note = d.decision_note ? `\n${OWNER_NAME}'s note: ${d.decision_note}` : "";
  const close = verb === "dismissed" ? "" : d.account
    ? `\nAction needed: ${passTo(d)}apply it, then close it with a hub block on the ticket: {"type":"decision_done","id":${d.id},"note":"<what was done>"}.`
    : `\nAction needed: apply it, then close_decision(${d.id}, note).`;
  return `${head}\n${body}${note}${close}`;
}

function taskAnswerText(d: Decision, verb: "decided" | "dismissed"): string {
  const head = `Manual action D-${d.id}${d.ticket ? ` (${d.ticket})` : ""}, asked by ${d.asked_by}: "${d.title}"`;
  const note = d.decision_note ? `
${OWNER_NAME}'s note: ${d.decision_note}` : "";
  if (verb === "dismissed") return `${head}
→ ${OWNER_NAME} marked it not needed: skip the follow-up (${d.follow_up ?? "none"}). Don't ask again unless something changes.${note}`;
  const close = d.account
    ? `
Action needed: ${passTo(d)}do the follow-up, then close it with a hub block on the ticket: {"type":"decision_done","id":${d.id},"note":"<what was done>"}.`
    : `
Action needed: do the follow-up, then close_decision(${d.id}, note).`;
  return `${head}
→ ${d.decision_label ?? "Done"} (by ${OWNER_NAME}).${note}
Follow-up: ${d.follow_up}${close}`;
}

/** The owner's answer from Mission Control: record it and send it to whoever asked. */
export async function decide(hub: Hub, chat: Chat | undefined, id: number, optionKey: string, note?: string | null, opts: { notify?: boolean } = {}): Promise<Decision> {
  const d = await getDecision(hub, id);
  if (!d) throw new Error(`decision ${id} not found`);
  if (d.status !== "open") throw new Error(`decision ${id} is already ${d.status}`);
  const opt = d.options.find((o) => o.key === optionKey);
  if (!opt) throw new Error(`unknown option ${optionKey}`);
  // A manual action with nothing left for the asker is closed by the click itself: no message, no run.
  const closeNow = d.kind === "task" && !d.follow_up;
  const cleanNote = note?.trim() ? note.trim().slice(0, 2000) : null;
  const [row] = await hub.db.query(
    `UPDATE decisions SET status = $5::text, decision = $2, decision_label = $3, decision_note = $4, decided_at = now(), updated_at = now(),
       done_at = CASE WHEN $5::text = 'done' THEN now() ELSE done_at END, done_note = CASE WHEN $5::text = 'done' THEN $6::text ELSE done_note END
     WHERE id = $1 AND status = 'open' RETURNING *`,
    [id, opt.key, opt.label, cleanNote, closeNow ? "done" : "decided", closeNow ? `${opt.label}, by ${OWNER_NAME}${cleanNote ? `: ${cleanNote}` : ""}`.slice(0, 1000) : null]);
  if (!row) throw new Error(`decision ${id} changed meanwhile`);
  const out = rowToDecision(row);
  await hub.addEvent({ agentId: null, ticket: out.ticket, type: "note", source: "hub", body: d.kind === "task" ? `${OWNER_NAME}: manual action D-${id} → ${opt.label}` : `${OWNER_NAME} decided D-${id}: ${opt.label}` });
  if (closeNow) return out;
  // notify:false = bulk answers (the orchestrator sends one summary instead of one message per item).
  if (opts.notify !== false) await chat?.post({ author: OWNER, kind: "human", recipients: [recipientOf(out)], text: answerText(out, "decided"), source: "hub", meta: { decision: id } });
  return out;
}

export async function dismiss(hub: Hub, chat: Chat | undefined, id: number, note?: string | null): Promise<Decision> {
  const [row] = await hub.db.query(
    `UPDATE decisions SET status = 'dismissed', decision_note = COALESCE($2, decision_note), decided_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'open' RETURNING *`, [id, note?.trim() || null]);
  if (!row) throw new Error(`decision ${id} is not open`);
  const out = rowToDecision(row);
  // A manual action nobody follows up on needs no message: the asker isn't waiting for it.
  if (out.kind === "task" && !out.follow_up) return out;
  await chat?.post({ author: OWNER, kind: "human", recipients: [recipientOf(out)], text: answerText(out, "dismissed"), source: "hub", meta: { decision: id } });
  return out;
}

/** The asker applied the owner's answer. */
export async function closeDecision(hub: Hub, id: number, note?: string | null): Promise<Decision | null> {
  const [row] = await hub.db.query(
    `UPDATE decisions SET status = 'done', done_at = now(), done_note = $2, updated_at = now() WHERE id = $1 AND status IN ('decided','open') RETURNING *`,
    [id, note?.trim() ? note.trim().slice(0, 1000) : null]);
  return row ? rowToDecision(row) : null;
}

/** Linear tickets of the owner's accounts in "Needs Human": shown next to the decisions, with a link. */
export async function needsHumanTickets(hub: Hub, myAccounts: string[]) {
  return hub.db.query<{ identifier: string; title: string; url: string | null; assignee: string | null; updated_at: string | null }>(
    `SELECT identifier, title, url, assignee, updated_at FROM tickets
     WHERE status = 'Needs Human' AND (cardinality($1::text[]) = 0 OR lower(coalesce(assignee_email,'')) = ANY($1))
     ORDER BY updated_at DESC NULLS LAST LIMIT 50`, [myAccounts]);
}
