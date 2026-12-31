# ADR 0118: `get` returns what an agent asked for

Date: 2026-12-31
Status: Accepted. Refines ADR 0061 (the page) and ADR 0113 (tools have their own output) for
the MCP `get` tool. REST `GET /sessions/:id` keeps its input and output.

## Context

The `get` tool took a full session id, a range and kinds, and answered with the REST output:

- The first page opened with every session field, up to 12 KB of it, before any message.
- Every message repeated its session id, record ids and empty fields.
- Content was cut to a quarter of the page whatever else was on it. Reading one 30 KB
  message on its own took four calls, each with a cursor the caller had to build.
- The questions agents bring had no direct form: what did the person ask for, how did it
  end, what is in this session, show me these three messages. Each meant paging and
  discarding.
- Role `USER` also holds notifications, reminders and other agents' messages. ADR 0114
  records who wrote each one, and `get` did not use it.
- A dashboard link or the start of an id, which is what people paste, was refused.

## Decision

1. **The tool has its own input and output**, `agentGetInputSchema` and
   `agentGetOutputSchema`. The first page carries `session`, seven identifying fields; the
   whole header is behind `details`. A later page carries neither. Empty fields, `kind` for
   `TEXT`, `role` when the call named it and `author` for a person's message are left out.
   Text and `structuredContent` are the same JSON. The page's old text rendering is deleted;
   the dashboard's copy buttons keep the header and message text they use.
2. **`session_id` takes what people have**: a full id, its first 13 characters, or a
   dashboard link, whose `#seq` is where reading starts and whose `?child=` run is the session
   when present. A prefix resolves in PostgreSQL by a range over the primary key among the
   sessions the caller can browse. When it names two, the error lists both. A hidden session
   answers exactly as a missing one.
3. **Two ways to choose messages, not mixed.** Either a range with `role`, `kinds`, `last`
   and `preview_chars`, or `seqs`, which names messages and returns them whole. The schema
   refuses a contradictory call and says what to leave out.
4. **A message comes back whole when it can.** The page is 32 KB of JSON.
   - When everything selected fits, everything is whole.
   - When it does not, a message over 8 KB is cut to its first 8 KB, with `length`, so that a
     huge tool result does not push out what follows it. The last selected message is not
     cut, since nothing follows it, and neither is one named in `seqs`.
   - A message that does not fit in the rest of a page starts the next page.
   - Only a message longer than a page is split, and `next` continues inside it.
   - What fits is measured as JSON, where quotes and line breaks take two bytes.
5. **Filters and `last` run in SQL over message metadata.** Text is then read for the
   messages of the page alone. After `last`, `next` also carries `to`, the last seq chosen from,
   so later pages leave out what the session wrote since. `preview_chars` reads `message_previews`, a view that cuts the
   text inside ClickHouse and returns its full length, so a preview never transfers a payload.
   The start of a long message that a page cuts comes from the same view.
   The view is bounded by session and message ids, has the row policies of
   `message_payloads`, and is not part of the `sql` surface.
6. **`PERSON` is decided in the service, over metadata rows.** The page must name the user
   messages it left out (`hidden`), so SQL narrows to `USER` `TEXT` and the stored author is
   read from those rows. One read considers 2,000 such messages and hands back `next`; with
   `last` it considers the newest 2,000 and says so if that was not enough.
7. **A session without stored authors uses the shared best guess** (`guessAuthor`, ADR 0114)
   on the first 8,192 characters of each message, and the note says it is a guess. In a
   spawned session the first prompt is the parent agent's wherever the read starts, so that
   prompt is looked up among the first 20 user messages.

## Consequences

- MCP clients that parsed `header`, `content_cursor` or `message_id` from the `get` tool must
  read the new fields. There is no compatibility shape; `sql` has `message_id`.
- A cut message is read with `seqs`, which costs a second call for those who want it.
- `hidden` lists 50 seqs at most, with `hidden_count` beside it when there are more.
- A page of a REST read is bounded by its JSON alone, since no text form of it is sent.
- The audit row names the session the reference resolved to, so a read by prefix or link
  counts as reuse like any other.
- The advertised tool is 2.8 KB, and the default catalog 9.8 KB of its 12 KB.

## Verification

- Schema tests cover the references and each refusal; service tests against PostgreSQL and
  ClickHouse cover the filters, previews of multi-byte text, the page rule, pages that join up
  to the exact text, authors stored and guessed, visibility as member and admin, and the
  queries each kind of call makes.
- The whole service call, with its audit row, on a session of 45,000 messages in an
  organization of 135,000, every tenth message 18 KB long. Median of seven runs on a
  laptop, reader limits unchanged (5 s, 2 threads, 256 MiB). Each makes three
  ClickHouse queries, and a page that cuts a long message a fourth beside the third; the
  guessed one makes four, and five in a spawned session:

  | Call                                     | Admin  | Member |
  | ---------------------------------------- | ------ | ------ |
  | first page                               | 84 ms  | 78 ms  |
  | first page by the start of its id        | 79 ms  | 79 ms  |
  | first page with `details`                | 84 ms  | 84 ms  |
  | page from seq 22,000                     | 81 ms  | 79 ms  |
  | `role: "ASSISTANT"`, `last: 1`           | 72 ms  | 75 ms  |
  | `preview_chars: 200`                     | 78 ms  | 73 ms  |
  | `last: 200`, `preview_chars: 200`        | 76 ms  | 76 ms  |
  | three messages by `seqs`                 | 71 ms  | 71 ms  |
  | `role: "PERSON"`, `preview_chars: 200`   | 84 ms  | 83 ms  |
  | the same without stored authors          | 111 ms | 111 ms |
  | REST first page of 32 KB, for comparison | 108 ms | 103 ms |

  The slowest single run of a tool call was 118 ms. A first page shows 20 messages of this
  session, and one of 200-character previews 107.

- In an organization of 30,000 sessions, admin / member: a first page took 298 / 268 ms with
  the session read from `session_details_by_id` and takes 219 / 205 ms from
  `session_summary_by_id`, which leaves out the joins the page does not show. A first page
  over twelve tool results of 700 KB took 318 / 294 ms with whole payloads and takes
  180 / 167 ms with the cut ones read through `message_previews`.
