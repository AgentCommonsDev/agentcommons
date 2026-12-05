# ADR 0109: Automated sessions stay indexed and leave the Sessions list

Date: 2026-12-04
Status: Accepted. Adds the `automation` session column (§4.2), the `automated` parameter
of `GET /sessions` (§7.6), the `AGENTCOMMONS_AUTOMATED` launcher mark (§5.1, §6.4), the
transcript `SPAWNED` link for Claude Code (§5.5) and the list control (§10). Brings back
one piece of the launcher tags that spec v3 removed (ADR 0010), as a single boolean. Search
ranking is unchanged; the Search section says why and what would change it.

## Context

The hook records every session a harness runs. A headless `claude -p` run, an Agent SDK
session, a step of an orchestrator's workflow and a launcher's probe are all complete
sessions to it. On the maintainers' organization these outnumbered the sessions people
drive, and `/app/sessions`, the list people browse, showed mostly machine traffic. A large
share of them never reached the model: a launcher that lists slash commands by starting
`claude -p -- /` and reading the first frame leaves one such session per probe.

Dropping them at the hook is not an option. Later sessions do read headless runs through
`get`, the audit of what ran on a machine has to be complete, and the hook cannot tell
them apart anyway (below). The list is where they are in the way.

Nothing already stored separates them:

- `entrypoint` names the front end. A person runs `claude -p` by hand, and a desktop app
  that drives Claude Code over stream-json reports `sdk-cli` for a chat a person types
  into. Codex `exec` has the same split.
- The live capture of 2026-12-04 (`docs/harness-capture-2026-12-04-automation.md`,
  Appendix A) looked for a signal in the hook's environment. `CLAUDE_CODE_SESSION_ID` is
  always the hook's own session. `CLAUDE_CODE_SESSION_ATTENDED=0`,
  `CLAUDE_CODE_CHILD_SESSION=1` and `CLAUDECODE=1` were set in every headless launch,
  nested or not, command line or SDK.
- The same capture found one native signal. A `claude` process that inherits the
  environment of another session's tool call opens its transcript with a `derived-from`
  record whose `subprocess` entry names the launching session. The record is written from
  inherited variables, not the process tree: a cleared environment writes none, and the id
  is taken as given.

## Decision

1. **One column says why a session counts as automated.** `automation` is `marked`,
   `spawned`, `no_turn` or NULL, the first rule that holds:
   - `marked`: its launcher set `AGENTCOMMONS_AUTOMATED=1`.
   - `spawned`: another session started it (`parent_relation = 'SPAWNED'`), whether or not
     that parent is indexed or visible to the caller.
   - `no_turn`: the model never replied, and the session has ended or has been idle for 10
     minutes. A session that only just started is not judged, so a prompt whose first
     reply is still streaming stays in the list. A purged session is never `no_turn`: its
     skeleton has no content left to judge.

   Subagent and fork children are not automated by this definition. The list already
   leaves children out with `roots_only`, and a subagent belongs to the person's session
   that ran it.

2. **The launcher's mark is a boolean in the upload context.** The shim sends
   `context.automated: true` when its environment has `AGENTCOMMONS_AUTOMATED=1` and omits
   the key otherwise. It keeps a mark once seen, so a resumed run without the variable
   does not withdraw it. The server stores it as `TraceSessionControl.automated`, sets it
   from any batch, including one that carries no new records, and never clears it. Only
   `1` counts; other values are ignored like an unset variable.

   Spec v2 let a launcher attach free-form tags with `AGENTCOMMONS_TAGS`
   (`docs/reviews/SPEC-v2-before-review.md`); v3 removed tags with the other layers ADR
   0010 lists, and a dropped feature needs an ADR to return. This returns one tag, the only
   one with a reader, as a boolean, so nothing parses, validates or indexes strings a
   launcher chose.

3. **`spawned` reads the link the session already has.** The Claude normalizer links
   `SPAWNED` from the `subprocess` entry of a `derived-from` record whose type is
   `claude_code_session`; `compact` and `resume` entries name the session itself, and an
   `unknown` entry has no id. Other harnesses and cleared environments rely on
   `AGENTCOMMONS_PARENT_SESSION_ID` as before. The shim does not derive a parent from
   Claude Code's variables, because the hook only ever sees its own session id.

   The launcher id in the transcript is a claim by the launching environment, like the
   hint. Both resolve only to a session of the same organization and harness, and a native
   claim still outranks the hint.

   The column uses the session's own stored relation, not the resolved parent. A member
   who can read a spawned session but not its launcher therefore learns that some session
   launched it. The parent's id, title and native reference stay hidden as before (§4.2
   derived fields use only caller-visible data); the one bit is disclosed on purpose,
   because a classification that changed with the reader would make the list's contents
   depend on who is counting.

4. **`no_turn` counts the model's messages at projection, and the migration counts old
   rows once.** The projection writes `assistant_message_count` to the session header.
   Rows projected before the column existed hold NULL, and the views do not judge a NULL.

   The first draft judged those rows by `output_tokens = 0` and an empty `models_used`.
   The maintainers' data showed why that is wrong: a desktop harness that reports no
   usage leaves both empty, and its sessions, some with hundreds of model messages, were
   classified as never answered. Message count does not separate the two either. A probe
   stores a handful of metadata messages, and so does a short real exchange.

   So the trace migration reads the messages, once. Every uncounted row of a session with
   no `ASSISTANT` message gets 0, its exact count; a session that has one keeps NULL until
   its next rebuild (a new batch, or a rescan that rewrites it) writes the real number.
   The mutation is guarded by the `backfills` ledger like the earlier one-time
   derivations, runs before the views are replaced, and is skipped on an installation with
   no uncounted rows. A row an older server writes during a rolling deploy lands after the
   count and stays NULL, so it is listed, which is what happened before this change.

5. **Only the mark is stored; the classification is derived.** `automation` is computed in
   the session views from live control columns (`automated`, `status`,
   `last_activity_at`, `purged_at`) and the latest projection row. A late reply, a late
   end or a purge changes the answer on the next read without touching rows. `automated` and
   `assistant_message_count` are inputs and are not `api_ro` columns: agents and dashboard
   authors get one name, `automation`, with one meaning in `sql`, `get` and the list.

6. **`GET /sessions` takes `automated=include|exclude|only`.** `exclude` keeps sessions
   whose `automation` is NULL, `only` the rest. The default is `include`: the API lists
   what is stored unless asked otherwise, and existing API callers see no change. The
   choice is bound into the cursor, and the page's totals follow it on the same scan.

7. **The dashboard asks for `exclude`.** `/app/sessions` and the person page send
   `automated=exclude` unless the reader picks "Automated sessions shown" or "Only
   automated sessions" in a third select beside the two usage selects. The choice lives in
   the URL as `automated=include|only`. The column chooser offers an Automated column, and
   a session page shows an Automated badge with the reason, so a session reached from
   search or a link says why it was not in the list.

8. **Every other reader keeps seeing everything, with one exception.**
   - `get`, `sql`, `search`, export and Similar sessions read automated sessions as
     before; `get` shows `automation` in the header.
   - Moderation lists every control row. An admin purges by content, and hiding sessions
     there would hide what a purge has to reach.
   - Install's arrival check lists unfiltered. The first session of a new machine may well
     be a headless test, and it has to confirm the install.
   - The shipped dashboards keep counting automated roots. They report activity, which
     includes what scripts ran. An author who wants people only adds
     `automation IS NULL`.
   - The hook's recall cache (§6.2) asks for `automated=exclude`. It feeds the prompt-time
     hint, and ADR 0108 measured what templated sessions do to it: one session opened by 83
     later runs of the same template.

9. **Not done.**
   - No dropping or sampling at the hook, and no server-side discard. A launcher that wants
     no record sets `AGENTCOMMONS_DISABLE=1`; that stays the launcher's decision.
   - No classification by `entrypoint`, harness or working directory.
   - No way to clear a mark and no per-session override in the dashboard. A wrong mark is
     a launcher bug; the session stays readable and one select away.
   - No stored classification, so no job to keep one current.

## Launchers

A launcher is expected to do three things, none of which the server can do for it:

- Set `AGENTCOMMONS_AUTOMATED=1` on agent processes no person is driving. A launcher that
  also fronts chats people type into must not set it on those.
- Set `AGENTCOMMONS_PARENT_SESSION_ID` to the launching session's native id when one of
  its sessions starts another and the environment is not inherited.
- Set `AGENTCOMMONS_DISABLE=1`, or run with settings that load no hooks, on probes and
  one-shot helper calls that are not work. `no_turn` hides a probe that was recorded; not
  recording it is cheaper for everyone.

A headless run started with `--setting-sources ""` loads no user hooks and was never
recorded; the debug log of such a run on 2.1.334 shows no hook command executed.

## Search

Search does not read `automation`. No factor, no filter, no new parameter. Four options
were on the table: (a) leave ranking alone, (b) rank automated sessions lower by a constant
factor, the way ADR 0090 raises a teammate's session, (c) leave them out unless a filter
asks, (d) collapse the runs of one template or one launcher into one result.

The maintainers measured their own organization before deciding. The counts stay in the
maintainers' tracker; the method and what it showed are here.

- **Share of top hits.** Result pages were rebuilt from the `search` tool results stored in
  a sample of sessions from 30 days, and each hit was joined to its session. Sessions that
  a script ran or that never got a reply were a small share of first hits and of top-three
  blocks, well under one block in ten.
- **Follow-through.** A hit counted as opened when the searching session called `get` on
  it within 10 minutes. Runs of a prompt template that a launcher fans out were almost
  never opened. Headless sessions with a prompt of their own were opened about as often as
  people's top-level sessions.
- **Reuse.** The same split shows in `reuse_edges` over the whole corpus. Fan-out
  templates and sessions without a reply are almost never read again. Nearly every run of
  a few review templates is read again, and headless sessions with a prompt of their own
  are read again more often than interactive ones.
- **Duplication.** Most result pages with two or more blocks repeated a session, a root or
  a title. The blocks that crowded pages were subagent children of people's sessions,
  matched on the task prompt their parent wrote for them. Those are not automated by this
  ADR, and no option keyed on `automation` reaches them.
- **Golden set.** The 30 questions of R-SRCH-12 answer to 10 sessions that all have a
  prompt and replies, and the corpus holds no automated session. Options (b) and (c)
  cannot lower its top-three rate, and it cannot show that they help.

What follows from that:

- (b) would move a small share of results and would treat a review a later run depends on
  like a tagging job nobody opens. The class is not uniform enough for one factor.
- (c) hides what agents do open, changes the filter list R-SRCH-03 fixes, and adds a
  parameter to a tool whose description is budgeted (ADR 0053).
- (d) is where the measured cost is, but it is result shaping per root and per template,
  and it applies to people's subagents as much as to scripts. It is not a property of
  automated sessions and is left to its own change.
- So (a), for now.

The measurement predates the column: it approximated the classes from `entrypoint`, the
first prompt and missing replies, because no launcher set the mark yet. Once launchers do,
repeat the first two measurements grouped by `automation`. A constant factor like ADR
0090's becomes worth its test when `marked` and `spawned` sessions take more than one
top-three block in five while being opened less than half as often as people's sessions.
A change to ranking first adds automated and same-root distractors to the golden corpus,
so R-SRCH-12 can see it.

## Measurement

The list query gained one predicate on a column the session view already computes per row,
so it stays one scan. On the read-path fixture (400 root sessions of 100 messages, 40,000
messages, half of the sessions automated, reader limits at their defaults) with four
requests in flight, a 50-row page with totals took:

| reader | `include`     | `exclude`     | `only`        |
| ------ | ------------- | ------------- | ------------- |
| admin  | 191 to 251 ms | 147 to 174 ms | 144 to 155 ms |
| member | 147 to 173 ms | 144 ms        | 135 to 143 ms |

`apps/api/test/automation.integration.test.ts` repeats the measurement and fails above
2.5 s.

## Consequences

- Sessions a script started without the mark, with a reply, and outside any session's
  tool environment still look like a person's. Closing that gap is launcher work.
- A launcher that marks everything hides the chats people had through it. The dashboard
  shows the reason on the session page, which is where someone looking for a missing
  session lands.
- `no_turn` is not permanent. A session resumed after the idle window returns to the list
  with its first reply.
- The list's default now differs from the API's: a script that pages `GET /sessions`
  without the parameter counts more sessions than the page shows.
