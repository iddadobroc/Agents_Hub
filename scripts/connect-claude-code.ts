/**
 * Make Claude Code sessions opened in a folder act as a hub agent (token goes into <dir>/.mcp.json, never printed).
 *   npm run connect -- claude-orchestrator                      (this folder, orchestrator)
 *   npm run connect -- claude-founders-1 --dir workers/founders-1  (a worker folder; gets a worker CLAUDE.md)
 * Works whether the hub is running (calls its local API) or stopped (writes the database directly).
 */
import path from "node:path";
import { config } from "../src/config.js";
import { openDb } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { connectFolder } from "../src/core/connect.js";

const args = process.argv.slice(2);
const name = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--"))) || "claude-orchestrator";
const opt = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const dir = path.resolve(opt("--dir") ?? (name.includes("orchestrator") ? "." : path.join("workers", name)));
const role = (opt("--role") as "worker" | "orchestrator" | undefined) ?? (name.includes("orchestrator") ? "orchestrator" : "worker");

let result: unknown;
const running = await fetch(`${config.baseUrl}/healthz`).then((r) => r.ok).catch(() => false);
if (running) {
  const res = await fetch(`${config.baseUrl}/api/connect`, {
    method: "POST", headers: { "content-type": "application/json", "x-agents-hub": "cli" }, body: JSON.stringify({ name, role, dir }),
  });
  result = await res.json();
  if (!res.ok) { console.error(result); process.exit(1); }
} else {
  const db = await openDb({ url: config.databaseUrl, dir: config.pgliteDir });
  result = await connectFolder(new Hub(db), { name, role, dir, baseUrl: config.baseUrl });
  await db.close();
}
console.log("Connected:", result, "\nOpen a new Claude Code session in that folder to use it.");
