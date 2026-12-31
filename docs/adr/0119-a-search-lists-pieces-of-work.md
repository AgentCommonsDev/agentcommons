# ADR 0119: A search lists pieces of work, and an empty one lists sessions

Date: 2026-12-31
Status: Accepted. Refines ADR 0074, ADR 0078, ADR 0090, ADR 0098 and ADR 0113. The REST
output keeps its shape and its row per session.

## Context

An agent searches to find the earlier work it should open. ADR 0113 gave it one row per
session, which left these gaps:

- One piece of work is often several sessions: a session, the subagent runs it started, and
  copies made when it was moved to another machine or resumed under a new id. They hold much
  the same text, so together they could fill a page.
- Text an agent wrote to its subagent is stored as USER text and ranked like something a
  person typed (ADR 0114 records which is which, but search ignored it).
- The excerpt showed the first matching word of a long message, often far from the passage
  that answered the query.
- A search that hit a reader limit looked at the 50 most recently active sessions once and
  stopped, whatever dates were asked for.
- "What was done yesterday" and "what did this colleague work on" needed `sql`: dates had to
  be timestamps, members had to be full addresses, and an empty query returned one arbitrary
  message per session.

## Decision

1. **A row is a piece of work.** For the `search` tool the candidates are grouped by the
   root session's `copy_key`, or its id when it has none. A row names the session and message
   that matched best, `root_session_id` when that session is a run of another, and
   `copies_hidden` when copies were merged. `total_sessions`, `limit` and `cursor` count rows.
   A fork counts as a copy of the session it left. A query that names sessions in
   `filters.session_id` keeps a row for each of them. The place of a session comes from
   `session_places`, a narrow internal view over the live control scope.
2. **Paging is a snapshot.** The cursor carries the time of the newest message the first page
   matched, and later pages ignore messages with a later time, so a session that goes on
   writing cannot move a row across a page edge. That time is the message's own, which the
   harness recorded, because the search corpus holds no receipt time. A message uploaded late
   with an earlier time can therefore still move a row. The cursor also carries whether the
   first page used the session-level matcher of ADR 0081; before this a continuation of such
   a page used the strict matcher. That matcher asks what a whole session holds, so later pages
   read it as of the snapshot time, through `search_messages_session_as_of`.
   Cursors issued by an earlier release are refused as invalid.
3. **Text by an agent counts one fifth.** A match whose `author` is AGENT has its rank
   multiplied by 0.2. SUMMARY keeps its full weight, because a compaction summary describes
   the work. The teammate boost of ADR 0090 is unchanged. A message whose author has not been
   recorded yet keeps full weight until the session is rebuilt.
4. **The excerpt is the best passage.** It is the window of the message that holds the most
   distinct query words, compared after the same inflection rules the index uses. A match in
   USER text names its `author`.
5. **An unfinished search goes on in batches.** When a first page hits the time or memory
   limit, the search picks the sessions the filters allow, most recently active
   first, and reads them 50 at a time, doubling to 1,000, until its time is spent. `since`
   leaves out sessions last active before it, because a message is received after it is
   written. `until` leaves out none: a copied or resumed session can hold messages older than
   its start, so sessions that started later are only read last, and the search is complete
   when they too were read. A batch that meets a limit is read again with a fifth of the
   sessions, down to one. The next ones double again,
   so a few long sessions do not slow the rest. A piece of work larger than a batch is read in parts whose results
   are joined into its one row. It is the
   same read as the first attempt, under one 6.5 second budget: at most 3.5 seconds go to the
   whole search and one second is kept for the rows. A later page has to cover everything, so
   its whole search keeps the reader's full time. `note` says how many sessions were covered
   and between which days. If the batches reach every session the page is complete. When they
   do and find nothing, the session-level matcher of ADR 0081 gets the rest of the time over
   the same sessions; if it finishes no batch the search stays unfinished, and `note` says so.
   Batches of a search that uses embeddings rank by words only.
6. **Dates, names and people are said plainly.** `since` and `until` accept a plain date,
   meaning that UTC day; `until` includes all of it. `user_email` accepts a first or full
   name; no match or several is an error that lists the candidates the caller can see, which
   for a member excludes anyone known only through private sessions. `role: "PERSON"` means
   `author = 'PERSON'`, and `hidden.messages_not_by_person` counts the USER matches it left
   out. For a session projected before authors were stored, the shared rule in
   `packages/core/metadata/author.ts` judges up to 1,000 of its turns when it is asked, and up to 1,000 in each batch of an unfinished search. With embeddings it also judges the
   1,000 nearest in meaning. Embeddings rank the messages left out apart from the kept ones, so they
   take no place from them.
7. **An empty query is a list.** It returns the work with messages in the dates asked for,
   latest first, 20 a page. `active` and `message_count` cover those messages only, and
   `started` is given when the session began on an earlier day. Subagent runs and sessions
   the model never answered are left out and counted in `hidden`. `include_subagents: true`
   lists the runs, and with `filters.session_id` only the runs of those sessions: what an
   agent started, not forks, and the newest 3,000 when there are more. A session the caller
   names is always shown. Naming a session the caller cannot see gives nothing, and a run
   whose parent the caller cannot see is listed as work of its own.
8. **The first page names what else is active here.** When the key belongs to an
   installation, `active_on_this_machine` holds up to five root sessions active on it that
   the page does not list.

REST and the dashboard share the ranking, the excerpt and the batches. Their fields, their row
per session and their three matches a session are unchanged.

## Consequences

- An agent that wants the runs of a session asks for them by its id.
- Placing the sessions adds a read of the organization's control rows, about 55 ms of 30,000
  sessions, and a second join of the authors. The messages of a page are read beside its
  headers instead of after them, which saves more than that.
- A tool call that finds nothing still reads the titles of the active sessions it names,
  which is most of what the miss in the table costs.
- The names and dates are for the tool only. REST still takes full addresses and timestamps.
- The tool's definition is 5.5 KB, about the size it had; the default catalog stays under
  12 KB.

## Verification

Measured on 30,000 sessions and 1.8 million messages, a third of them in subagent runs, with
the unchanged reader limits (5 seconds, 2 threads, 256 MiB). "Before" is the commit this
change builds on. Each figure is the median of seven whole searches in milliseconds, as
admin / member, with the two versions taking turns on the same data.

| Search                              | Before    | After     |
| ----------------------------------- | --------- | --------- |
| Tool, a word in every session       | 598 / 580 | 597 / 562 |
| Tool, a rare word                   | 521 / -   | 502 / -   |
| Tool, a word with no match          | - / 217   | - / 491   |
| Tool, two words                     | 560 / 556 | 518 / 519 |
| Tool, with `since`                  | 559 / 542 | 502 / 502 |
| Tool, by first name                 | -         | 747 / 711 |
| Tool, `role: "PERSON"`              | -         | 540 / 521 |
| REST, a word in every session       | 574 / 581 | 497 / 503 |
| REST, two words                     | 532 / 531 | 460 / 428 |
| REST, empty query in one repository | 701 / 660 | 553 / 512 |
| List, one day                       | -         | 441 / 428 |
| List, everything one member did     | -         | 691 / 628 |

With the first statement made to run out of its 3.5 seconds, a word search covered 3,550 to
4,560 sessions and a list about 4,550, a search of one repository covered all 3,300 of its
sessions, and every case ended within 5.8 seconds. Picking the sessions takes about 170 ms
from `session_places`, and about 350 ms from `session_details` when a filter needs it.

`apps/api/test/search-work.integration.test.ts` covers rows, copies, paging while a session
writes, weights, dates, names, PERSON, the list and the active sessions, as well as one scan
of each relation per page. `apps/api/test/search-shape.integration.test.ts` covers batches
after a time and a memory limit. `packages/core/format/format.test.ts`,
`packages/core/schemas/contracts.test.ts` and `apps/api/test/search-excerpt.test.ts` cover the
output, the input and the excerpt.
