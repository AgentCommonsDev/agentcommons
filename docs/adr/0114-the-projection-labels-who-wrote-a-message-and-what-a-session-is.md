# ADR 0114: The projection labels who wrote a message and what a session is

Date: 2026-12-31
Status: Accepted. Refines ADR 0052 (parent links), ADR 0066 (publication), ADR 0092
(repair of the search corpus) and ADR 0098 (its columns).

## Context

A stored message with role `USER` need not be a person's. Harnesses put system reminders,
command output, finished-task notices and compaction summaries in user turns, and one agent
prompts another in one. A reader looking for what somebody asked for had to recognize
those by their text, each reader with its own list. The transcripts often say who wrote a
turn, but the projection dropped those fields.

Sessions had the same gap. The name a person gave a session and the pull requests it linked
stayed in raw records. Nothing connected two stored copies of one session. The root of a
session's parent chain was computed by the API for `get` and the tree, and an agent
writing SQL had no way to group a session's runs.

## Decision

1. **`messages.author`** is `PERSON`, `AGENT`, `SUMMARY` or `HARNESS` on a `USER` `TEXT`
   row and null elsewhere. The harness's own fields decide first, then the session's place
   (its parent's agent writes a subagent's prompts and a spawned session's first), then one
   table of harness-written text. The table is a module without imports, because the hook
   bundle reads it too. It is also the guess for a row that has no stored author. The
   search corpus and `search_messages` carry the column, so a search filters by it without
   reading `messages`.
2. **A spawned session's first prompt is `AGENT` even when the record says a human wrote
   it.** Claude Code stamps every prompt of a headless run that way, so the stamp says
   nothing about a run another session started. The prompt is the record, with every text
   block in it.
3. **`sessions.title`** prefers the name a person saved, then the harness's generated name,
   then the first `PERSON` message. **`sessions.pull_requests`** lists what the transcript
   links. Both pass redaction; only the protocol keys that carry them are structure. A pull request
   reference is put together from several fields of a record, so it is redacted again in its
   final form, at every publication.
4. **`copy_key`** is equal for copies of one session: same owner, same harness and the same
   start (Claude Code) or the same first three message times (the others). It is a hash and
   a server input, so it is not in the public catalogue. Two different sessions of one
   person that start in the same millisecond would share a key; that is accepted.
5. **`root_session_id` is computed, not stored.** Parents are linked late, hidden, shown
   and purged without a publication, and the answer differs between an admin and a member.
   The PostgreSQL control view returns both ends of the chain, from a join of the parent when
   the chain ends there and from a keyed loop when it is longer; the session views expose the
   caller's. Storing it would need a rewrite of every descendant on
   each of those events. A recursive query per row was tried first and did not finish
   30,000 sessions in the control role's five seconds.
6. **Stored sessions are rebuilt.** Two control columns hold the version of the rules that
   wrote each session and the published revision that version wrote completely, the search
   corpus copy included. A job publishes each session behind either again from raw records,
   through the ordinary outbox, lease and fence. The alternative was a mutation in the
   store, which cannot run the normalizers. A redaction rescan would do the work but
   creates a run admins see and a new generation. Uploads record both columns too, so the
   control row is the checkpoint. The revision is there for what the version cannot tell: a
   server of the release before, running beside this one during a deploy or after a
   rollback, publishes unlabelled rows without touching either column, and a corpus copy
   can fail after its publication committed. Every maintenance
   tick asks control for one stale session.
7. **A null author is left out of a message's digest**, so a rebuild writes only the rows
   that gained a label, and vectors survive when no text changed.
8. **`GET /sessions?recall=true`** items carry `pull_requests`, the 50 most recently linked.

## Consequences

- Until a session is rebuilt its authors are null, its title follows the old rule and its
  pull requests are empty. Readers treat a null author as unknown and may guess from the
  shared table. `root_session_id` is right at once for every session.
- A tick that falls between a publication and its corpus copy rebuilds that session once
  for nothing. A session whose corpus copy keeps failing is rebuilt at every tick.
- A rebuild gives each session a new revision and one audit row. It rests as long as it
  works, on its own queue. Sessions tried before come after the others, so ones that keep
  failing cannot use up every run.
- A server of the release before does not select a queued `reproject` row. If an upload
  arrives first, that server publishes past the row and leaves it. Outbox recovery ignores
  rows at or below the published revision, and the session, stale by then, is rebuilt, which
  deletes the row. After a rollback, a session whose rebuild was queued and not published
  waits for its next upload or for the new release.
- A pi session that names a branch and has never displayed one is not rebuilt. The upload
  that brings the branch labels it.
- Harness wording changes. A new injected block without evidence reads as `PERSON` until
  the table names it; raising `PROJECTION_VERSION` then relabels stored sessions.
- Codex, Gemini, pi, Antigravity and OpenCode state no author, so theirs rests on the
  session's place and the table.

## Verification

Unit tests hold the author, title and pull request rules. The integration test
`apps/api/test/session-labels.integration.test.ts` holds the labels through ingest, the
migration of an existing database, a rebuild that is killed and resumed, a session an older
server published after its rebuild, a corpus copy that failed, and roots as
admin and member with a hidden middle, a purged ancestor and a late link, compared with the
API's own walk.

Measured on one developer machine under the unchanged reader limits, 30,000 sessions of
five revisions, two thirds of them with a parent, and 120,000 messages. Medians of five
runs, admin / member; "before" is the same statement on the commit this change builds on.

| read                                                   | before       | after        |
| ------------------------------------------------------ | ------------ | ------------ |
| `SELECT count() FROM sessions`                         | 209 / 185 ms | 204 / 195 ms |
| `SELECT session_id,parent_session_id FROM sessions`    | 202 / 187 ms | 201 / 193 ms |
| count of `messages` with `role='USER' AND kind='TEXT'` | 129 / 132 ms | 130 / 135 ms |
| count of `messages` with `author='PERSON'`             | -            | 114 / 118 ms |
| 20 newest `PERSON` messages with content               | -            | 161 / 162 ms |
| count of `search_messages`, 120,000 matches            | 45 / 44 ms   | 44 / 44 ms   |
| the same with `author='PERSON'`                        | -            | 40 / 45 ms   |
| `get` of one session (median of seven)                 | 258 / 243 ms | 257 / 240 ms |
| recall list of 50 (median of seven)                    | 801 / 759 ms | 768 / 746 ms |

The roots were measured on 30,000 sessions with 1.8 million messages, a third of them with a
parent and one in ten of those two levels deep, first with the loop run for every session
that has a parent and then with the join (medians of seven):

| read                                              | loop only    | join, then loop |
| ------------------------------------------------- | ------------ | --------------- |
| `SELECT session_id,root_session_id FROM sessions` | 388 / 296 ms | 300 / 282 ms    |
| sessions grouped by `root_session_id`, top 20     | 399 / 299 ms | 284 / 268 ms    |
| the same rows without the root                    | 273 / 237 ms | 266 / 238 ms    |

The control view returns those 30,000 rows in 13 ms without the roots, when PostgreSQL drops
the join, and in 42 ms with them (71 ms with the loop alone). Asking for one stale
session when there is none takes 5 ms. A rebuild of 41 sessions of 1,000 messages
took 14.3 s with its pauses, 170 ms of work each (198 ms at most). Uploads published
during it took 218 ms at the median and 247 ms at the 95th percentile, against 206 and
254 ms after it.
