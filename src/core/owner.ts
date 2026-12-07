/**
 * The hub's human owner, from .env (OWNER_HANDLE, OWNER_NAME, OWNER_BOT_PREFIX):
 * - OWNER: chat participant id and @handle (default "owner");
 * - OWNER_NAME: how Claude, the bots and the chat call the owner (default: the handle, capitalised);
 * - Grok bot labels: the owner's orchestrators are `<prefix>` and `<prefix>2` (one per Grok account), their workers
 *   `<prefix>-…` and `<prefix>2-…` (default prefix `grok-<handle>`).
 */
import { config } from "../config.js";

export const OWNER = config.owner.handle;
export const OWNER_NAME = config.owner.name;
export const BOT_PREFIX = config.owner.botPrefix;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const P = esc(BOT_PREFIX);

/** Matches the Bot ID of one of the owner's Grok orchestrators (`<prefix>`, `<prefix>2`). */
export const ORCHESTRATOR_LABEL = new RegExp(`^${P}2?$`);
/** Same, on an agent name with its account (`<prefix>@account`). */
export const ORCHESTRATOR_AGENT = new RegExp(`^${P}2?@`);
/** Postgres regex for the owner's Grok workers on both accounts (`<prefix>-…`, `<prefix>2-…`). */
export const WORKER_SQL_REGEX = `^${P}2?-`;
/** Leading owner prefix of a Bot ID, for display ("<prefix>-founders-2" → "founders-2"). */
export const PREFIX_STRIP = new RegExp(`^${P}2?-?`);
