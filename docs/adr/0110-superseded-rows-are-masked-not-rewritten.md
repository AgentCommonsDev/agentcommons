# ADR 0110: Superseded rows are masked, not rewritten out

Date: 2026-12-09
Status: Accepted. Changes how §5.2's per-session reclaim of superseded rows is executed.
What is reclaimed, when, and what readers see are unchanged (R-ING-17, R-ING-18).

## Context

After a publish that changed rows, at every tenth revision of a session or after more than
1,000 changed rows, the worker deletes the session's rows that a newer row shadows. It ran
six `ALTER TABLE … DELETE` statements with `mutations_sync=2`, one per trace table.

An `ALTER TABLE … DELETE` rewrites every data part that holds a matching row. A session's
rows end up in the table's largest merged parts, so one reclaim of a few kilobytes of dead
rows rewrote parts of several gigabytes, and ClickHouse keeps the replaced parts for
`old_parts_lifetime` (eight minutes) afterwards.

On the maintainers' deployment on 2026-12-08 this was 2,498 part rewrites and 27.5 GiB
written in the busiest hour, against about 31 GiB of live data. The 60 GB volume filled.
Mutations could then not complete, the unfinished ones reached the limit of 1,000 on
`messages`, and every publish failed for 18 hours. Uploads were kept in the outbox and
nothing was lost. After the volume was enlarged, draining the backlog rewrote 201 GiB in
twelve minutes and published about one session a minute, because each publish waited for
its rewrites.

## Decision

The reclaim of superseded rows uses a lightweight delete (`DELETE FROM … WHERE`, with
`lightweight_deletes_sync=2`). ClickHouse writes only the row mask of the affected parts
and links the other columns, readers stop seeing the rows when the statement returns, and
a later merge drops the bytes.

Purge and redaction-generation cleanup keep `ALTER TABLE … DELETE`. Their rows are a
deleted session or a redacted secret, and those bytes must be gone from disk when the
statement returns, not at some later merge. Both are rare.

## Consequences

- A reclaim costs kilobytes of writes where it cost the size of the session's parts.
- Dead superseded rows keep their disk space until their part next merges. A part at the
  maximum merge size may never merge again, so some of that space is not returned. These
  rows are a small share of a part and were already redacted and published once.
- Superseded rows are not secret from anyone who could read the published session, so
  leaving their bytes for a merge exposes nothing new.
