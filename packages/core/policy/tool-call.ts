import type { Harness } from "../schemas/common.js";

/**
 * The field each harness's shell tool keeps its command in: Claude Code's `Bash`, Codex and
 * Gemini CLI's `run_shell_command`, pi's shell and opencode's `bash` and `shell` use
 * `command`; Antigravity's `run_command` uses `CommandLine` (Appendix A, 2026-11-28). Data,
 * not a per-harness branch.
 */
const COMMAND_FIELD: Readonly<Record<Harness, string>> = {
  CLAUDE_CODE: "command",
  CODEX: "command",
  GEMINI_CLI: "command",
  PI: "command",
  ANTIGRAVITY: "CommandLine",
  OPENCODE: "command",
};
/**
 * The shell command a captured tool call carries, for policy evaluation, or null when it
 * carries none. One reader over the tool input serves every harness, at the pre-tool hook
 * and in the server's projection alike; a tool with no command field (a file read, an MCP
 * call) has no command, and a rule that carries command patterns will not match it.
 */
export function commandFromToolInput(
  harness: Harness,
  toolInput: unknown,
): string | null {
  if (
    typeof toolInput !== "object" ||
    toolInput === null ||
    Array.isArray(toolInput)
  )
    return null;
  const command = (toolInput as Readonly<Record<string, unknown>>)[
    COMMAND_FIELD[harness]
  ];
  return typeof command === "string" ? command : null;
}
