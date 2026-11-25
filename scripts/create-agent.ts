/**
 * Register an agent and print its MCP token (once).
 *   npm run agent:create -- claude-orchestrator --role orchestrator --owner "Davide Corbo"
 *   npm run agent:create -- claude-founders-1 --budget 3000000
 * Stop the hub first when using the embedded database (PGlite allows one process at a time),
 * or use the Agents page of the dashboard instead.
 */
import { config } from "../src/config.js";
import { openDb } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";

const args = process.argv.slice(2);
const name = args.find((a) => !a.startsWith("--"));
const opt = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
if (!name) {
  console.error("usage: npm run agent:create -- <name> [--role worker|orchestrator] [--owner NAME] [--budget TOKENS]");
  process.exit(1);
}

const db = await openDb({ url: config.databaseUrl, dir: config.pgliteDir });
const hub = new Hub(db);
const existing = await hub.agentByName(name);
const { agent, token } = existing
  ? { agent: existing, token: await hub.rotateToken(existing.id) }
  : await hub.createAgent({
      name, role: opt("--role") === "orchestrator" ? "orchestrator" : "worker", owner: opt("--owner"),
      daily_token_budget: opt("--budget") ? Number(opt("--budget")) : undefined,
    });
await db.close();

console.log(`${existing ? "New token for" : "Created"} ${agent.name} (${agent.kind}, ${agent.role})`);
console.log(`Token (shown once): ${token}`);
console.log(`\nClaude Code:\n  claude mcp add --scope user --transport http agents-hub ${config.baseUrl}/mcp --header "Authorization: Bearer ${token}"`);
