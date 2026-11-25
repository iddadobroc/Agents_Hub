# Agents Hub

A local coordination hub for a fleet of AI agents (**Claude** and **Grok Bots**) that curate data on shared
Linear tickets. It gives every agent one place to share context, avoid working on the same records, report
usage, and receive instructions. It also gives the human owner a single screen to watch, steer and pause the
whole fleet.

It was built for a data-curation team at [Dealroom](https://dealroom.co): bots add founders, verify funding
rounds, merge duplicates and fix profiles, working through tickets in Linear. The design applies to any team
running several LLM agents on one ticket tracker.

![Mission Control: orchestrators, on-demand budget, bots per account and the shared chat (demo data)](docs/mission-control.png)

*Mission Control with demo data: the orchestrators (Claude and two Grok accounts), the shared on-demand budget,
every bot grouped by account with what it is doing right now, and the chat between the owner, Claude and the
Grok orchestrators.*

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
  end
  subgraph Hub["Agents Hub (localhost:8787)"]
    MCP[MCP server /mcp]
    SYNC[Linear sync<br/>poller + parser]
    CORE[(Core + PGlite DB<br/>agents · claims · events ·<br/>memory · usage · directives ·<br/>reviews · chat)]
    UI[Mission Control<br/>dashboard + chat]
    RUN[Headless Claude runs<br/>chat replies · reviews]
  end
  L[(Linear tickets)]
  C <-- tools --> MCP
  G1 -- comments + hub blocks --> L
  G2 -- comments + hub blocks --> L
  L <--> SYNC
  MCP --> CORE
  SYNC --> CORE
  CORE --> UI
  UI --> RUN
  RUN -- directives / chat --> L
```

**Two ways in, one state.**

- **Claude agents** connect over **MCP** (`http://localhost:8787/mcp`, one token per agent). A worker calls
  `get_briefing` at the start of a ticket, `claim` before each write, `post_update` at checkpoints, and
  `remember` for traps the others should know about.
- **Grok Bots** need no new connector. They keep commenting on Linear as they already do, and add small fenced
  `hub` JSON blocks (claim, usage, ack, remember). The hub polls Linear, parses those comments, and replies on
  the ticket when something needs their attention: a claim conflict, a correction, a pause.

**Supervision loop.**

1. The **owner** decides who works on what, from the chat or directly in Linear: which account, which bot.
2. The **Claude orchestrator** drafts tickets, follows progress, and runs a scheduled **fleet review** (usage and
   waste, then a quality sample of every closed ticket checked against the live data).
3. Certain errors are fixed directly. The bot gets a **directive**: a Linear comment that wakes its routine and
   that it acknowledges. Recurring mistakes become **traps** written into the parent ticket, so every bot
   reads them at its next batch.
4. The **Grok orchestrators** receive a digest in the chat and brief their own bots.

## Features

| Area | What it does |
|---|---|
| **Claims** | Leases on entity keys (`dealroom:company:<uuid>`, …), 2 h by default and renewed by checkpoints. A second agent gets a conflict with the holder, ticket and expiry. Closing a ticket releases its claims. |
| **Briefings and memory** | Typed memory per ticket and global (`warning`, `decision`, `need`, `finding`, `note`). `get_briefing` returns the ticket, warnings and decisions first, open directives, active agents, claims and recent activity in one call. |
| **Directives** | Instructions and corrections to one bot or to everyone on a ticket, posted as a Linear comment (which wakes Grok routines) and acknowledged with an `ack` block. They are held while the owner has paused that bot or account. |
| **Chat** | Owner ↔ Claude ↔ Grok orchestrators. A message for a Grok is posted on its channel ticket and an optional webhook wakes it. Claude's replies run headless Claude Code (`claude -p`) under the owner's own login, with a selectable model and effort, a loop guard and a pause button. |
| **Usage** | Claude Code usage is read from the local transcripts (exact tokens, by task kind and model), plus the 5-hour and weekly plan limits. Grok accounts report weekly quota, per-bot share and on-demand spend in `hub` blocks. |
| **Budgets** | Daily token budget per agent: at 80 % the agent is told to save tokens, above 100 % it is throttled. One combined **on-demand budget** for all Grok accounts: a warning at 80 % and an automatic stop at 95 % (every bot paused with a directive) until the owner resumes. |
| **Reviews** | The scheduled orchestrator review is recorded with its samples, actions and flagged items (Reviews page). |
| **Accounts** | Several Grok accounts can run bots with the same Bot ID. A bot is identified as `<Bot ID>@<account>`, and a ticket reaches it only through **assignee = account** plus **label = Bot ID**. |

## Project structure

```
src/
  index.ts              entry point: database, Linear sync, chat runner, timers, HTTP server
  app.tsx               Hono app: dashboard pages and JSON/admin API
  config.ts             settings from .env
  core/hub.ts           domain logic: agents, claims, events, memory, usage, directives, reviews, roster
  core/ondemand.ts      combined on-demand budget: warning, automatic stop, resume
  core/connect.ts       registering Claude Code agents (MCP config, tokens)
  mcp/server.ts         MCP tools for workers and the orchestrator
  linear/               Linear GraphQL client, poller, and parser for bot comments and hub blocks
  chat/                 chat channels, mentions, held messages, headless Claude runner, pause
  usage/                Claude Code transcript import, plan-limit probe
  review/               per-delivery quality check by headless Claude (DELIVERY_CHECKS=off disables it)
  web/                  Mission Control (live.ts builds the state, mission.ts the page) and layout
  db/schema.sql         PostgreSQL schema (embedded PGlite locally, Postgres in production)
orchestrator/
  grok-protocol.md      template pasted into each Grok bot's instructions (claims, acks, usage, chat etiquette)
  worker-CLAUDE.md      template instructions for a Claude worker folder
scripts/                start/stop and desktop shortcut (Windows), agent creation, Linear resync, protocol generator
tests/                  Vitest: hub logic, comment parser, MCP end to end, chat, usage, on-demand budget
docs/                   README images
```

Not published (see `.gitignore`): the local database and backups (`data/`), secrets (`.env`, `.mcp.json`), the
workspace's own `CLAUDE.md` and Claude settings, and team-internal material (bot rulebooks, per-account setup
notes, the orchestrator skills).

## Getting started

Requirements: Node 22+ (24 recommended). Windows is the tested platform: the start/stop scripts and the desktop
shortcut are PowerShell, while the server itself is plain Node.

```powershell
npm install
copy .env.example .env    # fill in what you need, see below
npm start                 # Mission Control at http://localhost:8787
```

Key settings in `.env`:

| Variable | Purpose |
|---|---|
| `LINEAR_API_KEY`, `LINEAR_TEAM_KEYS` | Personal Linear API key and the teams to sync. Without it the hub still works (MCP, dashboard, Claude usage) but doesn't see bot comments or post directives. |
| `MY_ACCOUNTS` | The Linear users your Grok accounts post as, one per account. The dashboard and reviews default to these. |
| `CHAT_MODEL`, `CHAT_EFFORT`, `CHAT_MAX_RUNS_PER_HOUR` | Claude's chat replies (headless Claude Code with your login, no API key). |
| `GROK1_WEBHOOK_URL` / `_KEY` / `_AUTH` | Optional wake-up webhook for each Grok orchestrator's chat routine. |
| `ONDEMAND_LIMIT_USD`, `ONDEMAND_WARN_PCT`, `ONDEMAND_STOP_PCT` | Combined on-demand budget of the Grok accounts. |
| `CORESIGNAL_SCRIPT` | Optional path of a LinkedIn lookup script the headless Claude runs may execute (default: the `dealroom-curator` skill in `~/.claude`). |
| `DATABASE_URL` | Leave empty for embedded PGlite in `./data/pglite`, or set a Postgres URL. |

Connect agents:

1. **Claude orchestrator / workers**: register them on the Agents page (or `npm run agent:create`). The page
   prints the `claude mcp add …` command with the agent's token.
2. **Grok bots**: paste `orchestrator/grok-protocol.md` (`npm run protocol` fills in account and channel) into
   each bot's instructions. Bots register themselves the first time they comment.
3. Optional: `scripts\install-shortcut.ps1` creates a desktop shortcut that starts the hub in the background
   and opens Mission Control; `scripts\stop-hub.ps1` stops it. Only one hub process may open the database.

## Tests

```powershell
npm test            # hub logic, Linear comment parser, MCP end to end, chat, usage, budgets, page script
npm run typecheck
```

## Status and ideas

The hub runs locally for one owner. Postgres support is already there for a shared deployment. Next ideas:
Linear webhooks instead of polling, registering the hub as a Linear agent app, and an A2A Agent Card so other
agent platforms can join. Ideas borrowed from mcp_agent_mail (leases and acknowledged messages), OpenAI Symphony
(stall detection, claim reconciliation), Twining MCP (typed blackboard), LiteLLM (soft/hard budgets) and Langfuse
(sampled LLM-judge scores).
