/**
 * Generate the per-account Grok protocol files from orchestrator/grok-protocol.md.
 * Your own values (owner name, time zone, the Linear users of your Grok accounts and their chat channel tickets) live in
 * orchestrator/grok-accounts.json, and organisation-specific rules in orchestrator/grok-protocol-local.md. Both are
 * local and not published (gitignored). The local rules replace the {{LOCAL_RULES}} line, or the line is dropped.
 * The owner's chat handle and Grok bot label prefix come from .env (OWNER_HANDLE, OWNER_BOT_PREFIX).
 *
 * grok-accounts.json:
 *   { "owner": "Alex", "timezone": "London",
 *     "accounts": [ { "user": "Alex Doe", "short": "alex.doe", "channel": "BOT-101" },
 *                   { "user": "alex-2", "short": "alex-2", "channel": "BOT-102" } ] }
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { OWNER, BOT_PREFIX } from "../src/core/owner.js";

interface Account { user: string; short: string; channel: string }
interface Settings { owner: string; timezone: string; accounts: Account[] }

const read = (f: string) => readFileSync(f, "utf8").replace(/\r\n/g, "\n"); // Windows editors may save CRLF
const SETTINGS = "orchestrator/grok-accounts.json";
if (!existsSync(SETTINGS)) throw new Error(`${SETTINGS} is missing: create it as shown at the top of scripts/protocol.ts`);
const s: Settings = JSON.parse(read(SETTINGS));
if (!s.owner || !s.timezone || !s.accounts?.length) throw new Error(`${SETTINGS}: owner, timezone and accounts are required`);

const src = read("orchestrator/grok-protocol.md");
const parts = src.split(/\n---\n/);
if (parts.length < 2) throw new Error('grok-protocol.md: no "---" line separating the intro from the protocol');
const LOCAL = "orchestrator/grok-protocol-local.md";
const local = existsSync(LOCAL) ? read(LOCAL).trim() : "";
const body = (parts.slice(1).join("\n---\n").trim() + "\n").replace(/^\{\{LOCAL_RULES\}\}\n/m, local ? local + "\n" : "");

s.accounts.forEach((a, i) => {
  const vars: Record<string, string> = {
    CHANNEL: a.channel, ACCOUNT_USER: a.user, ACCOUNT_SHORT: a.short, OWNER: s.owner, OWNER_HANDLE: OWNER, BOT_PREFIX, TIMEZONE: s.timezone,
    GROK1_USER: s.accounts[0]?.user ?? "", GROK2_USER: s.accounts[1]?.user ?? "",
  };
  const file = `orchestrator/grok-protocol-account${i + 1}.md`;
  writeFileSync(file, body.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k) => vars[k] ?? m));
  console.log(`wrote ${file}`);
});
