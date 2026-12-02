import { createHash, randomBytes } from "node:crypto";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export const newAgentToken = () => "ahub_" + randomBytes(24).toString("base64url");

/** Normalise an entity key: trimmed, lower-case, single spaces. "Company:123" → "company:123". */
export function normEntityKey(key: string): string {
  return key.trim().toLowerCase().replace(/\s+/g, " ");
}

export function normEntityKeys(keys: string[] | undefined | null): string[] {
  return [...new Set((keys ?? []).map(normEntityKey).filter(Boolean))];
}

export const json = (v: unknown) => JSON.stringify(v ?? null);

export function guessKind(name: string): "claude" | "grok" | "cursor" | "gemini" | "gpt" | "other" {
  const n = name.toLowerCase();
  if (n.startsWith("grok")) return "grok";
  if (n.startsWith("cursor")) return "cursor";
  if (n.startsWith("gemini")) return "gemini";
  if (n.startsWith("gpt")) return "gpt";
  if (n.startsWith("claude")) return "claude";
  return "other";
}

export function startOfUtcDay(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
