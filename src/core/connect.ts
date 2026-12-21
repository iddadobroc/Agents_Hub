/**
 * Wire a folder so Claude Code sessions opened there act as a given hub agent:
 * writes .mcp.json (token inside, never printed), enables it in .claude/settings.local.json,
 * links the folder's Claude Code usage to the agent, and for workers drops a CLAUDE.md with the hub protocol.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Agent, Hub } from "./hub.js";

export const PROJECT_ROOT = path.resolve(".");
export const WORKERS_ROOT = path.join(PROJECT_ROOT, "workers");

/** Claude Code names a project's transcript folder after its path with every non-alphanumeric char → "-". */
export const claudeProjectKey = (dir: string) => path.resolve(dir).replace(/[^A-Za-z0-9]/g, "-");

export function allowedDir(dir: string): boolean {
  const abs = path.resolve(dir);
  return abs === PROJECT_ROOT || (abs.startsWith(WORKERS_ROOT + path.sep) && !abs.slice(WORKERS_ROOT.length + 1).includes(".."));
}

export async function connectFolder(hub: Hub, opts: { name: string; role?: "worker" | "orchestrator"; dir: string; baseUrl: string; owner?: string }) {
  const dir = path.resolve(opts.dir);
  if (!allowedDir(dir)) throw new Error(`Folder must be the project root or inside ${WORKERS_ROOT}`);
  mkdirSync(dir, { recursive: true });

  let agent: Agent | null = await hub.agentByName(opts.name);
  let token: string;
  if (agent) token = await hub.rotateToken(agent.id);
  else {
    const created = await hub.createAgent({ name: opts.name, role: opts.role ?? (opts.name.includes("orchestrator") ? "orchestrator" : "worker"), owner: opts.owner });
    agent = created.agent;
    token = created.token!;
  }
  await hub.linkExternalId(agent.id, `claude-code:project:${claudeProjectKey(dir)}`);

  const readJson = (p: string) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {});
  const mcpPath = path.join(dir, ".mcp.json");
  const mcp = readJson(mcpPath);
  mcp.mcpServers = { ...(mcp.mcpServers ?? {}), "agents-hub": { type: "http", url: `${opts.baseUrl}/mcp`, headers: { Authorization: `Bearer ${token}` } } };
  writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + "\n");

  mkdirSync(path.join(dir, ".claude"), { recursive: true });
  const settingsPath = path.join(dir, ".claude", "settings.local.json");
  const settings = readJson(settingsPath);
  settings.enabledMcpjsonServers = [...new Set([...(settings.enabledMcpjsonServers ?? []), "agents-hub"])];
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");

  const claudeMd = path.join(dir, "CLAUDE.md");
  if (agent.role === "worker" && !existsSync(claudeMd)) {
    const template = readFileSync(path.join(PROJECT_ROOT, "orchestrator", "worker-CLAUDE.md"), "utf8");
    // Team-specific worker rules live in orchestrator/worker-local.md (gitignored) and replace {{LOCAL_RULES}}.
    const localPath = path.join(PROJECT_ROOT, "orchestrator", "worker-local.md");
    const local = existsSync(localPath) ? readFileSync(localPath, "utf8").trim() : "";
    const text = template.replaceAll("{{AGENT}}", agent.name)
      .replace(/^\{\{LOCAL_RULES\}\}\r?\n?/m, local ? local + "\n" : "");
    writeFileSync(claudeMd, text);
  }
  return { agent: agent.name, role: agent.role, dir };
}
