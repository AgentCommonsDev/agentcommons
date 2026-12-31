# ADR 0116: SQL answers guessed names, names unknown ones and shares its response budget

Date: 2026-12-31
Status: Accepted. Refines ADR 0003 (the `sql` tool) and ADR 0108 (error wording and the
function allowlist). Reverses the rule in §7.4 that an error never repeats any of the SQL:
it may now repeat one name.

## Context

About one `sql` call in nine failed on one deployment in December 2026. The failures came
from a few causes:

- Agents guess column names that do not exist but whose meaning is plain: `created_at`,
  `message_time`, `file_path`, `operation`. `search_messages` itself returns
  `message_time`, and the `search` filter is called `file_operation`.
- The error said "A column in this query is unavailable" without saying which.
- Text functions outside the allowlist were most of the guard's rejections.
- Cells were cut at 2 KB even when the result was one row, so agents split one message
  over many columns to read it.

## Decision

1. **Second names are resolved in the guard.** `packages/core/sql-names.ts` walks the
   vetted statement's scopes, finds each use of a second name and replaces it with its
   column. A selected one keeps the caller's name as its alias. The names are one table of
   data, no view changes, `SELECT *` and `schema_columns` stay as they were, and the query
   that runs is the one the real name would have run. A real column, an alias or a lambda
   parameter of the same name wins. When another view in reach has a column of the real name, the replacement is
   qualified. A name two joined views could both answer is left alone
   and reported with both choices, also when an outer query or a selected alias could answer it.

   ClickHouse 26.8 also accepts `ALIAS` columns in a view. That was not used: it needs an
   explicit typed column list on every view it touches, `schema_columns` would list the
   aliases, a name does not pass through a subquery's `*`, and `operation` cannot be
   expressed.

2. **`operation` is the list, and comparing it asks about membership.** `ops` holds every
   operation on the file. `operation = 'edit'` becomes `has(ops, 'edit')` and
   `operation IN ('edit', 'write')` becomes `hasAny`. `SELECT operation` returns the list,
   and `GROUP BY operation` groups by it. One row per operation would need `arrayJoin`,
   which repeats files and changes every other count in the query; a caller who wants it
   writes `arrayJoin(ops)`. `operation != 'read'` is not rewritten, because it could mean
   "never read" or "something besides read"; its error says to use `has`.

3. **An unknown name is named, with the closest real one.** For a column the same scope
   walk runs over the caller's statement after ClickHouse has refused it. For a view or
   function the guard already knows. Closeness compares whole words, then spelling, and the
   last word of a name breaks near-ties; up to three equal candidates are listed. With none,
   the message gives the query that lists the columns or views.

4. **A name cannot carry a value.** It is read from the parsed statement and never from
   ClickHouse's message, which quotes expressions and literals. It must be an identifier of
   at most 64 letters, digits and underscores, and is withheld if the statement anywhere
   writes it next to a quote: `title = "a_customer"` is an identifier to ClickHouse and a
   value to its author. When the walk cannot know a scope's columns (a recursive CTE, a
   qualifier nothing has) the message is the general one, as before.

5. **Cells share the response budget.** The rows to keep are chosen with cells cut at 2 KB,
   as before, so no result loses a row. What those rows leave of the 256 KB then raises the
   limit for the cut cells, the same for all, up to the whole budget for a single value. Cells that all fit whole are
   sent whole.
   `truncated_cells` lists the cells still cut.

6. **More text functions.** Each is a pure function of its arguments, runs regular
   expressions on RE2 (no backtracking) and allocates its output under the query's memory
   limit: `extract`, `extractAll`, `extractGroups`, `extractAllGroupsVertical`,
   `regexpExtract`, `splitByChar`, `splitByString`, `splitByRegexp`, `splitByWhitespace`,
   `splitByNonAlpha`, `replaceOne`, `replaceRegexpOne`, `replaceRegexpAll`,
   `countSubstrings`, `countSubstringsCaseInsensitive`, `countMatches`,
   `countMatchesCaseInsensitive`, `multiSearchAny`, `multiSearchAnyCaseInsensitive`,
   `arrayStringConcat`, `substringIndex`, `trimLeft`, `trimRight`. `groupArray(n)(x)`
   already passed and now has a test.

   Refused relatives, one reason each:
   - `multiMatchAny` and its family: compile patterns with Hyperscan, whose build cost is
     not RE2's and was not reviewed.
   - `ngrams`: returns many times its input, and nobody asked for it.
   - `extractKeyValuePairs`: a configurable parser; `extractAllGroupsVertical` covers it.
   - `format`, `leftPad`, `rightPad`: build text rather than read it; `concat` covers it.
   - `groupConcat`: `arrayStringConcat(groupArray(n)(x), ',')` says the limit.

7. **Two more native errors are the caller's.** Comparing a list with one value (130) and an
   invalid regular expression (427) were `500 QUERY_FAILED`; both are `400 QUERY_INVALID`.

## Consequences

- The guard's column lists come from the static view catalog, and from a catalog of the
  table functions that `schema_functions` is generated from. A column added to a view or to
  `search_messages` must be added there or an error could call it unknown. Integration tests
  compare both with the database.
- A result can be larger than before, up to the unchanged 256 KB limit, when it holds long
  text. A caller who wants less uses `left(content, n)`.
- A regular expression built to be slow can hold a query past its five seconds until the
  current block ends. `match`, allowed since ADR 0047, already could, and was the slowest
  of those tried.
- `root_session_id` on `sessions` needs a stored value and is a separate decision.

## Verification

Measured on 48,000 messages in 2,000 sessions with the default reader limits (2 threads,
256 MiB, 5 s). Median of five runs, and the time for four at once, in milliseconds:

| Query                                                     | Admin | Four | Member | Four |
| --------------------------------------------------------- | ----- | ---- | ------ | ---- |
| Newest 50 sessions by `created_at`                        | 38    | 79   | 36     | 55   |
| The same by `started_at`                                  | 38    | 55   | 35     | 55   |
| Messages per day by `created_at`                          | 31    | 47   | 32     | 56   |
| The same by `timestamp`                                   | 32    | 44   | 32     | 52   |
| Files with `operation = 'edit'`                           | 17    | 22   | 16     | 26   |
| The same with `has(ops, 'edit')`                          | 13    | 18   | 15     | 26   |
| One session's 24 messages of 20 KB (255 KB returned)      | 50    | 141  | 47     | 138  |
| One 20 KB message, whole                                  | 19    | 25   | 19     | 33   |
| `extractAll` over that session                            | 21    | 25   | 19     | 38   |
| `splitByString` and `arrayStringConcat` over that session | 51    | 140  | 48     | 141  |
| `replaceRegexpAll` over that session                      | 21    | 24   | 19     | 33   |
| `extract` over every message                              | 67    | 114  | 57     | 105  |
| `left` over every message, for comparison                 | 61    | 85   | 59     | 92   |
| Naming an unknown column                                  | 7     | 16   | 5      | 10   |

The name walk takes 0.01 ms on a short statement and 0.6 ms on one of 9 KB, where parsing
takes 11 ms. Fitting 500 cells of 60 KB takes 36 ms, one of 30 MB 23 ms.

Each splitting, replacing and extracting function was also run in a bare ClickHouse 26.8.2
at the same limits on 1 MB values built to multiply its output. Those whose output outgrew
the limit stopped with the memory error in under 0.4 s. A pattern of nested counted repeats
over ten 1 MB values overran the five-second limit: about 10 s for the new functions and
31 s for `match`.

Unit tests: `packages/core/sql-names.test.ts`, `apps/api/test/sql-cells.test.ts`,
`apps/api/test/sql-guard.test.ts`. Integration: `apps/api/test/read.integration.test.ts`.
