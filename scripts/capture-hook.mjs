// Capture actual hook stdin unchanged. Raw captures stay outside the repository until
// the repository redactor has processed them.
//
// With AGENTCOMMONS_CAPTURE_ENV (comma-separated variable names) each event is written to
// `launch-env.jsonl` too, as the hook stdin's identity fields beside the named variables
// exactly as this hook process inherited them (null when unset). Name only variables that
// hold no credential: the values are stored verbatim.
import { appendFileSync, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const directory = process.env.AGENTCOMMONS_CAPTURE_DIR;
if (!directory) throw new Error("AGENTCOMMONS_CAPTURE_DIR is required");
mkdirSync(directory, { recursive: true, mode: 0o700 });
let input = "";
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
appendFileSync(join(directory, "hooks.jsonl"), `${JSON.stringify(event)}\n`, {
  mode: 0o600,
});
const names = (process.env.AGENTCOMMONS_CAPTURE_ENV ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
if (names.length)
  appendFileSync(
    join(directory, "launch-env.jsonl"),
    `${JSON.stringify({
      label: process.env.AGENTCOMMONS_CAPTURE_LABEL ?? null,
      session_id: event.session_id ?? null,
      hook_event_name: event.hook_event_name ?? null,
      agent_id: event.agent_id ?? null,
      source: event.source ?? null,
      env: Object.fromEntries(
        names.map((name) => [name, process.env[name] ?? null]),
      ),
    })}\n`,
    { mode: 0o600 },
  );
if (typeof event.transcript_path === "string") {
  try {
    const name = `${Date.now()}-${process.pid}-${event.hook_event_name}`;
    copyFileSync(event.transcript_path, join(directory, `${name}.transcript`));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
