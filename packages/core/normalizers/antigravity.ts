import { projectionIdentity } from "../redaction/tool-results.js";
import {
  protocolArray,
  protocolLiterals,
  protocolObject,
  protocolTimestamp,
} from "../redaction/structure.js";
import {
  array,
  assignPresent,
  assignUsage,
  createNormalizer,
  json,
  message,
  object,
  string,
  timestamp,
  tokens,
  toolFiles,
  SENSITIVE_FILE_MARKER,
} from "./shared.js";
import type {
  NativeSpawn,
  NormalizedMessage,
  SessionDelta,
  SourceRecord,
} from "./types.js";

/*
 * Antigravity (desktop app and agy CLI) appends one JSONL record per conversation step to
 * `brain/<conversationId>/.system_generated/logs/transcript_full.jsonl` (Appendix A,
 * 2026-11-28). A `PLANNER_RESPONSE` step lists its tool calls without ids; each call then
 * executes as its own `GENERIC` step, in call order, at the next step indexes, and the hook's
 * `stepIdx` names that result step. A call's identity is therefore its result step: call k
 * of planner step s is step s + 1 + k, and both sides derive it from their own record. No id
 * string sits in the record for the projection to replace, so the normalizer emits the
 * projected identity form every harness's tool ids take (§5.3); the server digests a spawning
 * call to that same value (§5.5).
 */
const callId = (resultStep: number): string =>
  projectionIdentity(`step-${String(resultStep)}`);

/** File tools observed live in agy 1.5.19; each names its target in `Path`. */
const fileRules = {
  read_file: { paths: ["Path"], ops: ["read"] },
  write_file: { paths: ["Path"], ops: ["write"] },
  edit_file: { paths: ["Path"], ops: ["edit"] },
};

/** A user step wraps the typed request; the rest is metadata the harness adds to it. */
const USER_REQUEST = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;

/**
 * The parent's `invoke_subagent` result names the child conversation it created, the only
 * record of the spawn in the parent transcript (the child's own transcript never names its
 * parent). The descriptor follows this exact line as a JSON object.
 */
const SPAWNED_SUBAGENT = /^Created the following subagent:\n(\{[\s\S]*?\n\})/m;

function stepIndex(record: SourceRecord): number | null {
  const step = record.payload.step_index;
  return typeof step === "number" && Number.isSafeInteger(step) && step >= 0
    ? step
    : null;
}

/** The step a tool result occupies, which identifies its call, or null for any other step. */
const resultStep = (record: SourceRecord): number | null =>
  record.payload.type === "GENERIC" ? stepIndex(record) : null;

/** The child conversation an `invoke_subagent` result created, or null for any other step. */
function spawnedConversation(content: string): string | null {
  const descriptor = SPAWNED_SUBAGENT.exec(content)?.[1];
  if (!descriptor) return null;
  try {
    return string(object(JSON.parse(descriptor) as unknown).conversationId);
  } catch {
    return null;
  }
}

function userMessages(
  record: SourceRecord,
  content: string,
  sourceTime: Date | null,
): NormalizedMessage[] {
  const request = USER_REQUEST.exec(content);
  const typed = request ? (request[1] ?? "") : content;
  const envelope = request ? content.replace(request[0], "").trim() : "";
  return [
    message(record, 0, {
      role: "USER",
      kind: "TEXT",
      content: typed,
      timestamp: sourceTime,
    }),
    ...(envelope
      ? [message(record, 1, { content: envelope, timestamp: sourceTime })]
      : []),
  ];
}

function plannerMessages(
  record: SourceRecord,
  step: number,
  sourceTime: Date | null,
): NormalizedMessage[] {
  const data = record.payload;
  const model = string(data.model);
  const result: NormalizedMessage[] = [];
  let blockIndex = 0;
  const thinking = string(data.thinking);
  if (thinking)
    result.push(
      message(record, blockIndex++, {
        role: "ASSISTANT",
        kind: "THINKING",
        content: thinking,
        model,
        timestamp: sourceTime,
      }),
    );
  const content = string(data.content);
  if (content)
    result.push(
      message(record, blockIndex++, {
        role: "ASSISTANT",
        kind: "TEXT",
        content,
        model,
        timestamp: sourceTime,
      }),
    );
  for (const [index, value] of array(data.tool_calls).entries()) {
    const call = object(value);
    const toolName = string(call.name);
    const toolInput = json(call.args);
    result.push(
      message(record, blockIndex++, {
        role: "ASSISTANT",
        kind: "TOOL_USE",
        content: "",
        model,
        timestamp: sourceTime,
        toolName,
        toolUseId: callId(step + 1 + index),
        toolInput,
        files: toolFiles(toolName, toolInput, fileRules),
      }),
    );
  }
  // Antigravity reports uncached input and cache reads apart; input counts both here, as
  // the other adapters count cached prompt tokens as input.
  const input = tokens(data.input_tokens);
  assignUsage(
    result,
    input === null ? null : input + (tokens(data.cache_read_tokens) ?? 0n),
    tokens(data.output_tokens),
  );
  return result;
}

export const antigravity = createNormalizer({
  harness: "ANTIGRAVITY",
  redactionStructure: protocolObject(
    [
      "step_index",
      "created_at",
      "model",
      "content",
      "thinking",
      "input_tokens",
      "cache_read_tokens",
      "output_tokens",
    ],
    {
      created_at: protocolTimestamp,
      source: protocolLiterals("USER_EXPLICIT", "MODEL", "SYSTEM"),
      type: protocolLiterals(
        "USER_INPUT",
        "PLANNER_RESPONSE",
        "GENERIC",
        "SYSTEM_MESSAGE",
      ),
      status: protocolLiterals("DONE", "ERROR"),
      tool_calls: protocolArray(protocolObject(["name", "args"])),
    },
  ),
  // Step indexes are numbers and call ids derive from them, so no string identity in a
  // record can be altered by redaction.
  nativeIdentities: () => [],
  toolIdentities: () => [],
  toolResults(record) {
    const step = resultStep(record);
    if (step === null) return [];
    return [
      {
        toolUseId: callId(step),
        locations: [{ path: ["content"], replacement: SENSITIVE_FILE_MARKER }],
      },
    ];
  },
  toMessages(records) {
    return records.flatMap((record) => {
      const data = record.payload;
      const step = stepIndex(record);
      const sourceTime = timestamp(data.created_at);
      const content = string(data.content) ?? "";
      switch (data.type) {
        case "USER_INPUT":
          return userMessages(record, content, sourceTime);
        case "PLANNER_RESPONSE":
          return step === null ? [] : plannerMessages(record, step, sourceTime);
        case "GENERIC": {
          const result = resultStep(record);
          return result === null
            ? []
            : [
                message(record, 0, {
                  role: "TOOL_RESULT",
                  kind: "TOOL_RESULT",
                  content,
                  toolUseId: callId(result),
                  timestamp: sourceTime,
                }),
              ];
        }
        case "SYSTEM_MESSAGE":
          // Harness reminders and the messages subagents send back to their parent.
          return [
            message(record, 0, {
              role: "SYSTEM",
              kind: "TEXT",
              content,
              timestamp: sourceTime,
            }),
          ];
        default:
          return [];
      }
    });
  },
  sessionDelta(records, context) {
    const delta: SessionDelta = {};
    // The transcript names no surface or version; the hook reports which app data directory
    // (desktop app, agy CLI or IDE) the conversation lives in.
    const host = object(context?.transcriptMetadata);
    assignPresent(delta, {
      entrypoint: string(host.entrypoint),
      startedAt: timestamp(records[0]?.payload.created_at),
    });
    return delta;
  },
  // A subagent's transcript never names its parent; the hook links it (§5.5).
  links() {
    return [];
  },
  spawns(records) {
    const spawns: NativeSpawn[] = [];
    for (const record of records) {
      const step = resultStep(record);
      if (step === null) continue;
      const child = spawnedConversation(string(record.payload.content) ?? "");
      if (child)
        spawns.push({ toolUseId: callId(step), childNativeRef: child });
    }
    return spawns;
  },
});
