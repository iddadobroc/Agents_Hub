/** Copy the orchestrator skills into ~/.claude/skills so Claude Code can load them. */
import { cpSync, existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const src = path.resolve("orchestrator/skills");
const dest = path.join(os.homedir(), ".claude", "skills");
for (const name of readdirSync(src)) {
  const target = path.join(dest, name);
  const existed = existsSync(target);
  cpSync(path.join(src, name), target, { recursive: true });
  console.log(`${existed ? "updated" : "installed"} ${target}`);
}
