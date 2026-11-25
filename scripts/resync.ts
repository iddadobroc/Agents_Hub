/**
 * Re-read Linear from N hours ago on the next hub start (idempotent: already-applied comments are skipped,
 * but ticket fields and bot accounts are refreshed). Stop the hub first.
 *   npm run resync -- 72
 */
import { config } from "../src/config.js";
import { openDb } from "../src/db/client.js";

const hours = Number(process.argv[2] ?? 24);
const db = await openDb({ url: config.databaseUrl, dir: config.pgliteDir });
const cursor = new Date(Date.now() - hours * 3600e3).toISOString();
await db.query(`INSERT INTO kv (key, value) VALUES ('linear:cursor', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [cursor]);
await db.close();
console.log(`Next hub start re-reads Linear from ${cursor}.`);
