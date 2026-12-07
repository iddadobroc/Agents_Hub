import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Linear webhooks (https://linear.app/developers/webhooks). A delivery is only a nudge: the hub re-reads the issue
 * through the API and runs the same idempotent ingest as the poller, so the payload's shape barely matters and a
 * forged or replayed event can at most make the hub re-read a ticket.
 */

/** `Linear-Signature` is the hex HMAC-SHA256 of the raw body with the webhook's signing secret. */
export function verifyLinearSignature(secret: string, rawBody: string | Uint8Array, signature: string | null | undefined): boolean {
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let given: Buffer;
  try { given = Buffer.from(signature.trim(), "hex"); } catch { return false; }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface LinearWebhookEvent {
  type: string;
  action: string;
  /** Linear id (UUID) of the issue the event is about, or null for events the hub doesn't follow. */
  issueId: string | null;
  /** When the change happened (falls back to the delivery time). */
  at: Date;
  webhookTimestamp: number | null;
}

/** Issue and Comment events point at an issue; everything else (labels, projects, reactions…) is ignored. */
export function parseLinearWebhook(body: any): LinearWebhookEvent {
  const type = String(body?.type ?? "");
  const action = String(body?.action ?? "");
  const data = body?.data ?? {};
  let issueId: string | null = null;
  if (type === "Issue" && action !== "remove") issueId = data.id ?? null;
  else if (type === "Comment") issueId = data.issueId ?? data.issue?.id ?? null;
  const ts = Number(body?.webhookTimestamp);
  const created = Date.parse(data.updatedAt ?? body?.createdAt ?? "");
  return {
    type, action, issueId: issueId ? String(issueId) : null,
    at: new Date(Number.isFinite(created) ? created : Number.isFinite(ts) ? ts : Date.now()),
    webhookTimestamp: Number.isFinite(ts) ? ts : null,
  };
}

export interface WebhookTarget {
  /** Re-read these issues (Linear ids) with comments updated after `since`, ingest them, and note the delivery. */
  ingestIssues(ids: string[], since: Date): Promise<unknown>;
  noteWebhook(at?: Date): void;
}

export interface WebhookReceiverOptions {
  secret: string;
  /** Linear recommends refusing deliveries more than a minute away from our clock (replay guard). */
  maxSkewMs?: number;
  /** Bursts (a bot posting CLAIM + CHECKPOINT, label edits) are batched into one read per issue. */
  debounceMs?: number;
  now?: () => number;
}

/** Validates deliveries and batches the issue ids they name. `handle` never waits for the Linear API (5s limit). */
export class LinearWebhookReceiver {
  private pending = new Map<string, Date>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  stats = { accepted: 0, rejected: 0, ignored: 0, lastAt: null as Date | null, lastError: null as string | null };

  constructor(private target: WebhookTarget, private opts: WebhookReceiverOptions) {}

  async handle(rawBody: string, signature: string | null | undefined): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = this.opts.now?.() ?? Date.now();
    if (!verifyLinearSignature(this.opts.secret, rawBody, signature)) {
      this.stats.rejected++;
      return { status: 401, body: { error: "bad signature" } };
    }
    let body: any;
    try { body = JSON.parse(rawBody); } catch { this.stats.rejected++; return { status: 400, body: { error: "invalid JSON" } }; }
    const ev = parseLinearWebhook(body);
    if (ev.webhookTimestamp == null || Math.abs(now - ev.webhookTimestamp) > (this.opts.maxSkewMs ?? 60e3)) {
      this.stats.rejected++;
      return { status: 401, body: { error: "stale or missing webhookTimestamp" } };
    }
    // A valid delivery proves the webhook path works, whatever the event: the poller can stay in fallback mode.
    this.stats.lastAt = new Date(now);
    this.target.noteWebhook(new Date(now));
    if (!ev.issueId) { this.stats.ignored++; return { status: 200, body: { ok: true, ignored: `${ev.type}.${ev.action}` } }; }
    this.stats.accepted++;
    const prev = this.pending.get(ev.issueId);
    if (!prev || ev.at < prev) this.pending.set(ev.issueId, ev.at);
    this.schedule();
    return { status: 200, body: { ok: true } };
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.opts.debounceMs ?? 1500);
  }

  /** Ingest everything queued so far (also used by tests and on shutdown). */
  async flush(): Promise<void> {
    if (this.flushing) { await this.flushing; if (!this.pending.size) return; }
    if (!this.pending.size) return;
    const batch = [...this.pending];
    this.pending.clear();
    // Comments edited or created a little before the event are included: ingest is idempotent per comment.
    const since = new Date(Math.min(...batch.map(([, at]) => at.getTime())) - 120e3);
    this.flushing = (async () => {
      try {
        await this.target.ingestIssues(batch.map(([id]) => id), since);
        this.stats.lastError = null;
      } catch (e) {
        // The fallback poll picks these up; keep the error visible in Mission Control.
        this.stats.lastError = (e as Error).message;
        console.error("[linear] webhook ingest failed:", (e as Error).message);
      }
    })();
    try { await this.flushing; } finally { this.flushing = null; }
  }

  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }
}
