import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Coresignal LinkedIn lookup script that headless Claude runs (chat replies, delivery checks) may execute.
 * `CORESIGNAL_SCRIPT` in .env, else the dealroom-curator skill's copy in the user's ~/.claude folder.
 * Forward slashes, because Claude Code permission rules use them.
 */
export function coresignalScript(): string {
  const p = process.env.CORESIGNAL_SCRIPT || path.join(os.homedir(), ".claude", "skills", "dealroom-curator", "scripts", "coresignal_lookup.py");
  return p.replace(/\\/g, "/");
}

/** The `--allowedTools` entry for that script. */
export const coresignalTool = (): string => `Bash(python ${coresignalScript()}:*)`;

/** Variables the Claude desktop app sets for its own sessions (host auth proxy, session plumbing). */
const HOST_VAR = /^(ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_.*|CLAUDE_AGENT_SDK_.*|CLAUDECODE|CLAUDE_PID|CLAUDE_PREVIEW_.*)$/;

/** True when the Claude Code CLI has its own claude.ai login (`claude auth login`), saved in ~/.claude/.credentials.json. */
export function hasOwnClaudeLogin(): boolean {
  try {
    const creds = JSON.parse(readFileSync(path.join(os.homedir(), ".claude", ".credentials.json"), "utf8"));
    return Boolean(creds?.claudeAiOauth);
  } catch { return false; }
}

/**
 * Environment for the headless Claude runs the hub starts. When the CLI has its own claude.ai login, the desktop app's
 * host variables are dropped so the run uses that login, and with it the claude.ai connectors (Dealroom Tools, Linear,
 * Slack…), which a run on the desktop host auth never loads. `CLAUDE_OWN_LOGIN=off` in .env keeps the inherited env.
 */
export function claudeChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if ((base.CLAUDE_OWN_LOGIN ?? "").toLowerCase() === "off" || !hasOwnClaudeLogin()) return base;
  return Object.fromEntries(Object.entries(base).filter(([k]) => !HOST_VAR.test(k)));
}
