/** Generate the per-account Grok protocol files from orchestrator/grok-protocol.md. */
import { readFileSync, writeFileSync } from "node:fs";

const src = readFileSync("orchestrator/grok-protocol.md", "utf8");
const body = src.split(/\n---\n/).slice(1).join("\n---\n").trim() + "\n";
const accounts = [
  { file: "orchestrator/grok-protocol-account1.md", user: "Davide Corbo", short: "davide.corbo", channel: "BOT-24857" },
  { file: "orchestrator/grok-protocol-account2.md", user: "davide-2", short: "davide-2", channel: "BOT-23188" },
];
for (const a of accounts) {
  writeFileSync(a.file, body.replaceAll("{{CHANNEL}}", a.channel).replaceAll("{{ACCOUNT_USER}}", a.user).replaceAll("{{ACCOUNT_SHORT}}", a.short));
  console.log(`wrote ${a.file}`);
}
