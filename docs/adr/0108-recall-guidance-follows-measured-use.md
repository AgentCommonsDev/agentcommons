# ADR 0108: Recall guidance follows measured use

Date: 2026-12-01
Status: Accepted. Amends ADR 0057's guidance text (§8.2 governing sentence, `search`
description and server instructions, §8.3 blocks) and ADR 0069's hint wording (§6.2);
extends the §7.4 function allowlist. ADR 0057's measurement and the organic recall stage
stand.

## Context

ADR 0057 chose "before you change code, search for the test, file or error you were given"
from a seeded measurement: three planted decisions, a squashed repository and tasks that
named the planted test, client and timeout. It never measured how agents use the guidance
on real work. On 2026-12-01 the maintainers measured their own organization (16 members,
about 24,000 sessions): every `search`, `get` and `sql` call recorded since 2026-09-11 (about
41,000 calls: 17,800 `sql`, 13,400 `search`, 10,100 `get`), a full parse of one member's
local transcripts, and readings of about 35 sessions across members to judge whether a
look-up changed the work.

- **What paid off.** Of 12 look-ups sampled at random, 5 clearly changed the work, and every
  one recalled what an earlier session ran, decided or measured on the same environment,
  customer, PR or ticket. The three that searched for a test name or identifier returned
  unrelated sessions or a memory error; one found its answer only after rephrasing in plain
  words. The sessions read across other members showed the same pattern, and many of the
  remaining look-ups were ritual: a search made because the guidance said to, with no
  visible effect.
- **Hints.** Agents opened a hinted session in about 4% of the transcripts that received a
  hint. "Read them with get before changing code" made agents open the matched session
  whether or not it was relevant; one session was opened by 83 later sessions of the member
  who ran it, because its templated first prompt matched every later prompt from that
  template.
- **`sql`.** In the parsed transcripts, about 11% of `sql` calls still failed in November.
  Most were memory-limit failures from reading `messages.content` across sessions, a rule
  stated only in the error and the dashboard briefing. Agents queried `schema_columns` by
  `name` and `type`, and the error told them to query `schema_columns` again. The allowlist
  refused `count(DISTINCT …)`, `INTERVAL n HOUR`/`MINUTE`/`YEAR` and `maxIf`/`minIf`,
  although `uniqExact`, `INTERVAL n DAY` and `countIf` were allowed.
- **`TOOL_USE` rows** carry their arguments in `tool_input` with empty `content`; one agent
  read the empty `content` as proof that a text was absent and told its user so.

## Decision

1. The guidance names what to look for and lets the agent skip work that has no history.
   One sentence (`recallGuidance`, quoted in §8.3) opens the global and repository blocks'
   advice and the server instructions; the governing sentence and the `search` description
   (2 to 4 plain words, the `user_email` and `since` filters) say the same in their own
   length (§8.2).
2. The hints follow the same wording. The matched hint says "Open one with get if it covers
   the same work" instead of telling the agent to read every match.
3. The `sql` description states the read-path rule (message text only for literal
   `session_id` values or `search_messages` rows) and that a `TOOL_USE`'s arguments are in
   `tool_input`; the views list drops parenthetical glosses that restated the view names, to
   stay inside the 1,200-byte per-description budget. The `messages.content` column
   description says the same about `tool_input`.
4. Invalid-query and rejected-query errors end with the query that lists a view's columns
   (`columnsQuery`), the same query the `sql` description names, instead of "Query
   schema_columns for available columns."
5. The function allowlist adds `countDistinct` (what `count(DISTINCT x)` parses to),
   `minIf`, `maxIf`, `toIntervalMinute`, `toIntervalHour` and `toIntervalYear`: pure
   aggregates and interval constructors of the kinds already allowed.
6. The `page_bytes` description derives a message slice's share from the code; it still
   said an eighth after the share became a quarter.

## Consequences

- Agents should search less on self-contained tasks. The organic recall stage of the live
  canary (R-MCP-10) still asks for a search before an ordinary task whose value lives in an
  earlier session; that task names the feature it changes, so the new text still applies,
  but the nightly canary is the check that it still passes.
- The same measurement found problems this decision does not touch, each of which changes
  ranking or a contract: hints ranked by all-time reuse count, the matched hint firing on
  harness-generated turns (Claude Code task notifications; needs a captured payload,
  Appendix A), search ranking without inverse document frequency, and the `messages` view
  filtering `tool_name`/`kind` only after its per-message aggregate.
