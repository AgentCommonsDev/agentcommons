# ADR 0109: The stored key wins over an exported AGENTCOMMONS_API_KEY

Date: 2026-12-03
Status: Accepted. Amends §6.4: `AGENTCOMMONS_API_KEY` no longer overrides the key in
`config.json`. `AGENTCOMMONS_SERVER` keeps its override.

## Context

`loadConfig` spread `AGENTCOMMONS_API_KEY` over `config.json`, so any process that exported
the variable used that key instead of the stored one, with no warning. The installer writes
the export into every shell startup file (ADR 0083), so after a key rotation the old key
stays in every shell opened before the rotation and in every long-running process started
from one.

A member who rotated a revoked key on 2026-12-01 hit all three consequences for about 45
minutes:

1. Rerunning `install.sh --key <new>` from a shell that still exported the old key stored
   the new key in `config.json`, but `hook.js install` loaded the old key from the
   environment and wrote it to the shell exports, the literal `Authorization` header of
   every MCP entry, and `credentialHash`. `doctor`, run by the same script, then failed with
   `HTTP 401, INVALID_API_KEY`. Nothing pointed at the environment.
2. Hooks in already-running harness processes kept sending the old key and paused uploads
   on 401, although `config.json` was correct.
3. Claude Code's background daemon (`claude daemon run`) hands its environment to every
   background session and pre-warmed spare it starts, including ones started after the
   startup files were fixed. Only `claude daemon stop` cleared it.

No caller needs the override. `pnpm hook:link` passes its exported key to `configure`, which
stores it. The Codex stdio bridge (ADR 0089) receives the same key the installer stored.

## Decision

- `loadConfig` reads the key from `config.json`. `AGENTCOMMONS_API_KEY` is used only when
  `config.json` has no key.
- `doctor` prints a warning to stderr when the exported key differs from the stored key,
  telling the user to open a new terminal and restart background agents (naming
  `claude daemon stop`). It does not fail: `install.sh` runs `doctor` in the same shell, which
  still exports the old key right after a rotation.

## Consequences

- A rotation needs only `install.sh --key <new>`. Hooks in running processes read the new
  key from `config.json` on their next event, so capture resumes without restarting agents.
- The shell export can still be stale for other tools that read it (the SDKs, scripts);
  the `doctor` warning names that.
- Pointing a shim at a different key now means changing `config.json` (or a separate
  `AGENTCOMMONS_DIR`), not exporting a variable.

## Alternatives considered

- **Keep the override and have the installer ignore the environment.** Fixes cause 1 only;
  hooks in running harnesses and daemon-spawned sessions still send the revoked key.
- **Make `doctor` fail on a mismatch.** Breaks every rotation run from a shell that still
  exports the old key, which is the common case.
- **Default to `--no-shell-rc`.** The export still serves Codex users on older bundles and
  other tools; out of scope here.
