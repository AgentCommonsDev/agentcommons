# ADR 0107: Google Antigravity is one harness for its desktop app and agy CLI

Date: 2026-11-28
Status: accepted

## Context

Teams moving to Gemini Enterprise get Google Antigravity (the desktop app and the `agy`
CLI) instead of Gemini CLI, whose enterprise licensing is not offered on new
subscriptions. AgentCommons captured neither surface: Antigravity reads hooks from
`~/.gemini/config/hooks.json`, not Gemini CLI's `~/.gemini/settings.json`, names its
events like Claude Code (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`) plus
`PreInvocation`/`PostInvocation`, and writes its own transcript format.

The contract was captured live on 2026-11-28 from agy 1.5.19 and Antigravity.app 2.36.0
(Appendix A, `fixtures/hooks/antigravity-*`, `fixtures/transcripts/antigravity/`). Several
facts contradict Google's documentation: hook stdin carries `hookEventName` and `cwd`; the
transcript is `transcript_full.jsonl`, not `transcript.jsonl`; and the file tools are
`read_file`, `write_file` and `edit_file`. Others shape the adapter: a resumed conversation
fires no `SessionStart`, there is no session-end event, transcript tool calls carry no ids,
and a subagent is a separate conversation whose own transcript never names its parent.
On enterprise sign-in the organization's "MCP servers" admin setting can be disabled, so
capture must not depend on the MCP tools.

## Decision

One harness, `ANTIGRAVITY` (`antigravity` in the shim), covers the desktop app, the CLI and
the IDE. All three read the same hooks file, send the same payload and write the same
transcript format; they differ only in the app data directory the transcript lives under,
which the hook reports as the session's `entrypoint` (`app`, `cli`, `ide`).

- **Payload translation is table data.** `HARNESSES` gains `hookInput`, which renames a
  harness's hook stdin into the shared shape the hook, policy and recall paths read. The
  shell harnesses already write it (identity); Antigravity maps `conversationId`,
  `hookEventName`, `transcriptPath`, `toolCall` and `stepIdx`. A desktop conversation
  opened without a workspace reports an empty `cwd`; its commands run in the language
  server's directory, `/`, which the session records.
- **Lifecycle.** `SessionStart` is the start; `PreInvocation`, `PostToolUse` and `Stop`
  (which settles) sync. No event ends a session, so sessions become `INACTIVE` after the
  usual quiet period. Intent ids observe the owning process (`agy`, or the language
  server inside `Antigravity.app`), the preceding phase and the transcript, as for every
  harness (ADR 0101).
- **Records.** The transcript is append-only JSONL read by `jsonl-append`. A record's
  native key is `step_index@created_at`: a step index alone is reused after a rewind, and
  the key would then drop the new step as a duplicate.
- **Tool identity.** A planner step's calls run as the next steps in call order and the
  hook's `stepIdx` names that result step, so a call is identified by its result step
  (`step-<n>`). Both the call and its result derive the id from their own record, which is
  what sensitive-file masking needs (§5.3).
- **Subagents.** The parent records each child in
  `.system_generated/subagents/<childId>.json` with the step that spawned it. On the
  parent's `PostToolUse` for `invoke_subagent`, the shim reads that descriptor and
  registers the child as a child source with a `SUBAGENT` hint. A rewind reuses step
  indexes, so of several descriptors naming the step the newest is the call's; one still
  being written (not yet JSON) is skipped. The child also fires its
  own hooks, which race the registration in either order, so the uploader keeps a parent
  hint once known: a newer callback that names no parent does not clear it, and an older
  registration still supplies a parent the state lacks. The server already never unlinks.
  The parent's `invoke_subagent` result names the child conversation, which the normalizer
  reads as the spawning call (`parentToolUseId`, §5.5).
- **Installation.** The installer owns one named hook, `agentcommons-hook`, in
  `~/.gemini/config/hooks.json` (tool events in matcher groups, the others as direct
  handlers) and an `agentcommons` entry in `~/.gemini/config/mcp_config.json`
  (`serverUrl`, literal key; Antigravity creates that file empty, which reads as `{}`).
  The app ships no CLI, so a harness may declare `homeMarkers`; Antigravity is detected
  by `agy` on PATH or by any surface's data directory: `~/.gemini/antigravity`,
  `~/.gemini/antigravity-cli` or `~/.gemini/antigravity-ide`. The
  guidance block goes to `~/.gemini/GEMINI.md`, the global rules file every surface reads
  and the one Gemini CLI already uses.
- **Policy.** `PreToolUse` enforces the tool policy. Antigravity denies with
  `{"decision":"deny","reason":R}`; the model sees "tool call denied by pre-tool hook: R".
  `run_command` keeps its command in `CommandLine`, so the command field becomes
  per-harness data the shared reader looks up. A warn writes nothing: every documented
  decision is a permission, and `allow` would run the call past the user's own prompt,
  while an allowed call's `reason` never reached the model live. The call runs through the
  user's permission flow, and the server records the warn from the transcript.
- **No recall hints.** Antigravity's context output, `injectSteps`, persists in the
  conversation history, and `PreInvocation` fires before every model call rather than once
  per prompt. No pre-tool channel reaches the model for an allowed call, so there is no
  before-edit recall either. The global instructions block still tells agents to search.

## Consequences

Antigravity sessions on a machine with the hook are captured whether or not the
organization allows MCP servers. Agents there can search only once the MCP admin setting
allows the `agentcommons` server; an allowlist should name both values the entry carries,
the id `agentcommons` and the URL `<server>/mcp`, because how Antigravity matches an entry
to the allowlist is undocumented. A resumed conversation fires no `SessionStart`, so its
later steps arrive as syncs on the same session without a resume marker. The live canary does not yet run Antigravity; the CLI self-updates and needs an
API-key login in CI, so adding it is separate work.
