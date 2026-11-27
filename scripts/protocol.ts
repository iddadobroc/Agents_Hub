/**
 * Generate the per-account Grok protocol files from orchestrator/grok-protocol.md.
 * Organisation-specific rules (names, internal policy) live in orchestrator/grok-protocol-local.md, which is not
 * published (gitignored): it replaces the {{LOCAL_RULES}} line, or the line is dropped when the file is missing.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

// Windows editors may save CRLF: normalise, or the "---" separator is not found and the output is empty.
const src = readFileSync("orchestrator/grok-protocol.md", "utf8").replace(/\r\n/g, "\n");
const parts = src.split(/\n---\n/);
if (parts.length < 2) throw new Error('grok-protocol.md: no "---" line separating the intro from the protocol');
const LOCAL = "orchestrator/grok-protocol-local.md";
const local = existsSync(LOCAL) ? readFileSync(LOCAL, "utf8").replace(/\r\n/g, "\n").trim() : "";
const body = (parts.slice(1).join("\n---\n").trim() + "\n").replace(/^\{\{LOCAL_RULES\}\}\n/m, local ? local + "\n" : "");
const accounts = [
  { file: "orchestrator/grok-protocol-account1.md", user: "Davide Corbo", short: "davide.corbo", channel: "BOT-24857" },
  { file: "orchestrator/grok-protocol-account2.md", user: "davide-2", short: "davide-2", channel: "BOT-23188" },
];
for (const a of accounts) {
  writeFileSync(a.file, body.replaceAll("{{CHANNEL}}", a.channel).replaceAll("{{ACCOUNT_USER}}", a.user).replaceAll("{{ACCOUNT_SHORT}}", a.short));
  console.log(`wrote ${a.file}`);
}
