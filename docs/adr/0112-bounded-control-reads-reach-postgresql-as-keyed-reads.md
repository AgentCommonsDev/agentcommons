# ADR 0112: A bounded control read reaches PostgreSQL as a keyed read, and a header is one query

Date: 2026-12-10
Status: Accepted. Refines ADR 0111: removes `session_details_by_parent`, changes how the
bounded relations filter control and how `get` and `GET /sessions` read a header's
relatives. No response changes. Row policies are unchanged.

## Context

After ADR 0111 the hosted deployment (30,700 sessions) answered `GET /sessions/{id}` in
1.6 to 1.9 s and a list page in 2.7 to 3.1 s. Sampling ClickHouse there showed a by-id
query of one session still reading about 140,000 rows, and the children query of a header
as the slowest of its three.

Statement logging on the scale fixture (30,000 sessions) showed why:

- The bounded relations filtered the control table with `session_id IN {session_ids}`.
  ClickHouse sends `IN` over constants to a PostgreSQL-engine table but not `IN` over an
  array, so each of a relation's three control reads fetched every control row of the
  organization and filtered it in ClickHouse.
- `session_details_by_parent` bounded its scans by a subquery of control, which is not
  sent either.
- The row-policy lookup of ADR 0062 does run once per query, as designed. But a `get`
  header was three queries (row, parent, children) and a list page two, and each paid the
  lookup and its own planning. A trace of one bounded header query, 190 ms on the fixture:
  about 80 ms planning, 38 ms the policy lookup, 28 ms control reads, 43 ms execution.

## Decision

1. **A bound spells its control filter as a list.** `sessionIdsBound` filters a control
   column with `IN (ids[1], …, ids[128])`, which ClickHouse folds to constants and sends to
   PostgreSQL as a keyed read. An index past the array's end is the zero UUID, which names
   no session. An array longer than 128 takes the array form: the same rows, read the
   former way. Scans of ClickHouse tables keep `IN` over the array, which prunes by key.
2. **Children are named by control, then read by id.** The API reads the control ids of
   the children of a batch from PostgreSQL in the read's fenced transaction and passes
   them to `session_details_by_id` or `sessions_by_id`. They are candidates only: the
   relation and its row policies decide which the caller sees, as they decide for any id.
   `session_details_by_parent` is removed. Control gains an index on
   `(organization_id, parent_session_id)`, which this read and the child count of the
   bounded relations use.
3. **A header's row, parent and children are one query.** The ids of all three go to one
   bounded relation and the API assigns the rows their roles: a row is a child of a named
   session when its caller-visible parent is that session and it is not purged, first
   started first, ten per parent. `GET /sessions` reads its page the same way, so a page is
   the ranking scan and one bounded read.

## Consequences

- PostgreSQL statements of one `sessions_by_id` read of one session on the fixture: the
  organization's control rows once (the policy lookup) and keyed reads otherwise, where it
  fetched them four times before.
- ClickHouse queries per request: `get` header three to one, list page three to two.
- `session-read-scale.integration.test.ts` asserts that a bounded control filter of up to
  128 ids reads from PostgreSQL only the rows it matches; the bounded-relation equivalence
  test covers arrays at and past 128 ids.
- Not solved: the policy lookup still loads the organization's control rows once per
  query (ADR 0062), 38 ms of a 190 ms header query on the fixture, and still grows with
  the organization. So do the member and machine scope reads of a session relation.
- An array longer than 128 ids (a session with hundreds of subagents) is read in the
  array form and costs what it did under ADR 0111.
- The list indexes the array under one name (`{session_ids} AS session_ids_bound`, then
  `session_ids_bound[1]` and so on). As first released it spelled the parameter out per
  element, which copied the array 128 times per control read: the cost grew with the
  square of the list, and on the hosted deployment a list page holding a session with 828
  children went from 2.8 s to 3.9 s. On the fixture a bounded read of 1,200 ids took 890
  to 1,230 ms in that form and takes 210 ms in this one; 128 ids went from 340 to 170 ms.
