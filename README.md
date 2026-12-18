# Agents Hub

A local coordination hub for a fleet of AI agents from different vendors (**Claude**, **Grok Bots**, **Cursor Cloud
Agents** on any model, **ChatGPT** bots and shared **Linear app agents**) that curate data on shared Linear tickets. It gives every agent one place to share context, avoid working on the same records, report
usage, and receive instructions. It also gives the human owner a single screen to watch, steer and pause the
whole fleet.

It was built for a data-curation team at [Dealroom](https://dealroom.co): bots add founders, verify funding
rounds, merge duplicates and fix profiles, working through tickets in Linear. The design applies to any team
running several LLM agents on one ticket tracker.

![Mission Control: decisions queue, orchestrators and other agents, on-demand budget and the shared chat (demo data)](docs/mission-control.png)

*Mission Control with demo data (`npm run demo`): the owner's decisions queue at the top; the orchestrators (Claude
with its plan limits, two Grok accounts with their weekly quota and on-demand spend); the other agents (Cursor Cloud
Agents with their plan pools, a ChatGPT bot that works through Linear only, a Linear app agent shared with the team);
the combined on-demand budget; and on the right the chat where the owner, Claude, the Grok orchestrators and the
other agents talk to each other.*

![Bot cards grouped by account: Grok bots, Claude workers and other agents, each with its current ticket, items and usage (demo data)](docs/mission-control-bots.png)

*Every bot grouped by where it runs (Grok account 1, Grok account 2, Claude workers, other agents), with what it is
doing right now, the items it reported today and its usage: share of the weekly quota for Grok, tokens and cost for
Cursor.*

## Why

Running many agents on the same tickets breaks down in predictable ways:

- **Overlap**: two bots edit the same company at the same time and undo each other's work.
- **Lost context**: a bot repeats a mistake another bot already hit, because the lesson lives in one chat.
- **Invisible cost**: nobody knows which bot burns the most tokens per item, or when a quota runs out.
- **No supervision loop**: corrections reach the bots late, if at all, and quality checks are ad hoc.

The hub addresses each one: entity **claims** with leases, a shared **memory** and per-ticket **briefings**,
**usage** tracking with budgets and an automatic stop, and an **orchestrator** (Claude) that reviews samples of
finished work and sends corrections back to the bots.

## How it works

```mermaid
flowchart LR
  subgraph Agents
    C[Claude Code agents<br/>orchestrator + workers]
    G1[Grok orchestrator 1<br/>+ its bots]
    G2[Grok orchestrator 2<br/>+ its bots]
    CU[Cursor Cloud Agents<br/>optional, any model]
    LB[Linear-only bots<br/>e.g. ChatGPT · optional]
  end
  subgraph Hub["Agents Hub (localhost:8787)"]
    MCP[MCP server /mcp]
    SYNC[Linear sync<br/>poller + parser]
    CORE[(Core + PGlite DB<br/>agents · claims · events ·<br/>memory · usage · directives ·<br/>reviews · decisions · chat)]
    UI[Mission Control<br/>dashboard + chat + decisions]
    RUN[Headless Claude runs<br/>chat replies · checks]
    CB[Cursor bridge]
  end
  L[(Linear tickets)]
  C <-- tools --> MCP
  G1 -- comments + hub blocks --> L
  G2 -- comments + hub blocks --> L
  CU -- comments --> L
  LB -- comments --> L
  CB <--> CU
  L <--> SYNC
  MCP --> CORE
  SYNC --> CORE
  CB --> CORE
  CORE --> UI
  UI --> RUN
  RUN -- directives / chat --> L
```

**Two ways in, one state.**

- **Claude agents** connect over **MCP** (`http://localhost:8787/mcp`, one token per agent). A worker calls
  `get_briefing` at the start of a ticket, `claim` before each write, `post_update` at checkpoints, and
  `remember` for traps the others should know about.
- **Grok Bots** need no new connector. They keep commenting on Linear as they already do, and add small fenced
  `hub` JSON blocks (claim, usage, ack, remember, decision). The hub polls Linear, parses those comments, and
  replies on the ticket when something needs their attention: a claim conflict, a correction, a pause.

**Supervision loop.**

1. The **owner** decides who works on what, from the chat or directly in Linear: which account, which bot.
2. The **Claude orchestrator** drafts tickets, follows progress, and runs a scheduled **fleet review** (usage and
   waste, then a quality sample of every closed ticket checked against the live data).
3. Certain errors are fixed directly. The bot gets a **directive**: a Linear comment that wakes its routine and
   that it acknowledges. Recurring mistakes become **traps** written into the parent ticket, so every bot
   reads them at its next batch.
4. The **Grok orchestrators** receive a digest in the chat and brief their own bots.
5. Whatever only the owner can decide lands in one **decisions queue**; the answer flows back to whoever asked.

## Features

| Area | What it does |
|---|---|
| **Claims** | Leases on entity keys (`dealroom:company:<uuid>`, …), 2 h by default and renewed by checkpoints. A second agent gets a conflict with the holder, ticket and expiry. Closing a ticket releases its claims. |
| **Briefings and memory** | Typed memory per ticket and global (`warning`, `decision`, `need`, `finding`, `note`). `get_briefing` returns the ticket, warnings and decisions first, open directives, active agents, claims and recent activity in one call. |
| **Directives** | Instructions and corrections to one bot or to everyone on a ticket, posted as a Linear comment (which wakes Grok routines) and acknowledged with an `ack` block. They are held while the owner has paused that bot or account. |
| **Chat** | Owner ↔ Claude ↔ Grok orchestrators (and Cursor agents). A message for a Grok is posted on its channel ticket and an optional webhook wakes it. Claude's replies run headless Claude Code (`claude -p`) under the owner's own login, with a selectable model and effort, a loop guard and a pause button. |
| **Routing from the chat** | "Start BOT-123 with Founders Bot 2" in the chat sets the two Linear fields that route a ticket to a bot: assignee (the bot's account) and label (its Bot ID). Claude uses the same code through the `assign_ticket` MCP tool. |
| **Decisions queue** | Everything that waits on the owner, from Claude, the orchestrators and their bots, in one list with options, a recommendation and links. The answer goes back to whoever asked through the chat. Linear tickets in *Needs Human* are listed next to it. |
| **Usage** | Claude Code usage is read from the local transcripts (exact tokens, by task kind and model), plus the 5-hour and weekly plan limits. Grok accounts report weekly quota, per-bot share and on-demand spend in `hub` blocks. Cursor agents' tokens and cost come from the Cursor API. |
| **Budgets** | Daily token budget per agent: at 80 % the agent is told to save tokens, above 100 % it is throttled. One combined **on-demand budget** for all Grok accounts: a warning at 80 % and an automatic stop at 95 % (every bot paused with a directive) until the owner resumes. |
| **Reviews and quality** | The scheduled orchestrator review is recorded with its samples, actions and flagged items (Reviews page). The Quality page shows the error rate per bot and per week and the error categories that keep coming back. |
| **Accounts** | Several Grok accounts can run bots with the same Bot ID. A bot is identified as `<Bot ID>@<account>`, and a ticket reaches it only through **assignee = account** plus **label = Bot ID**. |
| **Cursor agents** (optional) | Cursor Cloud Agents (any model Cursor offers) work through Linear like the Grok bots; the bridge adds chat (steer a running agent or start a new one), their tokens and cost per plan pool, and their directives. |
| **Linear-only bots** (optional) | Bots with no API at all (e.g. a ChatGPT agent) get a chat channel on a Linear ticket: messages are posted there, their replies come back by their `Bot ID:` line. Usage is the items they report. |
| **Linear app agents** (optional) | An agent installed as a Linear app and shared with colleagues: it wakes on a mention in its thread, signs its own comments, and only the owner's tickets count on its card. |
| **Standby orchestrator** (optional) | When Claude runs out of plan usage, messages meant for Claude are relayed to a Cursor agent of your choice until the limit resets; Claude reads what it did when it is back. Auto / on / off from Mission Control. |
| **Demo** | `npm run demo` starts a throwaway Mission Control with made-up data on port 8790 (temporary database, no keys, no API calls), next to a real hub if you have one. |

## Project structure

```
src/
  index.ts                  entry point: database, Linear sync, chat runner, timers, HTTP server
  app.tsx                   Hono app: dashboard pages and JSON/admin API
  config.ts                 settings from .env
  core/
    hub.ts                  domain logic: agents, claims, events, memory, usage, directives, reviews, roster
    decisions.ts            the owner's decisions queue
    ondemand.ts             combined on-demand budget: warning, automatic stop, resume
    connect.ts              wiring a folder to a hub agent (.mcp.json, worker CLAUDE.md, usage link)
    paths.ts                environment and allowed tools of the headless Claude runs
    util.ts                 entity-key helpers
  mcp/server.ts             MCP tools for workers and the orchestrator
  linear/                   GraphQL client, poller/sync, parser for bot comments and `hub` blocks
  chat/                     channels and mentions (chat.ts), ticket routing (assign.ts),
                            headless Claude runner (runner.ts), pause switch (pause.ts), standby orchestrator (standby.ts)
  cursor/bridge.ts          Cursor Cloud Agents: chat, runs, usage, directives
  usage/                    Claude Code transcript import, plan-limit probe
  review/                   per-delivery check by headless Claude (off by default), quality trend
  web/                      Mission Control (live.ts builds the state, mission.ts the page) and layout
  db/                       PostgreSQL schema and client (embedded PGlite locally, Postgres in production)
orchestrator/
  grok-protocol.md          template of the Grok bots' instructions (claims, acks, usage, chat etiquette, decisions)
  worker-CLAUDE.md          template instructions for a Claude worker folder
scripts/                    agent creation and folder wiring, protocol generator, Linear resync and database
                            rebuild, demo with made-up data, start/stop and desktop shortcut (Windows)
tests/                      Vitest: hub logic, parser, MCP end to end, chat, routing, decisions, budgets, Cursor, usage
docs/                       README images
```

Not published (see `.gitignore`): the local database and backups (`data/`), secrets (`.env`, `.mcp.json`), the
workspace's own `CLAUDE.md` and Claude settings, worker folders, and everything in `orchestrator/` except the two
templates (your accounts file, the generated per-account protocols, team rulebooks, the orchestrator skills).

## Installation

The hub runs on your machine and keeps everything local: no cloud service, no admin keys. Everything personal
(accounts, tickets, keys, rules) lives in files git ignores, so you can pull updates without exposing it.

### 1. Requirements

- **Node.js 22+** (24 recommended) and git.
- **Claude Code** (CLI), logged in with `claude auth login`: the hub uses your own login for Claude's chat replies,
  no API key. Set `CLAUDE_EXE` in `.env` if `claude` is not on your PATH.
- A **Linear** workspace with a team for the bot tickets, and a personal API key
  (Linear › Settings › Security & access › Personal API keys).
- Optional: one or more Grok accounts (or other LLM bots that comment on Linear), a Cursor API key.

Windows is the tested platform (the start/stop scripts and the desktop shortcut are PowerShell); the server itself
is plain Node and runs anywhere.

### 2. Try it first (optional)

```powershell
git clone <this repo> agents-hub
cd agents-hub
npm install
npm run demo                # http://localhost:8790, made-up data, nothing to configure
```

Stop it with Ctrl+C: its database lives in a temp folder and is thrown away.

### 3. Install and configure

```powershell
git clone <this repo> agents-hub   # skip if you cloned it for the demo
cd agents-hub
npm install
copy .env.example .env      # macOS/Linux: cp .env.example .env
```

Fill in `.env` (every variable is described in `.env.example`):

| Variable | Purpose |
|---|---|
| `OWNER_HANDLE`, `OWNER_NAME`, `OWNER_BOT_PREFIX` | You: your chat handle (`@handle`), the name Claude and the bots use for you, and the label prefix of your Grok bots (default `grok-<handle>`). |
| `HUB_TIMEZONE` | Your IANA time zone (e.g. `Europe/Lisbon`) for local times in chat notes. Default UTC. |
| `LINEAR_API_KEY`, `LINEAR_TEAM_KEYS` | Linear key and the team keys to sync (e.g. `BOT`). Without it the hub still works (MCP, dashboard, Claude usage) but doesn't see bot comments or post directives. |
| `LINEAR_WORKSPACE` | The slug in your Linear URLs (`linear.app/<slug>/…`), for ticket links in Mission Control. |
| `MY_ACCOUNTS` | Emails of the Linear users your bot accounts post as, comma separated, one per Grok account. Each becomes a chat channel (Grok1, Grok2, …). Dashboard and reviews default to these. |
| `CHAT_MODEL`, `CHAT_EFFORT`, `CHAT_MAX_RUNS_PER_HOUR`, `CHAT_MAX_GROK_REPLIES_PER_HOUR` | Claude's chat replies and their guards. |
| `GROK1_WEBHOOK_URL` / `_KEY` / `_AUTH` | Optional wake-up webhook of each Grok orchestrator's chat routine. |
| `ONDEMAND_LIMIT_USD`, `ONDEMAND_WARN_PCT`, `ONDEMAND_STOP_PCT` | Combined on-demand budget of the Grok accounts. |
| `CURSOR_API_KEY`, `CURSOR_BOTS`, … | Optional Cursor Cloud Agents (one JSON entry per bot: Bot ID, chat label, model, protocol ticket). |
| `STANDBY_BOT`, `STANDBY_MODE` | Optional standby orchestrator: the Cursor bot that answers for Claude when Claude is out of usage (default: the one labelled "Astra"), and `auto` / `on` / `off`. |
| `LINEAR_BOTS` | Optional Linear-only bots and Linear app agents with a chat channel (JSON, see `.env.example`). |
| `CORESIGNAL_SCRIPT` | Optional lookup script the headless Claude runs may execute. |
| `DELIVERY_CHECKS` | `on` starts a quality check by headless Claude on every DONE (costs usage; off by default). |
| `DATABASE_URL` | Empty = embedded PGlite in `./data/pglite`; or a Postgres URL for a shared deployment. |

### 4. Start the hub

```powershell
npm start                   # Mission Control at http://localhost:8787
```

On Windows, `scripts\install-shortcut.ps1` creates a desktop shortcut that starts the hub in the background
(log in `data\hub.log`) and opens Mission Control; `scripts\stop-hub.ps1` stops it. Only one process may open the
embedded database at a time: stop the hub before `resync`, `rebuild` or `agent:create`.

### 5. Linear setup

1. In your bot team, create one **label per bot** (its Bot ID, e.g. `grok-acme-founders`); the label description
   becomes the bot's display name.
2. Create one **channel ticket** per Grok account (e.g. "Agents Hub – chat, account 1"): the chat with that
   orchestrator lives in its comments. Tell the hub which ticket belongs to which account:

   ```bash
   curl -X POST http://localhost:8787/api/channels/<account-email> \
     -H "content-type: application/json" -d '{"ticket":"BOT-101"}'
   ```

3. Route work to a bot with **assignee = the bot's account** and **label = its Bot ID**, or from the chat.

### 6. Connect the agents

- **Claude orchestrator** (this folder): `npm run connect -- claude-orchestrator`. It writes `.mcp.json` with the
  agent's token (never printed). Write your own `CLAUDE.md` in this folder with your orchestrator's rules; the
  author's is private.
- **Claude workers**: `npm run connect -- claude-founders-1 --dir workers/founders-1`, then open Claude Code in that
  folder; it gets a worker `CLAUDE.md` from `orchestrator/worker-CLAUDE.md`.
- **Grok bots**: create `orchestrator/grok-accounts.json` (local, not published):

  ```json
  { "owner": "Alex", "timezone": "London",
    "accounts": [ { "user": "Alex Doe", "short": "alex.doe", "channel": "BOT-101" },
                  { "user": "alex-2",   "short": "alex-2",   "channel": "BOT-102" } ] }
  ```

  Then `npm run protocol` writes `orchestrator/grok-protocol-account<N>.md`: paste each into the instructions of
  that account's bots. Team-specific rules go in `orchestrator/grok-protocol-local.md` (also local) and replace the
  `{{LOCAL_RULES}}` line. Bots register themselves the first time they comment.
- **Skills** (optional): put your own Claude Code skills in `orchestrator/skills/`; `npm run skills:install` copies
  them to `~/.claude/skills`. The author's review skill is not published.

### Moving the hub to another computer

The repository holds only the code. What makes *your* hub is local and never published; copy it by hand (a USB
stick, a private cloud folder), never through git:

| What | Where | Needed? |
|---|---|---|
| Settings and keys | `.env` | Yes (or fill a new one from `.env.example`). |
| Database: chat, memory, decisions, reviews, usage history | `data/pglite/` (backups in `data/backups/`) | Optional: without it the hub starts empty and re-reads recent Linear activity (`npm run resync -- 72`). Copy it only with the hub **stopped**. |
| Orchestrator rules | `CLAUDE.md` in the hub folder | Yes, if you use a Claude orchestrator. |
| Private Grok material | `orchestrator/grok-accounts.json`, `grok-protocol-local.md`, your skills in `orchestrator/skills/` | If you use them. |
| Claude Code skills and memory | `~/.claude/skills/`, `~/.claude/projects/<this folder>/memory/` | If you use them. |
| MCP tokens | `.mcp.json` | No: run `npm run connect -- claude-orchestrator` on the new machine (it issues a fresh token). |

Then on the new machine: install Node and Claude Code (`claude auth login`), `git clone`, `npm install`, copy the
files above, `npm start`. Later updates are a `git pull` (plus `npm install` if `package.json` changed): your local
files are ignored by git and stay as they are.

**Run one hub at a time.** Two hubs with the same Linear key both poll Linear, both post directives and chat
messages, and both answer the bots: everything would happen twice. Use a second machine as a **read-only
viewer**: leave `LINEAR_API_KEY` and `CURSOR_API_KEY` empty in its `.env` and press Pause on the Claude card, so it
shows the copied database without polling, posting or answering anyone. Otherwise stop the first hub before starting
the second one. The hub binds to `127.0.0.1` only: to look at a running hub
from another device, use a remote-desktop tool on the machine that runs it rather than exposing the port.

### Maintenance

| Command | When |
|---|---|
| `npm run resync -- 72` | Re-read the last 72 h of Linear on the next start (idempotent). |
| `npm run rebuild -- 72` | Rebuild a lost or damaged database from Linear (backups are in `data/backups`). |
| `npm run agent:create -- <name>` | Register an agent from the command line (or use the Agents page). |

## Tests

```powershell
npm test            # hub logic, Linear comment parser, MCP end to end, chat, routing, decisions, budgets, usage
npm run typecheck
```

Each test file opens its own embedded database: on a machine short of memory, or with the hub running, use
`npx vitest run --no-file-parallelism`.

## Status and ideas

The hub runs locally for one owner. Postgres support is already there for a shared deployment. Next ideas:
Linear webhooks instead of polling, registering the hub as a Linear agent app, and an A2A Agent Card so other agent
platforms can join. Ideas borrowed from mcp_agent_mail (leases and acknowledged messages), OpenAI Symphony (stall detection, claim
reconciliation), Twining MCP (typed blackboard), LiteLLM (soft/hard budgets) and Langfuse (sampled LLM-judge scores).
