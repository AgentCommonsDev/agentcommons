# ADR 0117: Hints name the same work, or nothing

Date: 2026-12-31
Status: Accepted. Supersedes the start-hint ranking and the most-reused order of ADR 0094,
and the word matching and periodic nudge of ADR 0069. The guidance text of ADR 0108, the
repair notice of ADR 0070 and the before-edit channel of ADR 0094 stand.

## Context

The hook had three ways to point at earlier sessions, and none of them knew what the new
session was about.

- At session start it named the three most reused of the repository's ten most reused
  sessions. That list hardly changes, so every session was shown the same few.
- On a prompt it named sessions whose title or branch shared two words, or one identifier,
  with the prompt. Two prompts that both contain a pull request link share the link's words,
  whichever pull requests they are about.
- With no match it repeated a reminder to search every 25 prompts.

The harness also sends prompts nobody typed. Claude Code's `UserPromptSubmit` carries a
finished background task in the same `prompt` field as a person's words, and the hook
answered those too. ADR 0108 recorded that problem and the reuse ranking as open.

A hint that is usually wrong teaches agents to ignore hints.

## Decision

1. **Session start names no session.** It says once how many sessions the repository has and
   repeats the standing guidance.
2. **A prompt hint needs an exact match**: a pull request of this repository, a branch named
   whole or the checkout's own, or a repository-relative file path. The newest three are
   named, each once per session, never the current one. Otherwise the hook prints nothing.
   Word matching and the reminder are deleted.
3. **What reads as an ordinary word is not a name.** The default branch never matches. A
   branch or file whose name is one plain word (`staging`, `Makefile`) does not match in a
   prompt; such a branch still matches as the checkout's own. A bare `#1` to `#9` reads as a
   rank or a step (`the #1 priority`), so it needs `PR`, the repository or the URL with it. A
   number the prose places in another repository, before or after it, is that repository's.
   Any word of the form `a/b` counts as one there, so `src/a.ts #516` matches only the file.
   A checkout without a recorded `origin/HEAD` does not say which branch is the default. There
   a current branch of one plain word (`develop`, `trunk`) does not match by itself: it is
   more likely the shared branch, whose newest sessions every prompt would name, than one
   piece of work's. A work branch named that way loses its hint in such a checkout, and a
   default branch with a compound name still matches.
4. **One name offers its three newest sessions and no more.** The checkout's branch matches
   on every prompt. Without this rule each prompt would name the next three older sessions.
5. **Turns the harness started get no hint.** The payload has no field that marks them, so
   the hook reads the block they open with. The tags are one table in
   `packages/core/metadata/author.ts`, which says for each whether the block makes
   the whole prompt the harness's or only stands beside typed text.
6. **The before-edit hint names the newest session on the file** and uses the same block.
7. **The local index holds up to 500 sessions**, not 10, because an exact match on a pull
   request is worth most when the work is weeks old. It is bounded at 512 KB. The uploader
   reads it in pages of 100 from the list endpoint, whole each time, so a session that was
   purged or made private leaves the index at the next refresh. Each server and key has its
   own index: what an admin's key lists, a member's key or another organization's on the same
   machine may not. The file name is a digest of the server, the key and the repository.
8. **`recall=true` no longer ranks.** It is the ordinary list, newest first by default, with
   `user_name`, `harness_session_id` and up to 40 files per session added. The first is what
   the hint shows, the second is how a hook recognises its own session, and three files were
   too few to find a path in. The parameter stays a boolean with the default it had.

## Consequences

- Most prompts get no hint. Whether agents search less without the reminder is worth
  watching; the guidance in the instructions files and the server instructions is unchanged.
- Codex, which has no start event output, now hears of earlier sessions only from its
  instructions file and from exact matches.
- A refresh costs up to five list pages where it cost one, at most every 15 minutes per
  repository and machine. The pages are read one after another.
- In a repository with more than 500 root sessions, older work is found by search and not by
  a hint. Large headers can end a refresh earlier, at eight pages or 512 KB.
- Pull requests match only for sessions whose `pull_requests` the server has recorded. Until
  it sends that field, branches and files are what can match.
- An index written by an older bundle is ignored. It was named by the repository alone, so it
  stays on disk unread.
- An edit first looks for the path in the index's raw text and parses the index only when it
  is there, so the common edit, which matches nothing, does not pay for the parse.
- `#123` also names an issue. GitHub numbers issues and pull requests together, so it matches
  only when that number is a pull request some session worked on.

## Verification

- Unit tests cover each form of a name and its near misses, the default and own branch,
  worktrees, the captured task notification, the bounds of the index and the built bundle
  with every network call blocked. `<scheduled-task>` and the agent-message tags have no
  captured hook payload yet; the table lists them from the harness's known markup.
- `pnpm test:performance`, median of three whole-process runs with a 418 KB index of 500
  sessions and the match in the oldest one: hinted prompt 98 ms, before-edit 65 ms, bare node
  start 34 ms, against the 150 ms budget.
- List pages of 100 with `recall=true` on 30,000 sessions in 150,000 header rows and 120,000
  file rows, two runs of the scale fixture, reader limits unchanged (5 s, 2 threads, 256 MiB):

  | Read                                  | Admin      | Member     |
  | ------------------------------------- | ---------- | ---------- |
  | one page, ordinary list               | 514–618 ms | 835–891 ms |
  | one page, `recall=true`               | 544–949 ms | 767–969 ms |
  | four pages at once, `recall=true`     | ≤ 1,153 ms | ≤ 942 ms   |
  | five pages in turn (a whole refresh)  | 4.2 s      | 4.1 s      |
  | ten sessions sorted by reuse (before) | 437–450 ms | 388–528 ms |

  The list reads no messages, so its fixture is sized in session and file rows.
