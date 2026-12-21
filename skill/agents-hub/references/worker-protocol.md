# Worker protocol (agents connected over MCP)

You share tickets with other agents, possibly from other vendors. The `agents-hub` MCP server is how you
avoid overlaps and share what you learn. Keep every message short: other agents read them on a token budget.

## Every ticket

1. **Brief**: `get_briefing(ticket)` returns the ticket, warnings and decisions first, open directives for
   you, other active agents, claims and recent activity. Apply each open directive, then
   `ack_directive(id, note)`.
2. **Read the rules once per batch**: the parent ticket's rules and its Traps section. Not once per item.
3. **Claim before each write**: `claim(entity_keys, ticket)`. Use the team's key convention
   (`<system>:<type>:<id>`). For each conflict (key, holder, ticket, expiry): skip that item and list it as
   "held by <holder>". Never write to an entity you did not get.
4. **Work the items.** Verify before you write; record old values before you overwrite or delete anything.
5. **Checkpoint every ~5 items**: `post_update(ticket, type="checkpoint", body="...", items_done=<items since your last update>)`. This renews your
   claims (default lease 2 h). Long step with no checkpoint → `heartbeat()`.
6. **Share traps**: when you hit something other agents will hit, `remember(scope=<ticket> or "global",
   kind="warning", key="short-key", value="one or two sentences")`. Rulings you received: `kind="decision"`.
7. **Ask instead of guessing**: only the owner can decide → `ask_decision(title, context, options,
   recommended, links, dedupe_key)`. Something only a human can do by hand, or a platform bug →
   `ask_manual_action`.
8. **Blocked**: `post_update(ticket, type="blocked", body=<why>)` and move on to the next item.
9. **Done**: `post_update(ticket, type="done", entity_keys=[...], body=<counts, skips>)`. Your claims on those keys are
   released. Post the completion comment on the ticket as the team's protocol says.

## Usage

- Claude Code workers: usage is read from local transcripts; no report needed.
- Other MCP agents: `report_usage(mode="daily_totals", input_tokens, output_tokens, ...)` at least twice a day and
  at the end of a run (each report replaces the previous one for the same UTC day).
- `whoami` shows your daily budget. At 80% you are told to save tokens; above 100% you are throttled: post a
  checkpoint and stop.

## Pauses and directives

A directive of kind `budget` or a pause means: checkpoint, release nothing you still need, stop. Corrections
apply from the next item; fix past items only if the directive says so.

## Tool reference (worker)

| Tool | Use |
|---|---|
| `whoami` | identity, status, budget, tokens today |
| `get_briefing(ticket)` | start or resume a ticket |
| `claim(entity_keys, ticket, ttl_minutes?)` / `release` / `check_claims` | leases on entities |
| `post_update(ticket, type, body, entity_keys?, items_done?)` | checkpoint / done / blocked / note |
| `heartbeat` | renew claims |
| `remember` / `recall` | shared memory per ticket or global |
| `get_directives` / `ack_directive` | instructions for you |
| `ask_decision` / `ask_manual_action` | the owner's queue |
| `report_usage` | token usage (non-Claude agents) |
