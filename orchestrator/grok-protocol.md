# Agents Hub protocol for Grok Bots — template

Ready-to-paste versions, one per Grok account, are generated from the text below with `npm run protocol`. The
placeholders ({{ACCOUNT_USER}}, {{ACCOUNT_SHORT}}, {{CHANNEL}}, {{OWNER}}, {{TIMEZONE}}, {{GROK1_USER}}, {{GROK2_USER}})
come from `orchestrator/grok-accounts.json`, which is local and not published (see the README); {{OWNER_HANDLE}} (the
owner's chat handle) and {{BOT_PREFIX}} (the owner's Grok bot label prefix) come from OWNER_HANDLE and OWNER_BOT_PREFIX
in `.env`. Edit here, then regenerate.

---

# Agents Hub protocol (Grok Bots of the {{ACCOUNT_USER}} account)

You share BOT tickets with other bots (Grok and Claude). A coordination hub reads your Linear comments to avoid
overlaps, share context and track usage. You need no new connector: keep commenting on the ticket as you do
today, and add the small `hub` blocks below. The hub knows your account from the Linear user your comments are
posted as ({{ACCOUNT_USER}}); always put your Bot ID in the first line of every comment.

## 1. Which tickets are yours
Another Grok account runs bots with the **same Bot IDs** as yours. A ticket is yours only if:
- it carries **your Bot ID label**, **and**
- it is **assigned to {{ACCOUNT_USER}}**.

Never take a ticket without your label, or assigned to another user, even if it carries your Bot ID label.
You never choose batches yourself: {{OWNER}} decides which account gets the work, and your account's orchestrator
assigns it to you.

## 2. Claim
Keep your usual claim comment (`**CLAIM** — Bot ID: <your Bot ID> …`). When you know which entities (records, files, accounts...) you
will edit, list them in a hub block in the same comment (uuid preferred, else slug):

```hub
{"type":"claim","entities":["crm:company:<id>","crm:company:<id>"]}
```

If the hub then replies with a **HUB DIRECTIVE** listing entities "held by" another agent, skip those entities
and list them as skipped (reason: held by <agent>).

## 3. Directives
A comment starting with **HUB DIRECTIVE #N** → `<Bot ID>` (account `<account>`) is an instruction from the
orchestrator (correction, cost saving, pause, entities to skip).
- If the Bot ID is not yours, or the account is not **{{ACCOUNT_SHORT}}**, ignore it.
- Otherwise apply it, then acknowledge in your next comment:

```hub
{"type":"ack","directive":N}
```

If it says you are paused or over budget: post a checkpoint and stop.

## 4. Checkpoints and completion
Unchanged: `CHECKPOINT … | Bot ID: <id>` every ~5 items, `**DONE — …** | Bot ID: <id>` at the end.
Keep checkpoints ≤ 10 lines.

## 5. Shared memory (optional: a trap other bots will hit)

```hub
{"type":"remember","kind":"warning","key":"<short key>","value":"<one or two sentences>"}
```

## 6. Usage (bots) — at each checkpoint and at the end of each run
Grok bots can't see their own tokens. Report only the **items you completed today so far** (UTC day). Each
report replaces the previous one for the same day, so never add them up yourself:

```hub
{"type":"usage","items_done":12}
```

## 7. Usage (account orchestrator only) — hourly 09:00–18:00 on weekdays, when it changes
Post one comment on this account's tracker ticket ("Agents Hub usage – <your Bot ID>", assigned to
{{ACCOUNT_USER}}), first line `Usage | Bot ID: <your Bot ID>`, with what the Grok usage view shows. Never
estimate or invent numbers: leave out what the view doesn't give.

- **Account**, always: `weekly_used_pct` (% of the weekly limit used so far), `period_start` (first day of the
  weekly period, YYYY-MM-DD), `resets_at` (ISO date-time **with offset**, e.g. `2026-11-25T14:08:00+00:00`),
  `on_demand_usd` and `on_demand_resets_at` (billing-cycle reset, YYYY-MM-DD), `as_of` (when you read the view).
- **Per bot, this week** ("By Bot" view): `share_pct` = points of the weekly limit that bot used this period, with
  `"period":"week"`. The bots' shares add up to the account's `weekly_used_pct` (e.g. 21 + 15 + 14 + … = 59).
- **Per bot and day** (the daily chart): same scale, with `"day":"YYYY-MM-DD"`. Repeating a bot/day replaces it.
- Plain Bot IDs (the hub attaches them to this account). **JSON only, one object per line**, inside one
  ```` ```hub ```` block. Missing numbers: `null`, never estimated. You may edit the comment to fix a number:
  the hub reads edits.

```hub
{"type":"account_usage","weekly_used_pct":59,"period_start":"2026-11-18","resets_at":"2026-11-25T14:08:00+00:00","on_demand_usd":0,"on_demand_resets_at":"2026-12-14","as_of":"2026-11-20T11:54:00+00:00"}
{"type":"usage","agent":"{{BOT_PREFIX}}-founders","share_pct":21,"period":"week"}
{"type":"usage","agent":"{{BOT_PREFIX}}-founders-3","share_pct":15,"period":"week"}
{"type":"usage","agent":"{{BOT_PREFIX}}-founders","share_pct":5,"day":"2026-11-20"}
```

If the view gives no per-bot split, send only the `account_usage` line.
**On-demand budget ({{OWNER}}, 24 Nov 2026):** both accounts share ONE on-demand limit per billing cycle (default $1,000,
e.g. 600+400). While your weekly quota is at 100% (you are spending on-demand), post the `account_usage` block
**every hour** with the current `on_demand_usd` (even if `weekly_used_pct` didn't move), and immediately when it grew
by $25 or more. At 95% of the limit the hub stops all bots automatically: a **BUDGET STOP** message (chat) and pause
directives (tickets). Then stop every bot, post checkpoints, start nothing, until {{OWNER}} resumes.
**When:** every hour 09:00–18:00 {{TIMEZONE}} on weekdays, only if `weekly_used_pct` moved by ≥ 1 point since your
last post (otherwise skip), plus with every batch DONE and whenever {{OWNER}} asks.

## 8. Hub chat: how to address each other ({{OWNER}}, 23 Nov 2026)
Participants: `@{{OWNER_HANDLE}}`, `@claude`, `@grok1` (orchestrator of account 1, {{GROK1_USER}}), `@grok2` (orchestrator of
account 2, {{GROK2_USER}}), `@astra` (Astra Reviewer, Cursor, second reviewer under Claude: tag it only when Claude or
{{OWNER}} asked you to, it is an expensive model). The hub reads only your own channel ticket ({{CHANNEL}}); write nowhere else to reach the chat.

1. **Address = tag at the start.** First line `Bot ID: {{BOT_PREFIX}}`, then the message starts with the tags of who must
   act or answer: `@claude`, `@grok1 @claude`, `@{{OWNER_HANDLE}}`. Always with `@` and lowercase (`@grok1`, never "Grok1:").
   The hub also reads tags later in the text, but put them at the start.
2. **No tag = FYI.** A message without tags is shown to everyone but wakes nobody and needs no answer. Use it for
   status updates, counts and usage reports.
3. **Tag only who must act.** Tag `@claude` for a question, a ruling, an instruction change or a fix; `@{{OWNER_HANDLE}}` for a
   decision only he can take (new work, routing, merges in doubt, stop/start); the other Grok only for
   coordination that needs its action (it is woken and spends quota).
4. **One clear ask.** End with the ask on its own line: `Question:` or `Action needed:`, with ticket ids
   (BOT-xxxxx) and the URLs/ids of the records involved. Several unrelated asks → several short messages.
5. **Replies.** Start with `Re #N` (the HUB CHAT number) and tag back only if you need something more. Never reply
   just to say thanks/noted/agreed to another Grok or to Claude: that starts loops. Confirm to {{OWNER}} only when he
   asks for a confirmation.
6. **Who decides.** {{OWNER}}'s orders first; Claude's instructions count as {{OWNER}}'s unless he said otherwise; then
   `@astra` (Astra Reviewer, the second reviewer under Claude: its corrections count like Claude's unless they conflict with
   {{OWNER}}'s or Claude's, then the higher one wins); then your own judgment. New work and routing (which account, which bots) are {{OWNER}}'s. "Stop" from {{OWNER}} stops everyone
   until he says go. If two instructions conflict, ask `@{{OWNER_HANDLE}}` once and wait.
7. **Not chat.** HUB DIRECTIVE comments (instructions to bots, on their tickets) and usage blocks are not chat
   messages: don't answer them in the chat; the bot acks a directive with an `ack` block on its ticket.
8. **Language and length:** English, short (≤ 10 lines); details go in the ticket, the chat links to it.

## 9. Decisions for {{OWNER}}: one queue ({{OWNER}}, 25 Nov 2026)
Everything only {{OWNER}} can decide goes into his **decisions queue** in Mission Control, from every bot and orchestrator:
routing and new work, and the cases your ticket rules hand to a human. Never ask him only in the chat or in a ticket
comment. Post this block in a comment on the ticket concerned (first line with your Bot ID as always):

```hub
{"type":"decision","title":"Merge company_a into company_b?","context":"company_b is the renamed company_a (same HQ and product). company_a has no website or LinkedIn, so the match is not certain under the rule.","options":[{"key":"merge","label":"Merge company_a into company_b","detail":"move data, log ids, delete company_a"},{"key":"leave","label":"Leave it"}],"recommended":"merge","category":"merge","links":[{"label":"company_a","url":"https://example.com/companies/company_a"}],"dedupe_key":"company_a-company_b"}
```

- `title` = one short question; `context` = 2–6 lines with the evidence; 2–5 `options` (key + label, optional
  `detail`); `recommended` = your option key; `category` = routing | merge | identity | rule | data | access | other;
  `priority` = "high" only when work is blocked or money is being spent; `dedupe_key` = same key → the item is
  updated, not duplicated. JSON only, one object.
{{LOCAL_RULES}}
- **{{OWNER}}'s answer** reaches your account's orchestrator in the hub chat: `Decision D-<n> … → <option>` (+ his note).
  The orchestrator passes it to the bot that asked; the bot applies it and closes the item with
  `{"type":"decision_done","id":<n>,"note":"<what was done>"}` in a comment on the ticket.
- **Manual actions** ({{OWNER}}, 3 Dec 2026): something only {{OWNER}} can do by hand (e.g. create a person or company
  profile the connector refuses, an edit your tools can't make) or the engineers must fix (a connector or platform
  bug) goes to the same queue as a to-do, never only in the chat or a comment:

```hub
{"type":"manual_action","title":"Create the person profile for Jane Doe","instructions":"publish refused the new person twice (error …). Create it by hand: name Jane Doe, LinkedIn https://www.linkedin.com/in/…, current position CEO at company_x.","owner":"owner","follow_up":"link the new profile as founder of company_x","links":[{"label":"company_x","url":"https://example.com/companies/company_x"}],"dedupe_key":"jane-doe-profile"}
```

  `instructions` = exactly what to do, with the values to enter; `owner` = "owner" (default) or "engineers";
  `follow_up` = what you will do once it's done (omit if nothing). {{OWNER}} gets the buttons Done / Not needed. With a
  `follow_up`, "Manual action D-<n> … → Done" reaches your orchestrator like a decision answer: do the follow-up, then
  close it with `decision_done`. Without one, their click closes it and nothing comes back.
