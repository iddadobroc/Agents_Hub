/** The owner's "Pause Claude" switch in Mission Control: no automatic Claude runs (chat replies, scheduled review, delivery checks). */
import type { Db } from "../db/client.js";

const KEY = "claude:paused";

export async function isClaudePaused(db: Db): Promise<boolean> {
  const [r] = await db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [KEY]);
  return r?.value === "1";
}

export async function setClaudePaused(db: Db, paused: boolean): Promise<void> {
  await db.query(`INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [KEY, paused ? "1" : "0"]);
}

/** Model and effort for runs started by a Grok tagging @claude (Mission Control setting; null = hub default). */
export interface GrokReplySettings { model: string | null; effort: string | null }
const GROK_KEY = "claude:grok_reply";

export async function getGrokReplySettings(db: Db): Promise<GrokReplySettings> {
  const [r] = await db.query<{ value: string }>(`SELECT value FROM kv WHERE key = $1`, [GROK_KEY]);
  try { return { model: null, effort: null, ...(r ? JSON.parse(r.value) : {}) }; } catch { return { model: null, effort: null }; }
}

export async function setGrokReplySettings(db: Db, s: GrokReplySettings): Promise<void> {
  await db.query(`INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [GROK_KEY, JSON.stringify(s)]);
}
