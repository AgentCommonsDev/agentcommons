# ADR 0106: Search context rows skip META records

Date: 2026-11-28
Status: Accepted. Narrows §7.2's `context`; ranking and hits are unchanged.

## Context

`context` counted every non-thinking message either side of a hit. META records (harness
housekeeping such as deferred-tool deltas, stop-hook summaries and Codex base instructions)
are never searchable, but they sit between the messages an agent can act on. On the hosted
corpus two of every three context rows in a block were META, so a default `context: 1`
search usually showed no real neighbour at all, and each one cost response budget.

## Decision

- Context rows skip thinking records and every META record except the anchoring message
  itself. A ranked hit is never META; a filter-only browse may anchor on one, and that
  anchor stays so its block still has a row to stand on.
- `get` is unchanged: META records stay readable by sequence number.

## Consequences

- A `context` of 1 now shows the nearest actionable messages, so neighbours can be further
  apart by `seq` than before.
- Agents that want the housekeeping read it with `get` and `kinds`.

## Verification

`apps/api/test/search-shape.integration.test.ts` (R-SRCH-24) places a META record after a
hit and checks it is not returned as context.
