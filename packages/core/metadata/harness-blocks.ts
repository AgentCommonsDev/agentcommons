/**
 * The tagged blocks a harness writes into a prompt, by what the block says about its turn.
 * `turn`: the harness started the turn with this block (a finished background task, a
 * scheduled run, a message from another agent), so nothing in the prompt was typed by a
 * person. `context`: the block is the harness's note beside whatever a person typed.
 * Import-free, like the repository identity, because the zero-dependency hook reads it.
 */
export const harnessBlockTags = {
  "task-notification": "turn",
  "scheduled-task": "turn",
  "cross-session-message": "turn",
  "teammate-message": "turn",
  tick: "turn",
  "system-reminder": "context",
  "bash-input": "context",
  "bash-stdout": "context",
  "bash-stderr": "context",
  "local-command-caveat": "context",
  "local-command-stdout": "context",
  "local-command-stderr": "context",
} as const satisfies Readonly<Record<string, "turn" | "context">>;

const tagsOf = (role: "turn" | "context"): string =>
  Object.entries(harnessBlockTags)
    .filter(([, value]) => value === role)
    .map(([tag]) => tag)
    .join("|");
const opensTurn = new RegExp(`^\\s*<(?:${tagsOf("turn")})[\\s>]`);
const opensContext = new RegExp(`^\\s*<(?:${tagsOf("context")})[\\s>]`);
const contextBlock = new RegExp(
  `<(${tagsOf("context")})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`,
  "g",
);
/**
 * What a person typed in a prompt: the text outside the harness's own blocks, empty for a
 * turn the harness started. A context block left open runs to the end of the prompt.
 */
export function typedText(prompt: string): string {
  if (opensTurn.test(prompt)) return "";
  const text = prompt.replace(contextBlock, " ").trim();
  return opensContext.test(text) ? "" : text;
}
