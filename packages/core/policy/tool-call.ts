/**
 * The field each supported harness's shell tool keeps its command in: Claude Code's `Bash`,
 * Codex and Gemini CLI's `run_shell_command` and pi's shell use `command`; Antigravity's
 * `run_command` uses `CommandLine` (Appendix A, 2026-11-28). Data, not a per-harness branch.
 */
const COMMAND_FIELDS = ["command", "CommandLine"] as const;
/**
 * The shell command a captured tool call carries, for policy evaluation, or null when it
 * carries none. One reader over the tool input serves every harness, at the pre-tool hook
 * and in the server's projection alike; a tool with no command field (a file read, an MCP
 * call) has no command, and a rule that carries command patterns will not match it.
 */
export function commandFromToolInput(toolInput: unknown): string | null {
  if (
    typeof toolInput !== "object" ||
    toolInput === null ||
    Array.isArray(toolInput)
  )
    return null;
  const input = toolInput as Readonly<Record<string, unknown>>;
  for (const field of COMMAND_FIELDS) {
    const command = input[field];
    if (typeof command === "string") return command;
  }
  return null;
}
