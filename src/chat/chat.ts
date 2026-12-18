/**
 * Chat between the owner, the Claude orchestrator and the Grok orchestrators.
 *
 * Grok orchestrators only live in Linear, so each Grok account has one fixed "channel" ticket in BOT. A chat message
 * for a Grok is mirrored there as a `**HUB CHAT #n**` comment (that comment is what wakes its routine); whatever the
 * Grok orchestrator writes on its channel ticket comes back into the chat. A paused account (deliver = false) keeps
 * its messages in a queue until the owner re-enables it.
 */
import type { Hub } from "../core/hub.js";
import { json } from "../core/util.js";
import { findBotId, isHubDirective } from "../linear/parse.js";
import type { TicketRouter } from "./assign.js";
import { OWNER, OWNER_NAME } from "../core/owner.js";

export type Participant = string; // the owner's handle (OWNER_HANDLE), "claude", or a Grok account email
export interface ChatMessage {
  id: number;
  ts: Date;
  author: Participant;
  author_kind: "human" | "claude" | "grok" | "system";
  recipients: Participant[];
  text: string;
  deliveries: Record<string, { status: "posted" | "queued" | "failed" | "held"; comment_id?: string; at?: string; reason?: string; wake?: "ok" | "failed" | "none"; wake_error?: string; via?: string; agent_id?: string; run_id?: string; standby?: boolean }>;
  source: string;
  meta?: Record<string, unknown>;
}
/**
 * transport "linear" = Grok orchestrator on a channel ticket; "cursor" = Cursor Cloud Agent (account = its Bot ID);
 * "linear-bot" = a bot with no API that reads its own channel ticket (ChatGPT Dot; account = its Bot ID). It posts as the
 * owner's Linear user, so its replies are recognised by their `Bot ID:` line.
 * "linear-app" = a Linear app agent (e.g. a shared team agent; account = its hub name, see Hub.linearApps): one comment thread on its channel
 * ticket, replies recognised by its Linear user.
 */
export interface Channel { account: string; label: string; ticket: string | null; deliver: boolean; transport?: string }
export type Delivery = ChatMessage["deliveries"][string];
/** Bots that only get chat messages that name them: an "everyone" message would spend their quota for nothing. */
export const NAMED_ONLY = new Set(["cursor", "linear-bot", "linear-app"]);
/** Sends a chat message to a Cursor bot (src/cursor/bridge.ts). */
export interface CursorTransport { deliver(msg: ChatMessage, ch: Channel, from: string, to: string): Promise<Delivery> }

/**
 * Webhook of a Grok orchestrator routine. Grok routines don't start on Linear comments, so after posting a chat
 * message on the channel ticket the hub calls this to wake the routine right away.
 * auth: "bearer" → Authorization: Bearer <key>; "header:<Name>" → <Name>: <key>; "query:<param>" → ?<param>=<key>; "none".
 */
export interface Webhook { url: string; key?: string; auth?: string }
export type WebhookCaller = (wh: Webhook, payload: unknown) => Promise<void>;

export const callWebhook: WebhookCaller = async (wh, payload) => {
  const auth = (wh.auth || "bearer").trim();
  const headers: Record<string, string> = { "content-type": "application/json" };
  let url = wh.url;
  if (wh.key) {
    if (auth.toLowerCase() === "bearer") headers.authorization = `Bearer ${wh.key}`;
    else if (auth.toLowerCase().startsWith("header:")) headers[auth.slice(7).trim()] = wh.key;
    else if (auth.toLowerCase().startsWith("query:")) url += (url.includes("?") ? "&" : "?") + encodeURIComponent(auth.slice(6).trim()) + "=" + encodeURIComponent(wh.key);
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload), signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } finally {
    clearTimeout(t);
  }
};

/** "Grok 4.7" → "grok47": how a label with spaces or dots is @mentioned. */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, "");

const MIRROR_RE = /^\s*\*\*HUB CHAT #\d+\*\*/;

export class Chat {
  /** Called after a message is stored (used to start the Claude runner on the owner's messages). */
  onMessage: ((m: ChatMessage) => void) | null = null;

  /** Webhooks per Grok account email (from .env); calls are made only right after a successful delivery. */
  webhooks: Record<string, Webhook> = {};
  /** Pause between posting the Linear comment and waking the routine, so the routine surely sees the comment. */
  wakeDelayMs = 3000;

  /** Cursor Cloud Agents transport, set when CURSOR_API_KEY is configured. */
  cursor: CursorTransport | null = null;

  /** Routes the tickets the owner gives a bot in the chat (assignee + bot label in Linear, src/chat/assign.ts). */
  router: TicketRouter | null = null;

  constructor(private hub: Hub, private webhookCaller: WebhookCaller = callWebhook) {}

  // ───────────── channels ─────────────

  async channels(): Promise<Channel[]> {
    return this.hub.db.query<Channel>(`SELECT account, label, ticket, deliver, transport FROM chat_channels ORDER BY transport DESC, label`);
  }

  async setChannel(c: { account: string; label: string; ticket?: string | null; deliver?: boolean; transport?: "linear" | "cursor" | "linear-bot" | "linear-app" }) {
    await this.hub.db.query(
      `INSERT INTO chat_channels (account, label, ticket, deliver, transport) VALUES ($1,$2,$3,COALESCE($4,true),COALESCE($5,'linear'))
       ON CONFLICT (account) DO UPDATE SET label = EXCLUDED.label, ticket = COALESCE(EXCLUDED.ticket, chat_channels.ticket),
         deliver = COALESCE($4, chat_channels.deliver), transport = COALESCE($5, chat_channels.transport)`,
      [c.account.toLowerCase(), c.label, c.ticket?.toUpperCase() ?? null, c.deliver ?? null, c.transport ?? null],
    );
  }

  /** Pause or resume delivery to a Grok account. Resuming posts the queued messages, oldest first. */
  async setDeliver(account: string, deliver: boolean): Promise<number> {
    await this.hub.db.query(`UPDATE chat_channels SET deliver = $2 WHERE account = $1`, [account.toLowerCase(), deliver]);
    if (!deliver) return 0;
    return this.flushQueue(account.toLowerCase());
  }

  private async channelByTicket(ticket: string): Promise<Channel | null> {
    const [c] = await this.hub.db.query<Channel>(`SELECT account, label, ticket, deliver, transport FROM chat_channels WHERE ticket = $1`, [ticket.toUpperCase()]);
    return c ?? null;
  }

  /** Display name of a participant: OWNER_NAME, Claude, Grok1, Grok2. */
  async nameOf(p: Participant, channels?: Channel[]): Promise<string> {
    if (p === OWNER) return OWNER_NAME;
    if (p === "claude") return "Claude";
    const ch = (channels ?? (await this.channels())).find((c) => c.account === p);
    return ch?.label ?? p.split("@")[0];
  }

  /** Accepts "grok1"/"Grok2"/labels/emails/"claude"/"owner"/"all"; returns participant ids ([] = everyone). */
  async resolveRecipients(to: string[] | undefined): Promise<Participant[]> {
    if (!to?.length) return [];
    const channels = await this.channels();
    const out = new Set<Participant>();
    for (const raw of to) {
      const t = raw.trim().toLowerCase().replace(/^@/, "");
      if (t === "all" || t === "everyone" || t === "tutti") return [];
      if (t === "claude" || t === OWNER) { out.add(t); continue; }
      const ch = channels.find((c) => c.label.toLowerCase() === t || slug(c.label) === slug(t) || c.account === t || c.account.split("@")[0] === t);
      if (!ch) throw new Error(`Unknown chat participant "${raw}". Use: ${["claude", OWNER, ...channels.map((c) => c.label)].join(", ")}, all`);
      out.add(ch.account);
    }
    return [...out];
  }

  // ───────────── messages ─────────────

  /**
   * Post a message. `hold: true` (Claude's review digests): the message is NOT posted to the Grok channel and wakes
   * nobody; it goes out together with the owner's next message to that Grok, or when he clicks "Send now".
   */
  async post(m: { author: Participant; kind: ChatMessage["author_kind"]; text: string; recipients?: Participant[]; source?: string; sourceRef?: string; ts?: Date; meta?: Record<string, unknown>; hold?: boolean }) {
    const recipients = m.recipients ?? [];
    const rows = await this.hub.db.query<ChatMessage>(
      `INSERT INTO chat_messages (author, author_kind, recipients, text, source, source_ref, ts, meta)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,COALESCE($7::timestamptz, now()),$8::jsonb)
       ON CONFLICT (source_ref) DO NOTHING RETURNING *`,
      [m.author, m.kind, json(recipients), m.text.trim(), m.source ?? "hub", m.sourceRef ?? null, m.ts?.toISOString() ?? null, json({ ...(m.meta ?? {}), ...(m.hold ? { hold: true } : {}) })],
    );
    const msg = rows[0];
    if (!msg) return null; // duplicate (already ingested)
    // Before delivery, so the bot already finds its label and assignee on the ticket when the message wakes it.
    if (this.router && msg.author === OWNER && msg.author_kind === "human" && msg.source !== "linear") {
      try {
        const note = await this.router.fromChat(msg, await this.channels());
        if (note) await this.post({ author: OWNER, kind: "system", text: note, meta: { routing_for: msg.id } });
      } catch (e) {
        console.error("[chat] ticket routing failed:", (e as Error).message);
      }
    }
    await this.deliver(msg);
    const [fresh] = await this.hub.db.query<ChatMessage>(`SELECT * FROM chat_messages WHERE id = $1`, [msg.id]);
    this.onMessage?.(fresh);
    return fresh;
  }

  /** Grok accounts a message goes to: the ones addressed, or all Groks for an "everyone" message — never its author. */
  private async grokTargets(msg: ChatMessage): Promise<Channel[]> {
    const channels = await this.channels();
    // A message that came from Linear is already on its channel ticket: it is never posted back, and reaches
    // another Grok only when it names it explicitly (prevents echo loops).
    if (msg.source === "linear") return channels.filter((c) => msg.recipients.includes(c.account) && c.account !== msg.author);
    // Cursor bots and Dots only get messages that name them: an "everyone" message would spend their quota for nothing.
    const targets = msg.recipients.length ? channels.filter((c) => msg.recipients.includes(c.account)) : channels.filter((c) => !NAMED_ONLY.has(c.transport ?? "linear"));
    // A Grok's message reaches the other Grok only when it names it explicitly.
    return targets.filter((c) => c.account !== msg.author && (msg.author_kind !== "grok" || msg.recipients.includes(c.account)));
  }

  private async deliver(msg: ChatMessage) {
    // System notes (pause/resume, runner errors) stay in the hub: they must never wake a Grok routine.
    if (msg.author_kind === "system") return;
    const channels = await this.channels();
    const fromOwner = msg.author === OWNER && msg.author_kind === "human" && msg.source !== "linear";
    for (const ch of await this.grokTargets(msg)) {
      if (msg.meta?.hold) await this.setDelivery(msg.id, ch.account, { status: "held", reason: "goes with your next message" });
      else if (!this.reachable(ch)) await this.setDelivery(msg.id, ch.account, { status: "queued", reason: ch.transport === "cursor" ? "Cursor API not configured" : "no channel ticket" });
      else if (!ch.deliver) await this.setDelivery(msg.id, ch.account, { status: "queued", reason: `${ch.label} paused` });
      else {
        // The owner is waking this Grok anyway: held digests go first, without a wake-up of their own.
        if (fromOwner) await this.releaseHeld(ch, channels);
        await this.send(msg, ch, channels);
      }
    }
  }

  /** Post the messages held for a Grok (oldest first) without waking it; returns how many. */
  private async releaseHeld(ch: Channel, channels: Channel[]): Promise<number> {
    const held = await this.hub.db.query<ChatMessage>(
      `SELECT * FROM chat_messages WHERE deliveries->$1->>'status' = 'held' ORDER BY id`, [ch.account],
    );
    for (const m of held) await this.send(m, ch, channels, false);
    return held.length;
  }

  private reachable(ch: Channel): boolean {
    return ch.transport === "cursor" ? Boolean(this.cursor) : Boolean(ch.ticket);
  }

  /** Deliver one message to one channel: Linear comment (+ webhook) for a Grok, Cloud Agents API for a Cursor bot. */
  private async send(msg: ChatMessage, ch: Channel, channels: Channel[], wakeUp = true) {
    if (ch.transport !== "cursor") return this.postToLinear(msg, ch, channels, wakeUp);
    const from = await this.nameOf(msg.author, channels);
    const to = msg.recipients.length ? (await Promise.all(msg.recipients.map((r) => this.nameOf(r, channels)))).join(", ") : "everyone";
    let d: Delivery;
    try {
      d = await this.cursor!.deliver(msg, ch, from, to);
    } catch (e) {
      d = { status: "failed", reason: (e as Error).message.slice(0, 200) };
    }
    await this.setDelivery(msg.id, ch.account, d);
  }

  /**
   * Standby (src/chat/standby.ts): hand a message meant for Claude to a Cursor bot standing in for it, with `note` on
   * top. Recorded as a delivery of the original message to that bot (`standby: true`). False when it can't be sent.
   */
  async relay(msg: ChatMessage, account: string, note: string): Promise<boolean> {
    const channels = await this.channels();
    const ch = channels.find((c) => c.account === account);
    if (!ch || ch.transport !== "cursor" || !this.cursor) return false;
    if (!ch.deliver) { await this.setDelivery(msg.id, account, { status: "queued", reason: `${ch.label} paused`, standby: true }); return false; }
    const from = await this.nameOf(msg.author, channels);
    const copy: ChatMessage = { ...msg, text: `${note}\n\n---\n\n${msg.text}`, meta: { ...(msg.meta ?? {}), standby: true } };
    let d: Delivery;
    try {
      d = await this.cursor.deliver(copy, ch, from, `Claude (${ch.label} standing in)`);
    } catch (e) {
      d = { status: "failed", reason: (e as Error).message.slice(0, 200) };
    }
    await this.setDelivery(msg.id, account, { ...d, standby: true });
    return d.status === "posted";
  }

  /** "Send now" on a held message: post it to its Grok(s) and wake them. */
  async sendHeld(id: number): Promise<number> {
    const [m] = await this.hub.db.query<ChatMessage>(`SELECT * FROM chat_messages WHERE id = $1`, [id]);
    if (!m) return 0;
    const channels = await this.channels();
    let sent = 0;
    for (const [account, d] of Object.entries(m.deliveries ?? {})) {
      if (d.status !== "held") continue;
      const ch = channels.find((c) => c.account === account);
      if (!ch || !this.reachable(ch)) continue;
      if (!ch.deliver) { await this.setDelivery(m.id, account, { status: "queued", reason: `${ch.label} paused` }); continue; }
      await this.send(m, ch, channels);
      sent++;
    }
    return sent;
  }

  private async postToLinear(msg: ChatMessage, ch: Channel, channels: Channel[], wakeUp = true) {
    if (!this.hub.notifier) return this.setDelivery(msg.id, ch.account, { status: "queued", reason: "Linear not configured" });
    const from = await this.nameOf(msg.author, channels);
    const to = msg.recipients.length ? (await Promise.all(msg.recipients.map((r) => this.nameOf(r, channels)))).join(", ") : "everyone";
    const body = [
      `**HUB CHAT #${msg.id}** · ${from} → ${to}`,
      "",
      msg.text,
      "",
      `_Agents Hub chat (${OWNER_NAME}, Claude, ${channels.map((c) => c.label).join(", ")}). Reply on this ticket; start with @claude or @${OWNER} to address one of us, otherwise everyone reads it._`,
    ].join("\n");
    let commentId: string | null = null;
    try {
      const app = ch.transport === "linear-app" ? this.hub.linearApps.find((x) => x.id === ch.account) : undefined;
      if (ch.transport === "linear-app" && !app) throw new Error(`${ch.label} is not configured in LINEAR_BOTS`);
      commentId = app ? await this.hub.postToLinearApp(app, body) : await this.hub.notifier.postComment(ch.ticket!, body);
      if (commentId) await this.hub.db.query(`INSERT INTO own_comments (comment_id, ticket) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [commentId, ch.ticket]);
    } catch (e) {
      await this.setDelivery(msg.id, ch.account, { status: "failed", reason: (e as Error).message.slice(0, 200) });
      return;
    }
    // The comment alone doesn't start a Grok routine: wake it through its webhook when one is configured.
    const wh = this.webhooks[ch.account];
    let wake: "ok" | "failed" | "none" = "none", wakeError: string | undefined;
    if (wh?.url && wakeUp) {
      if (this.wakeDelayMs > 0) await new Promise((r) => setTimeout(r, this.wakeDelayMs));
      try {
        await this.webhookCaller(wh, { event: "hub_chat_message", ticket: ch.ticket, message_id: msg.id, from, to, text: msg.text });
        wake = "ok";
      } catch (e) {
        wake = "failed";
        wakeError = (e as Error).message.slice(0, 200);
      }
    }
    await this.setDelivery(msg.id, ch.account, {
      status: "posted", comment_id: commentId ?? undefined, at: new Date().toISOString(), wake, ...(wakeError ? { wake_error: wakeError } : {}),
    });
  }

  private async setDelivery(id: number, account: string, d: ChatMessage["deliveries"][string]) {
    await this.hub.db.query(
      `UPDATE chat_messages SET deliveries = deliveries || jsonb_build_object($2::text, $3::jsonb) WHERE id = $1`,
      [id, account, json(d)],
    );
  }

  private async flushQueue(account: string): Promise<number> {
    const channels = await this.channels();
    const ch = channels.find((c) => c.account === account);
    if (!ch || !this.reachable(ch) || !ch.deliver) return 0;
    const queued = await this.hub.db.query<ChatMessage>(
      `SELECT * FROM chat_messages WHERE deliveries->$1->>'status' IN ('queued','failed') ORDER BY id`, [account],
    );
    let sent = 0;
    for (const m of queued) {
      // Re-check with today's rules: system notes and Linear echoes are dropped, not delivered.
      const stillTarget = m.author_kind !== "system" && (await this.grokTargets(m)).some((c) => c.account === account);
      if (stillTarget) { await this.send(m, ch, channels); sent++; }
      else await this.hub.db.query(`UPDATE chat_messages SET deliveries = deliveries - $2 WHERE id = $1`, [m.id, account]);
    }
    return sent;
  }

  async list(opts: { sinceId?: number; limit?: number } = {}) {
    const rows = await this.hub.db.query<ChatMessage>(
      `SELECT * FROM (SELECT * FROM chat_messages WHERE id > $1 ORDER BY id DESC LIMIT $2) x ORDER BY id`,
      [opts.sinceId ?? 0, Math.min(opts.limit ?? 100, 500)],
    );
    const channels = await this.channels();
    return Promise.all(rows.map(async (m) => ({
      ...m,
      author_name: await this.nameOf(m.author, channels),
      recipient_names: await Promise.all(m.recipients.map((r) => this.nameOf(r, channels))),
    })));
  }

  // ───────────── Linear → chat ─────────────

  /**
   * A comment on a channel ticket. Written by the channel's account user = its Grok orchestrator; by another of
   * The owner's users = the owner himself. Our own mirror comments are skipped. Leading @mentions pick the recipients.
   */
  async ingestLinearComment(ticket: string, c: { id: string; body: string; created_at: string; author_email: string | null }, myAccounts: string[]) {
    const ch = await this.channelByTicket(ticket);
    if (!ch || !c.body || MIRROR_RE.test(c.body) || !c.author_email) return null;
    // A HUB DIRECTIVE is an instruction to a bot posted by the hub, never a chat message (it is signed with the owner's account).
    if (isHubDirective(c.body)) return null;
    // A comment the hub posted itself (even if edited later) is never a new message.
    const own = await this.hub.db.query(
      `SELECT 1 FROM own_comments WHERE comment_id = $1
       UNION ALL SELECT 1 FROM chat_messages m, jsonb_each(m.deliveries) d WHERE d.value->>'comment_id' = $1 LIMIT 1`, [c.id],
    );
    if (own.length) return null;
    const email = c.author_email.toLowerCase();
    let author: Participant, kind: ChatMessage["author_kind"];
    const byBot = ch.transport === "linear-bot" ? findBotId(c.body) === ch.account
      : ch.transport === "linear-app" ? this.hub.linearApps.some((x) => x.id === ch.account && x.email === email)
      : email === ch.account;
    if (byBot) { author = ch.account; kind = "grok"; }
    else if (myAccounts.includes(email)) { author = OWNER; kind = "human"; }
    else return null;
    const { recipients, text } = await this.parseMentions(c.body);
    return this.post({ author, kind, text, recipients, source: "linear", sourceRef: `linear:${c.id}`, ts: new Date(c.created_at) });
  }

  async parseMentions(body: string): Promise<{ recipients: Participant[]; text: string }> {
    const channels = await this.channels();
    const names: Record<string, Participant> = { claude: "claude", [OWNER]: OWNER };
    // "Grok 4.7" is mentioned as @grok47 (or by its Bot ID).
    for (const ch of channels) { names[ch.account.split("@")[0]] = ch.account; names[slug(ch.label)] = ch.account; names[ch.label.toLowerCase()] = ch.account; }
    const recipients = new Set<Participant>();
    let text = body.trim();
    // Grok replies often start with a "Bot ID: grok-owner" line before the @mentions.
    const botLine = text.match(/^bot\s*id\s*[:=][^\n]*\n+/i);
    if (botLine) text = text.slice(botLine[0].length).trim();
    let m: RegExpMatchArray | null;
    while ((m = text.match(/^@([a-z0-9-]+)[\s,:]*/i)) && names[m[1].toLowerCase()]) {
      recipients.add(names[m[1].toLowerCase()]);
      text = text.slice(m[0].length);
    }
    // Mentions later in the text count too ("… done. @claude / Grok1: are they finished?"): an @name anywhere
    // (not inside an email or a word), plus names chained to it with "/", "," or "and".
    for (const mm of text.matchAll(/(^|[\s(])@([a-z0-9-]+)((?:\s*(?:\/|,|&|and)\s*@?[a-z0-9-]+)*)/gi)) {
      for (const n of [mm[2], ...mm[3].split(/\s*(?:\/|,|&|\band\b)\s*/i)]) {
        const key = n.replace(/^@/, "").toLowerCase();
        if (key && names[key]) recipients.add(names[key]);
      }
    }
    return { recipients: [...recipients], text: text.trim() || body.trim() };
  }
}
