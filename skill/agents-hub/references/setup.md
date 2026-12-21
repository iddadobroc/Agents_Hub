# Setup: install the hub and connect agents

Guide the user step by step. Run commands only with their OK; never print tokens or keys back to them.

## 1. Requirements

- Node.js 22+ (24 recommended) and git.
- A Linear workspace with one team for agent tickets, and a Linear personal API key
  (Linear > Settings > Security & access > Personal API keys). Without it the hub still works for MCP agents
  (claims, memory, usage, dashboard) but cannot read bot comments or post directives.
- Optional: Claude Code CLI logged in (`claude auth login`) if the user wants a Claude orchestrator that
  answers in the hub chat; a Cursor API key for Cursor Cloud Agents.
- Tested on Windows; the server is plain Node and runs on macOS/Linux too.

## 2. Try the demo (no keys, made-up data)

```bash
git clone https://github.com/iddadobroc/Agents_Hub agents-hub
cd agents-hub
npm install
npm run demo        # Mission Control on http://localhost:8790, temporary database
```

## 3. Install and configure

```bash
cp .env.example .env    # Windows: copy .env.example .env
```

Fill `.env` (each variable is documented in `.env.example`). The essentials:

| Variable | Meaning |
|---|---|
| `OWNER_HANDLE`, `OWNER_NAME` | The human owner: chat handle and the name agents use for them |
| `HUB_TIMEZONE` | IANA time zone, e.g. `America/New_York` |
| `LINEAR_API_KEY`, `LINEAR_TEAM_KEYS`, `LINEAR_WORKSPACE` | Linear access and the team(s) the hub syncs |
| `MY_ACCOUNTS` | Linear users your bot accounts post as (one chat channel each) |
| `ONDEMAND_LIMIT_USD` | Optional combined spend limit for paid bot accounts (warning 80%, stop 95%) |
| `DATABASE_URL` | Empty = embedded database in `./data`; or a Postgres URL |

Start it: `npm start` → Mission Control on http://localhost:8787. Run only one hub per Linear workspace.

## 4. Linear conventions

1. One **label per bot** in the agents' team; the label is the bot's ID (e.g. `acme-research-1`), its
   description becomes the display name.
2. A ticket reaches a bot through **assignee = the bot's account** and **label = its bot ID**. Bots never
   pick unlabelled tickets.
3. One **parent ticket** per job with the rules, the entity-key convention and a **Traps** section; child
   tickets are batches of items.

## 5. Connect agents (any provider)

### MCP-capable agents (Claude Code, Cursor, Codex, Gemini CLI, Windsurf, any MCP client)

1. Register the agent and get its token (printed once):
   `npm run agent:create -- research-worker-1` (add `--role orchestrator` for the supervisor, `--budget <tokens>`
   for a daily token budget). The Agents page in Mission Control does the same.
2. Add the MCP server to the agent:
   - URL: `http://localhost:8787/mcp`
   - Header: `Authorization: Bearer <token>`
   - Claude Code: `claude mcp add --transport http agents-hub http://localhost:8787/mcp --header "Authorization: Bearer <token>"`
   - Claude Code shortcut: `npm run connect -- research-worker-1 --dir <folder>` writes `.mcp.json` for that folder.
   - Other clients: add an HTTP MCP server with that URL and header in their MCP settings.
3. Put `templates/worker-instructions.md` (filled in) in the agent's instructions file
   (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules`, `GEMINI.md`, ...).
4. Check: the agent calls `whoami` and sees its name and budget.

### Comment-only bots (no MCP: hosted bots, ChatGPT-style agents, scheduled LLM routines)

They keep working through Linear comments and add small fenced `hub` JSON blocks that the hub parses.
Paste `templates/bot-protocol.md` into each bot's instructions, with its bot ID and account. They register
themselves on their first comment. Details: `references/comment-protocol.md`.

### Optional integrations

- **Cursor Cloud Agents**: `CURSOR_API_KEY` + `CURSOR_BOTS` in `.env`; the hub steers them from the chat and
  reads their tokens and cost.
- **Linear-only bots / Linear app agents**: `LINEAR_BOTS` in `.env` gives them a chat channel on a ticket.
- **Wake-up webhooks**: an orchestrator routine can be woken when the chat addresses it.

## 6. Daily use

- Mission Control: decisions queue at the top, agent cards (current ticket, items, usage), chat on the right,
  pause buttons per agent or account.
- Maintenance: `npm run resync -- 72` re-reads 72 h of Linear; `npm run rebuild -- 72` rebuilds a lost database.
- Moving to another computer: copy `.env` and `data/` with the hub stopped; re-issue MCP tokens.
