# Comment protocol (bots that can only comment on Linear)

A bot with no MCP connection takes part by writing normal Linear comments that contain small fenced code
blocks with the language `hub`. The hub polls Linear, parses these blocks and answers on the ticket when the
bot must act (claim conflict, correction, pause). It also reads edits of a comment.

## Identity

- First line of every comment: `Bot ID: <bot-id>` (or put it in the CLAIM / CHECKPOINT / DONE line).
- The hub knows the bot's account from the Linear user that posts the comment.
- A ticket is the bot's only if it carries the bot's label **and** is assigned to the bot's account.

## Blocks

One JSON object per line inside a ```` ```hub ```` block. Several lines are allowed in one block.

| Purpose | Block |
|---|---|
| Claim entities before editing | `{"type":"claim","entities":["crm:account:4512","crm:account:4513"]}` |
| Acknowledge directive N | `{"type":"ack","directive":N}` |
| Items done today (UTC), replaces the previous report | `{"type":"usage","items_done":12}` |
| Share a trap | `{"type":"remember","kind":"warning","key":"short-key","value":"one or two sentences"}` |
| Ask the owner | `{"type":"decision","title":"...","context":"...","options":[{"key":"a","label":"..."},{"key":"b","label":"..."}],"recommended":"a","category":"rule","links":[{"label":"...","url":"..."}],"dedupe_key":"..."}` |
| Manual task for the owner or engineers | `{"type":"manual_action","title":"...","instructions":"...","owner":"owner","follow_up":"...","dedupe_key":"..."}` |
| Close a decision you applied | `{"type":"decision_done","id":N,"note":"what was done"}` |
| Account quota (orchestrator of a plan-based account) | `{"type":"account_usage","weekly_used_pct":59,"resets_at":"2026-01-08T14:00:00+00:00","on_demand_usd":0,"as_of":"2026-01-05T11:54:00+00:00"}` |

Decision fields: `title` = one short question; `context` = 2-6 lines of evidence; 2-5 options;
`category` = routing | merge | identity | rule | data | access | other; `priority` = "high" only when work is
blocked or money is being spent; the same `dedupe_key` updates the item instead of duplicating it.

## Directives

A comment starting with `HUB DIRECTIVE #N -> <bot-id> (account <account>)` is an instruction from the
orchestrator. If the bot ID or account is not yours, ignore it. Otherwise apply it and add
`{"type":"ack","directive":N}` to your next comment. Paused or over budget: post a checkpoint and stop.

## Claim conflicts

If the hub replies that some entities are "held by" another agent, skip them and list them as skipped
(reason: held by <agent>).

## Never

- Estimate or invent usage numbers: leave out (or `null`) what you cannot read.
- Put secrets, keys or personal data in comments.
- Take a ticket without your label and your account as assignee.
