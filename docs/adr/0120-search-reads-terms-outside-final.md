# ADR 0120: Search reads the stored terms outside `FINAL`

Date: 2026-12-31
Status: Accepted. Refines ADR 0092 and ADR 0098. The matchers return the same rows and ranks.

## Context

The hosted corpus holds 6.4 M messages in 40,000 sessions. After the release of ADR 0114, whose
worker rebuilds every stored session, most searches ran out of time and covered 20 to 64 sessions.

`search_messages` selected the rank, which reads `search_terms`, from `messages_current FINAL`.
With a skip index, `FINAL` must also read every granule whose key range meets a selected one, or
an older revision could win. The corpus is ordered by session id, and ClickHouse orders UUIDs by
their second half, so even version 7 ids are scattered: a small new part spans the whole key
range. For a query with 29 hits the text index selected 12 of 787 granules and `FINAL` read 753
of them, and `search_terms` is most of the corpus's bytes. The rebuild added such parts all the
time, but any upload to an older session does too.

## Decision

Each matcher reads the corpus twice and joins on `(session_id, message_id, revision)`:

- The live side uses `FINAL` and selects no terms. The text index answers the match, so this
  side reads narrow columns only.
- The stored side reads the terms of the matching rows without `FINAL` and computes the rank.

A row counts only when the live side has it, so an older revision that still holds the query
cannot return. Rows of one message at one revision hold the same terms, and `ANY` keeps one of
them, so a copy left by a republish is not a second hit.

## Alternatives

- **`IN (message_id, revision)` instead of a join:** counts the unmerged copies. The hosted
  corpus had 124 among 7,551 hits of one query.
- **Limit `FINAL` to the sessions with a match:** exact and as fast for rare words, but words
  found in thousands of sessions gain nothing.
- **`use_skip_indexes_if_final_exact_mode=0`:** can return an older revision.
- **Merge the table by hand:** lasts until the next uploads.

## Verification

On the hosted corpus during the rebuild, old and new matchers returned the same messages and
ranks. The machine was busy and one query's times varied by a factor of two.

| query                                     | before      | after         |
| ----------------------------------------- | ----------- | ------------- |
| three words, 31 hits                      | 4.9 to 12 s | 0.65 to 0.9 s |
| three words, 7,554 hits in 2,364 sessions | over 14 s   | 2.6 to 6.4 s  |
| two words, 64,951 hits in 7,344 sessions  | 6.2 s       | 4.1 to 6.8 s  |
| one word within a batch of 50 sessions    | 1.7 s       | 0.6 s         |

A query with hundreds of thousands of hits still exceeds the reader's time and goes on in batches
(ADR 0119). `search-scale.integration.test.ts` ranks 2 M hits under the 256 MiB reader limit and
counts a message once beside its copies and older revisions.
