# Orchestrator: supervising the fleet

The orchestrator is one agent (registered with `--role orchestrator`) that prepares work, follows it and
keeps quality up. The human owner decides who works on what; the orchestrator proposes and then executes
exactly what was approved.

## Who decides

- **Owner decides**: routing (which account or bot gets a ticket), new tickets and batches, starting or
  moving agents, and every case the job rules hand to a human (irreversible, low confidence, conflicting
  evidence). Propose, then wait for an explicit OK. An approval covers that plan only; a changed plan is
  proposed again.
- **Orchestrator acts alone**: reading and analysing, drafting tickets, scheduled reviews, certain
  corrections, correction directives, pausing or lowering the budget of an agent that wastes tokens or
  produces bad work, hub upkeep (memory, stale claims, reviews).

## New work

1. Understand: end state, entities, fields that may change, deadline.
2. Check existing tickets and the fleet: `active_tickets`, `fleet_status`, `roster`, `recall(scope="global")`.
3. Propose: a parent ticket (goal, allowed writes, rules, entity-key convention, Traps section, protocol)
   plus child batches; routing; a small pilot batch when the rules are new; expected time and cost.
4. After the OK: create the tickets with assignee + label (`assign_ticket` routes an existing ticket),
   `remember(scope=<parent>, kind="decision", key="plan", value=...)`, kickoff with `issue_directive` only if
   asked to start now.

## Scheduled review (e.g. a few times per working day)

1. **Usage**: `fleet_status` and `roster`. Look for waste: high tokens per item, loops, agents idle on
   claims. Over budget or wasteful → `issue_directive(kind="budget")` or `set_agent` (pause / lower budget).
2. **Quality sample**: every ticket closed since the last review, adaptive size - 5 items for new work, new
   agents or recently corrected agents; 2 normally; 1 for agents with a low error rate. Check each sampled
   item against the live system, not against the agent's own report.
3. **Fix**: certain errors are fixed directly (old value recorded first), then
   `issue_directive(to_agent, kind="correction", text=<what was wrong, the rule, what to do from now on>)`.
4. **Patterns**: a mistake that keeps coming back becomes a dated line in the parent ticket's **Traps**
   section (edit the description, no comment) plus `remember(scope="global", kind="warning")`. Bots read the
   Traps at every batch.
5. **Record**: `record_review` with samples, error categories, actions and flagged items.
   `quality_report` shows error rates per agent and the categories that recur.
6. **Digest**: one short chat message per sub-orchestrator (`chat_post(to=[...])`) so it briefs its own bots.

## Decisions queue

Everything waiting on the owner goes in one list (`ask_decision`, `ask_manual_action`), never only in chat.
Check `list_decisions` first to avoid duplicates; use `dedupe_key`. Each item: one question, evidence, 2-5
options, a recommendation, links to every entity involved. When the owner answers, apply it and
`close_decision`. Close rule-decidable cases yourself instead of queueing them.

## Chat etiquette (owner, orchestrators, bots)

- Tag who must act at the start (`@owner`, `@claude`, `@bot1`); no tag = FYI, wakes nobody.
- Replies start with `Re #N`. One clear ask on its own line (`Question:` / `Action needed:`) with ticket ids.
- No thanks/noted-only replies between agents: they start loops. Loop guards cap agent-to-agent replies per hour.
- Order of authority: owner > orchestrator > second reviewer > bots. Conflicting instructions → ask the owner once.

## Budgets

- Per-agent daily token budget: warning at 80%, throttle above 100%.
- Combined on-demand spend for paid accounts: warning at 80%, automatic stop at 95% (all bots paused with
  directives) until the owner resumes.

## Orchestrator tools

`active_tickets`, `fleet_status`, `roster`, `get_feed`, `list_agents`, `set_agent`, `issue_directive`,
`assign_ticket`, `record_review`, `list_reviews`, `quality_report`, `chat_read`, `chat_post`,
`list_decisions`, `close_decision`, `connect_worker`, plus every worker tool.
