# Live capture of headless and nested Claude Code launches, 2026-12-04

Contract captures for ADR 0109 (automated sessions). The question was whether a session
that another session started, or that a script started, can be told apart from one a person
drives, using only what the hook and the transcript already see. Every payload below came
from a real run on Linux x64. Raw captures remain outside the repository. Fixture files
passed the production `Redactor` and `pnpm fixtures:check` with zero matches.

## Reproduction

`scripts/capture-hook.mjs` is wired as the command of every hook event in a private
settings file passed with `--settings`. With `AGENTCOMMONS_CAPTURE_ENV` set to a
comma-separated list of variable names it also appends one line per hook event to
`launch-env.jsonl`: the event's `session_id`, `hook_event_name`, `agent_id` and `source`
beside the named variables exactly as the hook process inherited them (`null` when unset).
Name only variables that hold no credential; the values are stored verbatim.
`AGENTCOMMONS_CAPTURE_LABEL` names the run in each line. All runs set
`AGENTCOMMONS_DISABLE=1` so the installed shim recorded nothing.

Launches, each with a one-line prompt and the smallest model. All were typed into another
Claude Code session's Bash tool. Launches 1 to 4 ran under `env -i` with only `HOME`,
`PATH`, `USER`, `TERM`, `CLAUDE_CONFIG_DIR` and the capture variables, so nothing of the
typing session's environment reached them.

1. `claude -p` (Claude Code 2.1.334), label `plain-print`.
2. `claude -p` whose only allowed tool call is a script that runs a second `claude -p`
   with the same settings: labels `nested-parent` and `nested-child`. The child inherits
   the environment of the parent's Bash tool.
3. `query()` of the Agent SDK for TypeScript 0.3.337, label `agent-sdk-typescript`. Its
   bundled Claude Code is 2.1.337. The capture settings file was passed in the `settings`
   option.
4. `query()` of the Agent SDK for Python 0.2.190, label `agent-sdk-python`. Same bundled
   version, same `settings` option.
5. `claude -p`, then `claude -p --resume <id>` of that session, both with the typing
   session's environment inherited.
6. Five more `claude -p` runs that vary only the inherited environment:

   | environment                                                            | `derived-from` record in the transcript            |
   | ---------------------------------------------------------------------- | -------------------------------------------------- |
   | cleared, plus `CLAUDE_CODE_SESSION_ID=<made-up id>`                    | none                                               |
   | cleared, plus `CLAUDECODE=1`                                           | none                                               |
   | cleared, plus `CLAUDECODE=1` and `CLAUDE_CODE_SESSION_ID=<made-up id>` | `claude_code_session`, `id` is the made-up id      |
   | cleared, plus `CLAUDE_CODE_CHILD_SESSION=1` and the same made-up id    | `claude_code_session`, `id` is the made-up id      |
   | inherited from the typing session, minus `CLAUDE_CODE_SESSION_ID`      | `type: "unknown"`, `id: null`, `via: "subprocess"` |

## Fixtures

| file                                                            | content                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `fixtures/hooks/claude-code-2.1.334-launch-env.jsonl`           | launches 1 and 2: 14 hook events with their environment                   |
| `fixtures/hooks/claude-code-2.1.337-agent-sdk-launch-env.jsonl` | launches 3 and 4: 8 hook events with their environment                    |
| `fixtures/transcripts/claude-code/spawned-child.jsonl`          | the nested child's transcript at `SessionEnd`, reduced as described below |

The child transcript keeps the record types `session-owner`, `derived-from`,
`queue-operation`, `user`, `assistant`, `last-prompt` and `atis-latch`. Attachment and
request records are dropped because they hold the capturing machine's system prompt,
instructions and account. The account and organization identifiers of `session-owner` are
replaced with fixed placeholder UUIDs. Nothing else is edited.

## Observations

- **The hook's `CLAUDE_CODE_SESSION_ID` is its own session.** In every launch (50 hook events) every
  hook process saw the id of the session the hook belongs to. In the nested launch the
  child's hooks saw the child's id; the parent's id never reached them. The parent's Bash
  tool does export the parent's id to the commands it runs, which is how the nested
  `claude` process learns who started it, but Claude Code replaces the value before it
  runs the child's hooks. A hook cannot find its launcher in its environment.
- **The other variables do not discriminate.** `CLAUDECODE=1`,
  `CLAUDE_CODE_SESSION_ATTENDED=0` and `CLAUDE_CODE_CHILD_SESSION=1` were set by Claude Code
  in every launch, nested or not, command line or SDK. An attended launch was not captured,
  so `CLAUDE_CODE_SESSION_ATTENDED=1` is unverified.
- **`entrypoint` names the front end, not who drives it.** The transcript and
  `CLAUDE_CODE_ENTRYPOINT` say `sdk-cli` for `claude -p`, `sdk-ts` for the TypeScript SDK and
  `sdk-py` for the Python SDK. A person runs `claude -p` by hand, and a program can drive
  an interactive entrypoint, so the value cannot classify a session on its own. The Agent
  SDK also sets `CLAUDE_AGENT_SDK_VERSION`.
- **The transcript names the launcher.** The nested child's transcript opens with

  ```json
  {
    "type": "derived-from",
    "v": 1,
    "sessionId": "<child>",
    "sessions": [
      {
        "type": "claude_code_session",
        "id": "<launching session>",
        "via": "subprocess",
        "started": "<child>"
      }
    ]
  }
  ```

  Launch 5 produced the same record naming the typing session, and its resumed run appended
  the record a second time. Other transcripts on the capturing machine hold entries with
  `via: "compact"` (2.1.334) and `via: "resume"` (2.1.329); in both the `id` is the session
  itself. No subagent transcript holds a `derived-from` record. Those transcripts belong to
  real work and are not fixtures; the unit test builds the self-referencing shapes and the
  `unknown` shape from the captured record.

- **The record comes from the inherited environment, not the process tree.** Launches 1, 3
  and 4 and the outer session of launch 2 were children of a session's Bash tool with a
  cleared environment, and their transcripts hold no `derived-from` record. Launch 6 shows
  what writes it: `CLAUDE_CODE_SESSION_ID` beside `CLAUDECODE=1` or
  `CLAUDE_CODE_CHILD_SESSION=1`, all of which a session's Bash tool exports. The id is
  taken as given, so a made-up value is recorded as the launcher. Three consequences:
  - A launcher that builds a fresh environment for `claude` loses the link even when an
    agent ran it.
  - A long-running launcher that was started from an agent's shell and passes its
    environment on names that one session as the launcher of everything it starts.
  - With Claude Code's markers inherited but no session id, the entry has type `unknown`
    and no id. There is no parent to link.
- **Both Agent SDK runs were handed the capture settings explicitly.** The capture says
  nothing about which settings files an SDK session loads on its own.

## What the implementation takes from this

- The Claude normalizer links `SPAWNED` from a `subprocess` entry of type
  `claude_code_session` and from nothing else (§5.5). No hook change is needed for that
  case. The id is a claim made by the launching environment, the same trust as the
  `AGENTCOMMONS_PARENT_SESSION_ID` hint, and it resolves only to a session of the same
  organization.
- A session started by a script, a scheduler or an orchestrator that is not itself a
  Claude Code tool call, or that clears the environment, leaves no trace of it. Its
  launcher has to say so: `AGENTCOMMONS_AUTOMATED=1` (§6.4).
- Neither covers a launcher's probe that never reaches the model. The projection counts
  assistant messages for that (§4.2 `no_turn`).
