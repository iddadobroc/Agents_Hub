-- Agents Hub schema. Idempotent: safe to run on every start.

CREATE TABLE IF NOT EXISTS agents (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,              -- e.g. grok-owner-founders-2, claude-orchestrator
  kind          TEXT NOT NULL DEFAULT 'other',     -- claude | grok | other
  owner         TEXT,                              -- human owner (e.g. Alex Doe)
  role          TEXT NOT NULL DEFAULT 'worker',    -- worker | orchestrator
  linear_label  TEXT,                              -- label used on Linear tickets for this bot
  external_ids  JSONB NOT NULL DEFAULT '[]',       -- e.g. ["anthropic:user:x@y", "anthropic:api_key:apikey_..."]
  token_hash    TEXT,                              -- sha256 of the MCP bearer token (null = no MCP access)
  daily_token_budget BIGINT NOT NULL DEFAULT 0,    -- 0 = unlimited
  status        TEXT NOT NULL DEFAULT 'active',    -- active | paused | throttled
  notes         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS tickets (
  identifier    TEXT PRIMARY KEY,                  -- BOT-123
  linear_id     TEXT,
  title         TEXT,
  team          TEXT,
  status        TEXT,
  assignee      TEXT,
  labels        JSONB NOT NULL DEFAULT '[]',
  parent        TEXT,
  url           TEXT,
  description   TEXT,
  updated_at    TIMESTAMPTZ,
  synced_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS events (
  id            BIGSERIAL PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  agent_id      INT REFERENCES agents(id),
  ticket        TEXT,
  type          TEXT NOT NULL,                     -- claim|release|checkpoint|done|blocked|note|directive|correction|usage|alert|conflict
  body          TEXT NOT NULL DEFAULT '',
  entity_keys   JSONB NOT NULL DEFAULT '[]',
  data          JSONB,
  source        TEXT NOT NULL DEFAULT 'mcp',       -- mcp | linear | system | dashboard
  source_ref    TEXT                               -- e.g. Linear comment id (dedupe)
);
CREATE INDEX IF NOT EXISTS events_ticket_idx ON events(ticket, ts DESC);
CREATE INDEX IF NOT EXISTS events_ts_idx ON events(ts DESC);
CREATE UNIQUE INDEX IF NOT EXISTS events_source_ref_idx ON events(source, source_ref, type) WHERE source_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS claims (
  id            BIGSERIAL PRIMARY KEY,
  entity_key    TEXT NOT NULL,                     -- dealroom:company:<id>, linear:BOT-123, ...
  agent_id      INT NOT NULL REFERENCES agents(id),
  ticket        TEXT,
  note          TEXT,
  claimed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  released_at   TIMESTAMPTZ
);
-- At most one open claim per entity. Expired claims are closed lazily before each claim attempt.
CREATE UNIQUE INDEX IF NOT EXISTS claims_open_entity_idx ON claims(entity_key) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS memory (
  scope         TEXT NOT NULL,                     -- 'global' or a ticket identifier
  key           TEXT NOT NULL,
  value         TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'note',      -- warning | decision | need | finding | note
  author_id     INT REFERENCES agents(id),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS usage (
  id            BIGSERIAL PRIMARY KEY,
  agent_id      INT REFERENCES agents(id),
  external_actor TEXT,                             -- for Anthropic rows not yet mapped to an agent
  period_start  TIMESTAMPTZ NOT NULL,
  period_end    TIMESTAMPTZ NOT NULL,
  input_tokens  BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  cache_write_tokens BIGINT NOT NULL DEFAULT 0,
  total_tokens  BIGINT NOT NULL DEFAULT 0,
  cost_usd      NUMERIC(12,4),
  items_done    INT,                               -- work items completed in the period (for cost per item)
  ticket        TEXT,
  model         TEXT,
  source        TEXT NOT NULL,                     -- self_report | claude_code_local | anthropic_admin
  source_ref    TEXT,                              -- dedupe key
  reported_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS usage_source_ref_idx ON usage(source, source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_agent_period_idx ON usage(agent_id, period_end);

CREATE TABLE IF NOT EXISTS directives (
  id            BIGSERIAL PRIMARY KEY,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  from_agent_id INT REFERENCES agents(id),
  to_agent_id   INT REFERENCES agents(id),         -- null = everyone working on the ticket
  ticket        TEXT,
  text          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'instruction', -- instruction | correction | budget | pause | resume
  status        TEXT NOT NULL DEFAULT 'open',      -- open | acked | done
  acked_at      TIMESTAMPTZ,
  linear_comment_id TEXT
);

CREATE TABLE IF NOT EXISTS reviews (
  id            BIGSERIAL PRIMARY KEY,
  run_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  agent_id      INT REFERENCES agents(id),         -- the orchestrator that ran it
  model         TEXT,
  summary       TEXT NOT NULL,
  actions       JSONB NOT NULL DEFAULT '[]',       -- [{type, target, detail}]
  samples       JSONB NOT NULL DEFAULT '[]',       -- [{agent, ticket, entity, verdict, note}]
  flagged       JSONB NOT NULL DEFAULT '[]',       -- items handed to a human
  tokens_used   BIGINT
);

CREATE TABLE IF NOT EXISTS kv (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
);

-- Forward migrations for databases created by earlier versions (keep idempotent).
ALTER TABLE memory ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'note';
-- Which account (the Linear user that posts the bot's comments = the Grok account's Linear connector) a bot runs on.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS account TEXT;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS account_seen_at TIMESTAMPTZ;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS accounts_seen JSONB NOT NULL DEFAULT '{}';
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS assignee_email TEXT;
-- How a directive reaches its agent: posted (Linear comment), hub (MCP agent reads it), held (bot idle: wait).
ALTER TABLE directives ADD COLUMN IF NOT EXISTS delivery TEXT NOT NULL DEFAULT 'posted';
-- Grok usage views give shares, not tokens: % of the account's weekly quota a bot used on a day.
ALTER TABLE usage ADD COLUMN IF NOT EXISTS share_pct NUMERIC(7,3);

-- Account-level Grok usage as reported by each account's orchestrator (weekly quota %, reset, on-demand spend).
CREATE TABLE IF NOT EXISTS account_usage (
  id              BIGSERIAL PRIMARY KEY,
  account         TEXT NOT NULL,                   -- Linear email of the account
  reported_at     TIMESTAMPTZ NOT NULL,
  weekly_used_pct NUMERIC(7,3),
  resets_at       TIMESTAMPTZ,
  on_demand_usd   NUMERIC(12,2),
  note            TEXT,
  source_ref      TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS account_usage_idx ON account_usage(account, reported_at DESC);

-- Chat between the owner, the Claude orchestrator and the Grok orchestrators (one Linear channel ticket per account).
CREATE TABLE IF NOT EXISTS chat_channels (
  account       TEXT PRIMARY KEY,                  -- Linear email of the Grok account
  label         TEXT NOT NULL,                     -- short name shown in the UI: Grok1, Grok2
  ticket        TEXT,                              -- BOT-xxxx channel ticket the Grok orchestrator watches
  deliver       BOOLEAN NOT NULL DEFAULT true      -- false = account paused: messages wait in the queue
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id            BIGSERIAL PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  author        TEXT NOT NULL,                     -- 'owner' | 'claude' | Grok account email
  author_kind   TEXT NOT NULL,                     -- human | claude | grok | system
  recipients    JSONB NOT NULL DEFAULT '[]',       -- participant ids; [] = everyone
  text          TEXT NOT NULL,
  deliveries    JSONB NOT NULL DEFAULT '{}',       -- {account: {status: posted|queued|failed, comment_id?, at?, reason?}}
  source        TEXT NOT NULL DEFAULT 'hub',       -- hub | mcp | linear
  source_ref    TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS chat_messages_ts_idx ON chat_messages(ts DESC);
-- Every Linear comment the hub itself posts (chat mirrors, notices): never read back as a new message,
-- even after it is edited or the database is rebuilt.
CREATE TABLE IF NOT EXISTS own_comments (
  comment_id    TEXT PRIMARY KEY,
  ticket        TEXT,
  posted_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-message options (e.g. the Claude model the owner picked) and a log of Claude's chat replies (model, tokens, cost).
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS chat_runs (
  id            BIGSERIAL PRIMARY KEY,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  model         TEXT NOT NULL,
  ok            BOOLEAN,
  cost_usd      NUMERIC(10,4),
  input_tokens  BIGINT,
  output_tokens BIGINT,
  cache_read_tokens BIGINT,
  error         TEXT
);

-- What kind of Claude Code session a usage row comes from (review | chat | orchestrator | worker | other),
-- to show where the plan limits go on Mission Control.
ALTER TABLE usage ADD COLUMN IF NOT EXISTS session_kind TEXT;

-- Grok "Usage & Billing" details (extended account_usage block) and where the report came from.
ALTER TABLE account_usage ADD COLUMN IF NOT EXISTS period_start DATE;
ALTER TABLE account_usage ADD COLUMN IF NOT EXISTS on_demand_resets_at TIMESTAMPTZ;
ALTER TABLE account_usage ADD COLUMN IF NOT EXISTS ticket TEXT;
ALTER TABLE account_usage ADD COLUMN IF NOT EXISTS comment_id TEXT;
-- Each Grok bot's share of its account's weekly limit for a period (usage block with "period":"week").
CREATE TABLE IF NOT EXISTS bot_week_share (
  agent_id      INT NOT NULL REFERENCES agents(id),
  period_start  DATE NOT NULL,
  share_pct     NUMERIC(6,2) NOT NULL,
  reported_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, period_start)
);

-- Decisions queue: one list of everything that waits on the owner, from Claude, the Grok
-- orchestrators and their bots. The owner answers with a button in Mission Control; the answer is sent back to whoever
-- asked (hub chat), and the asker closes the item when it has applied it.
CREATE TABLE IF NOT EXISTS decisions (
  id            BIGSERIAL PRIMARY KEY,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  asked_by      TEXT NOT NULL,                     -- claude | agent name (grok-owner-founders@owner …)
  account       TEXT,                              -- Grok account that must receive the answer (null = Claude)
  ticket        TEXT,
  title         TEXT NOT NULL,
  context       TEXT NOT NULL DEFAULT '',
  links         JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{label, url}]
  options       JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{key, label, detail?}]
  recommended   TEXT,
  category      TEXT,                              -- routing | merge | identity | rule | data | access | other
  priority      TEXT NOT NULL DEFAULT 'normal',    -- high | normal | low
  dedupe_key    TEXT,
  status        TEXT NOT NULL DEFAULT 'open',      -- open | decided | done | dismissed
  decision      TEXT,                              -- chosen option key
  decision_label TEXT,
  decision_note TEXT,
  decided_at    TIMESTAMPTZ,
  done_at       TIMESTAMPTZ,
  done_note     TEXT,
  source_ref    TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS decisions_status_idx ON decisions (status, created_at DESC);
-- Manual actions: things only the owner (by hand) or the engineers can do, e.g. creating a profile
-- the bots can't create. Same queue, buttons "Done" / "Not needed"; follow_up = what the asker does after "Done".
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'decision';   -- decision | task
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS owner TEXT;                              -- task: owner | engineers
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS follow_up TEXT;
-- Tasks filed before the owner was configurable carry the owner's old handle: normalise them.
UPDATE decisions SET owner = 'owner' WHERE kind = 'task' AND owner IS NOT NULL AND owner <> 'owner' AND owner <> 'engineers';

-- Cursor Cloud Agents (Neon, Grok 4.7). A chat channel can be delivered through the Cursor
-- Cloud Agents API instead of a Linear ticket; every Cursor agent (one per batch / conversation) is tracked here.
ALTER TABLE chat_channels ADD COLUMN IF NOT EXISTS transport TEXT NOT NULL DEFAULT 'linear';  -- linear | cursor
CREATE TABLE IF NOT EXISTS cursor_agents (
  agent_id         TEXT PRIMARY KEY,                -- bc-…
  bot              TEXT,                            -- Bot ID (cursor-owner-neon …); null = not one of the hub's bots
  name             TEXT,
  status           TEXT,                            -- ACTIVE | IDLE | ARCHIVED
  url              TEXT,
  created_at       TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ,
  latest_run_id    TEXT,
  reported_run_id  TEXT,                            -- last run whose final reply went to the chat
  created_by_hub   BOOLEAN NOT NULL DEFAULT false,
  attributed       BOOLEAN NOT NULL DEFAULT false,  -- first prompt read to find the Bot ID
  usage_at         TIMESTAMPTZ                      -- agent updated_at when usage was last read
);

-- Bots told to skip an entity because another agent held it (live claim conflict). When the claim is released
-- (release, DONE, ticket closed) or its lease ends, the hub tells each waiting bot it can claim it now.
CREATE TABLE IF NOT EXISTS claim_waiters (
  id            BIGSERIAL PRIMARY KEY,
  agent_id      INT NOT NULL REFERENCES agents(id),
  entity_key    TEXT NOT NULL,
  ticket        TEXT,
  held_by       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at     TIMESTAMPTZ,                       -- notified, got the entity itself, ticket closed, or too old
  directive_id  BIGINT                             -- the "free now" directive, when one was sent
);
CREATE UNIQUE INDEX IF NOT EXISTS claim_waiters_open_idx ON claim_waiters (agent_id, entity_key) WHERE closed_at IS NULL;
