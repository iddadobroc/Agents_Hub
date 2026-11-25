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
