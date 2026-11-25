/**
 * Imports exact token usage of local Claude Code sessions from ~/.claude/projects/<project>/<session>.jsonl.
 * No admin key needed: these are the transcripts Claude Code writes on this machine.
 *
 * Rows are aggregated per session and UTC hour and upserted (source_ref = cc:<session>:<hour>), so re-imports
 * of a growing transcript replace the hour totals instead of adding to them.
 * Attribution: an agent whose external_ids contain "claude-code:project:<project dir name>" gets that project's
 * usage; everything else goes to the default agent "claude-code-local".
 * Each row also gets a session_kind from the session's first prompt: "review" (scheduled orchestrator review),
 * "chat" (Mission Control chat reply), "orchestrator" (other sessions in the orchestrator folder), "worker"
 * (a connected worker folder) or "other" (any other Claude Code session).
 */
import { readdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";
import type { Hub } from "../core/hub.js";

/** USD per million tokens. Estimate only (API list prices; a subscription is billed differently). */
const PRICES: Record<string, { in: number; out: number; cacheRead: number }> = {
  "claude-fable-5-2": { in: 8, out: 40, cacheRead: 0.2 },
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cacheRead: 0.01 },
};

export function estimateCost(model: string | null, u: { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }): number | null {
  const p = model ? PRICES[model] : undefined;
  if (!p) return null;
  return (u.input * p.in + u.output * p.out + u.cacheRead * p.cacheRead + u.cacheWrite5m * p.in * 1.25 + u.cacheWrite1h * p.in * 2) / 1e6;
}

/** Bump to re-import every transcript once (e.g. after adding a column). */
const IMPORT_VERSION = "2";

/** Kind of session from its first prompt and the agent its folder maps to. */
export function sessionKind(firstPrompt: string, agentName: string): string {
  if (agentName === "claude-orchestrator") {
    const p = firstPrompt.trimStart();
    if (p.startsWith("<scheduled-task")) return "review";
    if (p.startsWith("You are claude-orchestrator, answering in the Agents Hub chat")) return "chat";
    return "orchestrator";
  }
  return agentName === "claude-code-local" ? "other" : "worker";
}

interface Bucket {
  session: string; project: string; hour: string; model: string | null;
  input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number;
}

export async function importClaudeCodeUsage(hub: Hub, opts: { root?: string; sinceDays?: number } = {}) {
  const root = opts.root ?? path.join(os.homedir(), ".claude", "projects");
  const since = Date.now() - (opts.sinceDays ?? 8) * 86400e3; // covers the weekly plan window
  const [ver] = await hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = 'ccimport:version'`);
  const reimport = ver?.value !== IMPORT_VERSION;
  let projects: string[] = [];
  try { projects = await readdir(root); } catch { return { files: 0, rows: 0 }; }

  const defaultAgent = await hub.ensureAgent("claude-code-local", { owner: "local" });
  let files = 0, rows = 0;

  for (const project of projects) {
    let entries: string[] = [];
    try { entries = (await readdir(path.join(root, project))).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
    for (const file of entries) {
      const full = path.join(root, project, file);
      const st = await stat(full).catch(() => null);
      if (!st || st.mtimeMs < since) continue;
      const stampKey = `ccimport:${project}/${file}`;
      const [prev] = await hub.db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [stampKey]);
      const stamp = `${st.size}:${Math.round(st.mtimeMs)}`;
      if (prev?.value === stamp && !reimport) continue;

      const { buckets, firstPrompt } = await readBuckets(full, project, since);
      const mapped = (await hub.agentByExternalId(`claude-code:project:${project}`)) ?? defaultAgent;
      const kind = sessionKind(firstPrompt, mapped.name);
      for (const b of buckets.values()) {
        const start = new Date(b.hour);
        await hub.recordUsage({
          agentId: mapped.id, externalActor: `claude-code:project:${project}`,
          periodStart: start, periodEnd: new Date(Math.min(Date.now(), start.getTime() + 3600e3)),
          input: b.input, output: b.output, cacheRead: b.cacheRead, cacheWrite: b.cacheWrite5m + b.cacheWrite1h,
          costUsd: estimateCost(b.model, b), model: b.model, source: "claude_code_local", sourceRef: `cc:${b.session}:${b.hour}`,
        });
        await hub.db.query(`UPDATE usage SET session_kind = $1 WHERE source = 'claude_code_local' AND source_ref = $2`, [kind, `cc:${b.session}:${b.hour}`]);
        rows++;
      }
      await hub.db.query(`INSERT INTO kv (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [stampKey, stamp]);
      files++;
    }
  }
  if (reimport) await hub.db.query(`INSERT INTO kv (key, value) VALUES ('ccimport:version', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [IMPORT_VERSION]);
  return { files, rows };
}

async function readBuckets(file: string, project: string, since: number): Promise<{ buckets: Map<string, Bucket>; firstPrompt: string }> {
  // A streamed message can be written several times with the same id: keep the last usage per message id.
  const perMessage = new Map<string, { ts: string; session: string; model: string | null; usage: any }>();
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let firstPrompt: string | null = null;
  for await (const line of rl) {
    if (firstPrompt === null && line.includes('"type":"user"')) {
      try {
        const d = JSON.parse(line);
        const c = d?.message?.content;
        const text = typeof c === "string" ? c : Array.isArray(c) ? c.find((x: any) => x?.type === "text")?.text : null;
        if (d?.type === "user" && typeof text === "string") firstPrompt = text.slice(0, 200);
      } catch { /* ignore */ }
    }
    if (!line.includes('"usage"')) continue;
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    const usage = d?.message?.usage;
    if (d?.type !== "assistant" || !usage || !d.timestamp) continue;
    if (Date.parse(d.timestamp) < since) continue;
    const id = d.message.id ?? d.requestId ?? `${d.timestamp}`;
    perMessage.set(id, { ts: d.timestamp, session: d.sessionId ?? path.basename(file, ".jsonl"), model: d.message.model ?? null, usage });
  }
  const buckets = new Map<string, Bucket>();
  for (const m of perMessage.values()) {
    const hour = m.ts.slice(0, 13) + ":00:00.000Z";
    const key = `${m.session}:${hour}`;
    const b = buckets.get(key) ?? { session: m.session, project, hour, model: m.model, input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    const u = m.usage;
    b.input += u.input_tokens ?? 0;
    b.output += u.output_tokens ?? 0;
    b.cacheRead += u.cache_read_input_tokens ?? 0;
    const cw1h = u.cache_creation?.ephemeral_1h_input_tokens;
    const cw5m = u.cache_creation?.ephemeral_5m_input_tokens;
    if (cw1h != null || cw5m != null) { b.cacheWrite1h += cw1h ?? 0; b.cacheWrite5m += cw5m ?? 0; }
    else b.cacheWrite5m += u.cache_creation_input_tokens ?? 0;
    b.model = m.model ?? b.model;
    buckets.set(key, b);
  }
  return { buckets, firstPrompt: firstPrompt ?? "" };
}
