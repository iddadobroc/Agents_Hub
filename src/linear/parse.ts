/**
 * Turns Linear comments into hub actions. Two inputs are understood:
 *  1. Structured ```hub fenced JSON blocks (the protocol we ask bots to use).
 *  2. The free-form markers Grok bots already write today, e.g.
 *     "**CLAIM** — Bot ID: grok-owner-founders-2 …", "CHECKPOINT 2/3 | Bot ID: …", "**DONE — UK Wave 2A batch 02** | Bot ID: …",
 *     "Checkpoint 1 — grok-owner-founders-2, rows 1–5 done.", "**Claim — grok-owner-founders-2 (Founders Bot 2)**".
 */

export type HubAction =
  | { type: "claim"; agent: string; entities: string[]; ttl_minutes?: number; note?: string }
  | { type: "release"; agent: string; entities: string[] | "all" }
  | { type: "checkpoint" | "done" | "blocked" | "note"; agent: string; body: string; entities?: string[]; items_done?: number }
  | { type: "usage"; agent: string; mode?: "daily_totals" | "period"; input_tokens?: number; output_tokens?: number;
      cache_read_tokens?: number; cache_write_tokens?: number; total_tokens?: number; cost_usd?: number; items_done?: number;
      share_pct?: number; model?: string; period_start?: string; period_end?: string; day?: string; period?: "week" }
  | { type: "account_usage"; agent: string; weekly_used_pct?: number; resets_at?: string; on_demand_usd?: number; note?: string;
      period_start?: string; on_demand_resets_at?: string; as_of?: string }
  | { type: "ack"; agent: string; directive: number; note?: string }
  | { type: "remember"; agent: string; scope?: string; key: string; value: string; kind?: string }
  | { type: "decision"; agent: string; title: string; context?: string; options?: ({ key?: string; label: string; detail?: string } | string)[];
      recommended?: string; links?: { label: string; url: string }[]; category?: string; priority?: string; ticket?: string; dedupe_key?: string;
      kind?: "decision" | "task"; owner?: "owner" | "engineers"; follow_up?: string }
  | { type: "decision_done"; agent: string; id: number; note?: string };

export interface ParseResult {
  actions: HubAction[];
  errors: string[];
}

const BOT_ID_RE_G = /\b((?:grok|claude|cursor|gpt|gemini)-[a-z0-9][a-z0-9._-]*[a-z0-9])\b/gi;
/** Linear labels that route a ticket to one bot: Grok, Claude, and Cursor bots (cursor-*, the team convention; gemini-*, gpt-*). */
export const BOT_LABEL_RE = /^(grok|claude|cursor|gemini|gpt)-/i;
const BOT_ID_LABELLED_RE = /bot\s*id\s*[:=]\s*`?([a-z0-9][a-z0-9._-]*[a-z0-9])`?/i;
const MARKER_RE = /^[\s*_#>]*(claim|checkpoint|done|blocked|park(?:ed)?|release|finished|complete(?:d)?)\b/i;

/** Linear identifiers (BOT-123, PER-12) are never bot ids. */
const TICKET_ID_RE = /^[a-z]+-\d+$/i;
/** File and document names that look like Bot IDs ("grok-protocol.md", "grok-chat-setup-account1") are never bots. */
export const NOT_BOT_RE = /(^|-)(protocol|rules|rulebook|setup|readme)(-|$|\.)|\.(md|ts|tsx|js|json|txt|ya?ml)$/i;
const isBotId = (id: string) => !TICKET_ID_RE.test(id) && !NOT_BOT_RE.test(id);

/** Pick the bot id mentioned in the head of a comment. */
export function findBotId(text: string): string | null {
  // Finish the token at the cutoff: a partial ID would register a separate bot.
  let end = 400;
  if (/[a-z0-9._-]/i.test(text.charAt(end - 1))) {
    while (/[a-z0-9._-]/i.test(text.charAt(end))) end++;
  }
  const head = text.slice(0, end);
  const labelled = head.match(BOT_ID_LABELLED_RE)?.[1];
  if (labelled && isBotId(labelled)) return labelled.toLowerCase();
  for (const m of head.matchAll(BOT_ID_RE_G)) {
    if (isBotId(m[1])) return m[1].toLowerCase();
  }
  return null;
}

export function isHubDirective(body: string): boolean {
  return /^\s*\*\*HUB DIRECTIVE #\d+\*\*/.test(body);
}

/** A comment the hub itself posted (directive or chat mirror): its text may quote hub blocks as examples. */
export function isHubWritten(body: string): boolean {
  return isHubDirective(body) || /^\s*\*\*HUB CHAT #\d+\*\*/.test(body);
}

export function parseComment(body: string, opts: { ticket: string; fallbackAgent?: string | null }): ParseResult {
  const res: ParseResult = { actions: [], errors: [] };
  // Never act on the hub's own comments: a chat message to the Groks may contain a block as an example.
  if (!body || isHubWritten(body)) return res;
  const defaultAgent = findBotId(body) ?? opts.fallbackAgent ?? null;

  // 1. structured blocks
  const blockRe = /```hub\s*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  let hadBlocks = false;
  while ((m = blockRe.exec(body))) {
    hadBlocks = true;
    let parsed: unknown;
    try {
      parsed = parseBlockText(m[1]);
    } catch (e) {
      res.errors.push(`Invalid hub block: ${(e as Error).message}`);
      continue;
    }
    for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
      const a = normaliseBlock(raw, defaultAgent);
      if ("error" in a) res.errors.push(a.error);
      else res.actions.push(a);
    }
  }
  // 2. free-form markers (also alongside hub blocks): CLAIM / CHECKPOINT / DONE / BLOCKED in the first lines,
  //    skipping a leading "Bot ID: …" line. Block actions come first so their indexes stay stable.
  const head = body.trim().split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3);
  let markerLine = "";
  let marker: string | undefined;
  for (const line of head) {
    if (/^bot\s*id\s*[:=]/i.test(line) && !MARKER_RE.test(line)) continue;
    marker = line.match(MARKER_RE)?.[1]?.toLowerCase();
    if (marker) { markerLine = line; break; }
  }
  if (!marker || !defaultAgent) return res;
  const has = (t: string) => res.actions.some((a) => a.type === t);
  const text = truncate(body.replace(/```hub[\s\S]*?```/g, "").trim(), 1500);
  const ticketEntity = `linear:${opts.ticket.toLowerCase()}`;
  if (marker === "claim") {
    if (!has("claim")) res.actions.push({ type: "claim", agent: defaultAgent, entities: [ticketEntity], ttl_minutes: 12 * 60, note: truncate(markerLine, 300) });
  } else if (marker === "release") {
    if (!has("release")) res.actions.push({ type: "release", agent: defaultAgent, entities: hadBlocks ? "all" : [ticketEntity] });
  } else if (marker === "checkpoint") {
    if (!has("checkpoint")) res.actions.push({ type: "checkpoint", agent: defaultAgent, body: text });
  } else if (marker.startsWith("park") || marker === "blocked") {
    if (!has("blocked")) res.actions.push({ type: "blocked", agent: defaultAgent, body: text });
  } else if (!has("done")) {
    const items = body.match(/(\d+)\s*\/\s*(\d+)\s*(?:processed|done|companies|investors|rows)/i);
    res.actions.push({ type: "done", agent: defaultAgent, body: text, items_done: items ? Number(items[1]) : undefined });
    // Finishing the ticket frees every lease the bot holds on it (ticket-level and entity claims).
    res.actions.push({ type: "release", agent: defaultAgent, entities: "all" });
  }
  return res;
}

const BLOCK_TYPES = new Set(["claim", "release", "checkpoint", "done", "blocked", "note", "usage", "account_usage", "ack", "remember", "decision", "decision_done", "manual_action"]);
const NULL_WORDS = /^(null|none|n\/a|na|-|—|–|not shown|not available|unknown)\b/i;

/**
 * Text of a ```hub block → object(s). Accepts, in order: JSON (object or array), JSON lines (one object per line),
 * and a small YAML subset (`key: value`, nested by indentation) — e.g. Grok writing
 * "account_usage:\n  weekly_used_pct: 53.3". Values like "not shown" become null; "53%" becomes 53.
 */
export function parseBlockText(text: string): unknown {
  const t = text.trim();
  try { return JSON.parse(t); } catch { /* try the other forms */ }
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length && lines.every((l) => l.startsWith("{"))) {
    try { return lines.map((l) => JSON.parse(l)); } catch { /* not JSON lines */ }
  }
  const root = parseYamlSubset(t);
  if (!root) throw new Error("not JSON, JSON lines or key: value lines");
  if (typeof root.type === "string") return root;
  const out: unknown[] = [];
  for (const [k, v] of Object.entries(root)) {
    if (BLOCK_TYPES.has(k) && v && typeof v === "object" && !Array.isArray(v)) out.push({ type: k, ...(v as object) });
  }
  if (!out.length) throw new Error(`no "type" and no known block name (${[...BLOCK_TYPES].join(", ")})`);
  return out;
}

function parseYamlSubset(text: string): Record<string, unknown> | null {
  const root: Record<string, unknown> = {};
  const stack: { indent: number; obj: Record<string, unknown> }[] = [{ indent: -1, obj: root }];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/(^|\s)#.*$/, "");
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const m = line.trim().match(/^["']?([A-Za-z0-9_.@-]+)["']?\s*:\s*(.*)$/);
    if (!m) return null;
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].obj;
    if (m[2] === "") {
      const child: Record<string, unknown> = {};
      parent[m[1]] = child;
      stack.push({ indent, obj: child });
    } else parent[m[1]] = yamlScalar(m[2]);
  }
  return Object.keys(root).length ? root : null;
}

function yamlScalar(v: string): unknown {
  const s = v.trim().replace(/,$/, "").replace(/^(["'])(.*)\1$/, "$2");
  if (NULL_WORDS.test(s)) return null;
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === "true";
  const n = s.match(/^\$?(-?\d+(?:\.\d+)?)\s*%?$/);
  return n ? Number(n[1]) : s;
}

/** ISO date-time, or "2026-11-25T14:08 Europe/Lisbon" (local time in an IANA zone) → ISO UTC; null if unreadable. */
export function parseWhen(v: unknown): string | null {
  if (v == null || v === "") return null;
  const s = String(v).trim();
  const zoned = s.match(/^(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?)\s+([A-Za-z]+\/[A-Za-z_]+)$/);
  if (zoned) {
    const local = zoned[1].replace(" ", "T") + (zoned[1].length === 10 ? "T00:00:00" : zoned[1].length === 16 ? ":00" : "");
    try {
      const guess = new Date(local + "Z");
      const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zoned[2], hourCycle: "h23", year: "numeric", month: "2-digit",
        day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(guess).map((x) => [x.type, x.value]));
      const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
      return new Date(guess.getTime() - (asUtc - guess.getTime())).toISOString();
    } catch { return null; }
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function normaliseBlock(raw: any, defaultAgent: string | null): HubAction | { error: string } {
  if (!raw || typeof raw !== "object") return { error: "hub block must be a JSON object" };
  const agent = String(raw.agent ?? raw.bot_id ?? defaultAgent ?? "").trim().toLowerCase();
  if (TICKET_ID_RE.test(agent)) return { error: `"${agent}" looks like a ticket id, not a bot id` };
  if (!agent) return { error: `hub block of type ${raw.type} has no "agent"` };
  const entities = toList(raw.entities ?? raw.entity_keys);
  // Missing or non-numeric ("not shown") → undefined: never invent a number.
  const num = (v: unknown) => {
    if (v == null || v === "") return undefined;
    const n = Number(typeof v === "string" ? v.replace(/[%$\s]/g, "") : v);
    return Number.isFinite(n) ? n : undefined;
  };
  switch (raw.type) {
    case "claim":
      if (!entities.length) return { error: "claim needs entities" };
      return { type: "claim", agent, entities, ttl_minutes: num(raw.ttl_minutes), note: raw.note };
    case "release":
      return { type: "release", agent, entities: raw.all || !entities.length ? "all" : entities };
    case "checkpoint": case "done": case "blocked": case "note":
      return { type: raw.type, agent, body: String(raw.body ?? raw.summary ?? raw.type), entities, items_done: num(raw.items_done) };
    case "usage": {
      const u = {
        type: "usage" as const, agent, mode: raw.mode === "period" ? "period" as const : "daily_totals" as const,
        input_tokens: num(raw.input_tokens ?? raw.input), output_tokens: num(raw.output_tokens ?? raw.output),
        cache_read_tokens: num(raw.cache_read_tokens), cache_write_tokens: num(raw.cache_write_tokens),
        total_tokens: num(raw.total_tokens ?? raw.tokens ?? raw.total), cost_usd: num(raw.cost_usd),
        items_done: num(raw.items_done), share_pct: num(raw.share_pct), model: raw.model,
        period_start: raw.period_start, period_end: raw.period_end, day: raw.day,
        period: raw.period === "week" ? "week" as const : undefined,
      };
      if (u.day != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(u.day))) return { error: "day must be YYYY-MM-DD" };
      if (u.share_pct != null && (!Number.isFinite(u.share_pct) || u.share_pct < 0 || u.share_pct > 100)) return { error: "share_pct must be between 0 and 100" };
      const counts = [u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens, u.total_tokens];
      // A bot that can't see its own tokens reports only items_done; its account's orchestrator reports the tokens.
      if (counts.every((v) => v == null) && u.items_done == null && u.share_pct == null) return { error: "usage block needs a token count, share_pct or items_done" };
      if (u.items_done != null && (!Number.isFinite(u.items_done) || u.items_done < 0)) return { error: "items_done must be a non-negative number" };
      if (counts.some((v) => v != null && (!Number.isFinite(v) || v < 0))) return { error: "usage token counts must be non-negative numbers" };
      return u;
    }
    case "account_usage": {
      const a = {
        type: "account_usage" as const, agent, weekly_used_pct: num(raw.weekly_used_pct), on_demand_usd: num(raw.on_demand_usd),
        resets_at: parseWhen(raw.resets_at) ?? undefined, note: raw.note ? String(raw.note) : undefined,
        period_start: raw.period_start ? (parseWhen(raw.period_start) ?? undefined)?.slice(0, 10) : undefined,
        on_demand_resets_at: parseWhen(raw.on_demand_resets_at) ?? undefined, as_of: parseWhen(raw.as_of) ?? undefined,
      };
      if (raw.resets_at && !a.resets_at) return { error: `resets_at "${raw.resets_at}" is not a date-time` };
      if (a.weekly_used_pct == null && a.on_demand_usd == null) return { error: "account_usage needs weekly_used_pct or on_demand_usd" };
      if (a.weekly_used_pct != null && (!Number.isFinite(a.weekly_used_pct) || a.weekly_used_pct < 0)) return { error: "weekly_used_pct must be >= 0" };
      if (a.on_demand_usd != null && (!Number.isFinite(a.on_demand_usd) || a.on_demand_usd < 0)) return { error: "on_demand_usd must be >= 0" };
      if (a.resets_at && Number.isNaN(Date.parse(a.resets_at))) return { error: "resets_at must be an ISO date-time" };
      return a;
    }
    case "ack":
      if (!Number.isInteger(Number(raw.directive))) return { error: "ack needs a numeric directive id" };
      return { type: "ack", agent, directive: Number(raw.directive), note: raw.note };
    case "remember":
      if (!raw.key || !raw.value) return { error: "remember needs key and value" };
      return { type: "remember", agent, scope: raw.scope, key: String(raw.key), value: String(raw.value), kind: raw.kind };
    case "manual_action":
    case "decision": {
      // A question for the owner's decisions queue (Mission Control). Options: [{key,label,detail}] or plain strings.
      // manual_action (or kind "task") = a to-do only the owner (by hand) or the engineers can do: buttons Done / Not needed.
      const task = raw.type === "manual_action" || raw.kind === "task";
      const title = String(raw.title ?? raw.question ?? raw.action ?? "").trim();
      if (!title) return { error: task ? "manual_action needs a title (the action for the owner)" : "decision needs a title (the question for the owner)" };
      const options = Array.isArray(raw.options) ? raw.options.filter((o: unknown) => typeof o === "string" || (o && typeof o === "object")) : undefined;
      // Links: [{label,url}] or plain URL strings; bots also put URLs in `urls`.
      const linkList = [...(Array.isArray(raw.links) ? raw.links : []), ...(Array.isArray(raw.urls) ? raw.urls : [])]
        .map((l: any) => typeof l === "string" ? { label: l, url: l } : l && typeof l.url === "string" ? { label: String(l.label ?? l.url), url: String(l.url) } : null)
        .filter((l: any, i: number, a: any[]): l is { label: string; url: string } => !!l && /^https?:\/\//.test(l.url) && a.findIndex((x: any) => x?.url === l.url) === i);
      const links = linkList.length ? linkList : undefined;
      return { type: "decision", agent, title, context: blockText(raw.context), options, links,
        recommended: raw.recommended != null ? String(raw.recommended) : undefined, category: raw.category ? String(raw.category) : undefined,
        priority: raw.priority ? String(raw.priority) : undefined, ticket: raw.ticket ? String(raw.ticket) : undefined,
        dedupe_key: raw.dedupe_key ? String(raw.dedupe_key) : undefined,
        ...(task ? { kind: "task" as const, owner: raw.owner === "engineers" ? "engineers" as const : "owner" as const,
          follow_up: raw.follow_up != null ? String(raw.follow_up) : undefined,
          context: blockText(raw.instructions) ?? blockText(raw.context) } : {}) };
    }
    case "decision_done": {
      const id = Number(String(raw.id ?? raw.decision ?? "").replace(/^D-/i, ""));
      if (!Number.isInteger(id) || id <= 0) return { error: "decision_done needs the numeric decision id" };
      return { type: "decision_done", agent, id, note: raw.note != null ? String(raw.note) : undefined };
    }
    default:
      return { error: `unknown hub block type ${JSON.stringify(raw.type)}` };
  }
}

/** Free text from a block field that bots send as a string, a list of strings or a list of objects (one line each). */
function blockText(v: unknown): string | undefined {
  if (v == null || v === "") return undefined;
  if (typeof v !== "object") return String(v);
  const line = (x: unknown): string => x == null ? "" : typeof x !== "object" ? String(x)
    : Object.entries(x as Record<string, unknown>).filter(([, val]) => val != null && val !== "")
      .map(([k, val]) => `${k}: ${typeof val === "object" ? JSON.stringify(val) : String(val)}`).join(" · ");
  return Array.isArray(v) ? v.map((x, i) => `${i + 1}. ${line(x)}`).join("\n") : line(v);
}

const toList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
