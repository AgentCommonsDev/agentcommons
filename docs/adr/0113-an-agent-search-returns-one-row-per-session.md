# ADR 0113: An agent's search returns one row per session

Date: 2026-12-29
Status: Accepted. Refines ADR 0070, ADR 0074 and ADR 0078 for the MCP `search` tool. The
REST output keeps its shape and gains fields.

## Context

Claude Code hands its model a tool result's `structuredContent` JSON, not the text form
(ADR 0070). For `search` that JSON was the REST output the dashboard renders, and it is a
poor thing for an agent to read:

- `limit` counted messages, up to three per session, each with a neighbour either side. A
  default page of five hits could name two sessions, when the agent's question is which
  session to open.
- Every block and message repeated empty and bookkeeping fields: null `parent_relation`,
  `agent_type` and `parent_tool_use_id`, empty `truncated_fields`, `hit`, `truncated`.
- A search that ran out of time put `partial` near the end, after a `total` that counted
  only the sessions it had covered. With no hits it looked like "nothing exists".
- Nothing said how long a session was, when it was last active, or when the matching
  message was written.

## Decision

1. **The tool has its own output.** `formatAgentSearch` in `packages/core/format` builds it
   from the REST output. A result is one session with its best match; empty fields are left
   out. The dashboard and the SDKs keep the blocks.
2. **`limit` counts what is listed.** That is sessions, or matches when
   `filters.session_id` names the sessions, where the agent wants every place in one
   transcript. The tool no longer takes `context`: `get` reads around a match.
3. **An unfinished search says so first.** `complete` is the first field. When it is false
   there is no `total_sessions`, and `note` says what was covered and how to narrow. The
   output is a union on `complete`, so the two cannot be mixed.
4. **Text and `structuredContent` are the same JSON.** Which form a client shows its model
   no longer changes what the model reads. This replaces the `search` text rendering over
   MCP; the dashboard still uses that rendering for its copy button.
5. **Two values are derived, and named apart from columns.** `active` is the first and last
   UTC day from `started_at` and `last_activity_at`; `at` is a message `timestamp` to the
   minute. Every other session and message field keeps its `api_ro` column name, so a value
   read here can be used in `filters` and in `sql`.
6. **The service takes the per-session cap from its caller**, 3 by default as before; it is
   not a REST input. Each block gains `hits`, `last_activity_at`, `message_count` and each
   message its `timestamp`. They come from reads search already made; no query or view is
   added.

## Consequences

- MCP clients that parsed `blocks` from the `search` tool must read `results`. There is no
  compatibility shape. A call that still sends `context` is refused with the field's name.
- A page names up to five sessions by default instead of up to five messages.
- For the same sessions the result is smaller. 3,502 recorded results from one deployment,
  converted with `formatAgentSearch`, averaged 4,211 characters instead of 10,675 (39%);
  message counts, last activity and message times were not in the recordings and were
  filled with stand-ins of the same length.
- `get` and `sql` results are unchanged. Merging copies of one piece of work, ranking
  subagent runs lower and shortening the `get` header are separate decisions.
