import {
  protocolArray,
  protocolLiterals,
  protocolObject,
  protocolTimestamp,
} from "../redaction/structure.js";
import { authorOfText } from "../metadata/author.js";
import {
  formatPullRequest,
  parsePullRequest,
  repositorySlug,
} from "../metadata/pull-request.js";
import { repositoryIdentity } from "../metadata/repository.js";
import {
  advanceCumulativeUsage,
  array,
  assignPresent,
  identitiesAt,
  anthropicBlocks,
  assignUsage,
  blocks,
  createNormalizer,
  message,
  object,
  string,
  text,
  timestamp,
  tokens,
  toolFiles,
  SENSITIVE_FILE_MARKER,
  type NativeRoles,
} from "./shared.js";
import type {
  MessageAuthor,
  NativeLink,
  NativeSpawn,
  NormalizedMessage,
  SessionDelta,
} from "./types.js";

const knownRecordTypes = new Set([
  "user",
  "assistant",
  "system",
  "attachment",
  "summary",
  "ai-title",
  "last-prompt",
  "queue-operation",
  "atis-latch",
  "derived-from",
  "custom-title",
  "pr-link",
]);
/** Record types that carry conversation turns; every other known type is metadata. */
const recordRoles: NativeRoles = { user: "USER", assistant: "ASSISTANT" };
/** Claude Code stamps locally generated assistant rows (API errors, interruptions) with this model. */
const SYNTHETIC_MODEL = "<synthetic>";
/** A subagent transcript's native session id: the layout the shim registers at `SubagentStart`. */
function subagentSessionId(sessionId: string, agentId: string): string {
  return `${sessionId}:agent-${agentId}`;
}
/** The parent session and agent of a sidechain (subagent) record; null on the main thread. */
function subagentOf(
  data: Record<string, unknown>,
): { parent: string; agent: string } | null {
  const parent = string(data.sessionId);
  const agent = string(data.agentId);
  return parent && agent && data.isSidechain === true
    ? { parent, agent }
    : null;
}
/** The `sessions` entries of a `derived-from` record, in the record's order. */
function derivations(data: Record<string, unknown>): Record<string, unknown>[] {
  return data.type === "derived-from" ? array(data.sessions).map(object) : [];
}
/**
 * The session whose tool call started this one as its own `claude` process. A `claude`
 * (2.1.334) that inherits a session's tool environment opens its transcript with a
 * `derived-from` record whose `subprocess` entry names the launching session as `id` and
 * this one as `started`. An entry of type `unknown` has no id, and `compact` and `resume`
 * entries name the session itself: those link nothing (Appendix A).
 */
function spawnedBy(data: Record<string, unknown>): string | null {
  const child = string(data.sessionId);
  for (const entry of derivations(data)) {
    const parent = string(entry.id);
    if (
      entry.type === "claude_code_session" &&
      entry.via === "subprocess" &&
      parent &&
      child &&
      parent !== child &&
      string(entry.started) === child
    )
      return parent;
  }
  return null;
}
/**
 * Who wrote a `user` record's text, as the record says: `origin.kind` names a person, a
 * peer session, the agent that coordinates a subagent or a notification; a compaction summary and injected context carry flags. A
 * record with no such field (older releases, a subagent's prompt) says nothing.
 */
function recordedAuthor(
  data: Record<string, unknown>,
  text: string,
): MessageAuthor | null {
  const origin = string(object(data.origin).kind);
  // These also carry `isMeta`, so they are read before it.
  if (origin === "peer" || origin === "coordinator") return "AGENT";
  if (data.isCompactSummary === true) return "SUMMARY";
  if (origin === "task-notification" || data.isMeta === true) return "HARNESS";
  // A person's turn also carries what the harness added to it, in blocks of its own.
  if (origin === "human")
    return authorOfText(text) === "HARNESS" ? "HARNESS" : "PERSON";
  return null;
}
/** The repository and number of `https://host/org/repo/pull/number`, as its path states them. */
function linkedByUrl(
  url: string | null,
): [slug: string, number: string] | null {
  const path = repositoryIdentity(url).repoName?.split("/") ?? [];
  const [kind, number] = path.splice(-2);
  // What is left is a host and a repository of two segments or more.
  return kind === "pull" && number && path.length >= 3
    ? [repositorySlug(path.join("/")), number]
    : null;
}
/** The same from the record's own fields. */
function linkedByFields(
  repository: string | null,
  number: bigint | null,
): [slug: string, number: string] | null {
  return repository &&
    number !== null &&
    /^[\w.-]+(?:\/[\w.-]+)+$/.test(repository)
    ? [repository, String(number)]
    : null;
}
/** The pull request a `pr-link` record names, as `org/repo#number`; null for a malformed one. */
function pullRequest(data: Record<string, unknown>): string | null {
  const link =
    linkedByUrl(string(data.prUrl)) ??
    linkedByFields(string(data.prRepository), tokens(data.prNumber));
  const reference = link && formatPullRequest(...link);
  return reference && parsePullRequest(reference) ? reference : null;
}
/** `gitBranch` is `git rev-parse --abbrev-ref HEAD`, which prints `HEAD` when detached. */
function branchName(value: unknown): string | null {
  const branch = string(value);
  return branch === "HEAD" ? null : branch;
}
const fileRules = {
  Read: { paths: ["file_path"], ops: ["read"] },
  Edit: { paths: ["file_path"], ops: ["edit"] },
  Write: { paths: ["file_path"], ops: ["write"] },
  MultiEdit: { paths: ["file_path"], ops: ["edit"] },
  NotebookEdit: { paths: ["notebook_path"], ops: ["edit"] },
};
export const claudeCode = createNormalizer({
  harness: "CLAUDE_CODE",
  redactionStructure: protocolObject(
    [
      "uuid",
      "parentUuid",
      "sessionId",
      "agentId",
      "isSidechain",
      "timestamp",
      "version",
      "entrypoint",
      "cwd",
      "gitBranch",
      "aiTitle",
      "customTitle",
      "prNumber",
      "prUrl",
      "prRepository",
      "promptSource",
      "isMeta",
      "isCompactSummary",
      "agentType",
      "summary",
      "content",
      "attachment",
      "toolUseResult",
      "v",
    ],
    {
      timestamp: protocolTimestamp,
      type: protocolLiterals(...knownRecordTypes),
      origin: protocolObject([], {
        kind: protocolLiterals(
          "human",
          "peer",
          "coordinator",
          "task-notification",
        ),
      }),
      sessions: protocolArray(
        protocolObject(["id", "started"], {
          type: protocolLiterals("claude_code_session", "unknown"),
          via: protocolLiterals("subprocess", "compact", "resume"),
        }),
      ),
      message: protocolObject(["id", "model"], {
        role: protocolLiterals("user", "assistant", "system"),
        usage: protocolObject([
          "input_tokens",
          "output_tokens",
          "cache_read_input_tokens",
          "cache_creation_input_tokens",
        ]),
        content: protocolArray(
          protocolObject(
            [
              "text",
              "thinking",
              "id",
              "name",
              "input",
              "tool_use_id",
              "toolName",
              "content",
              "source",
            ],
            {
              type: protocolLiterals(
                "text",
                "thinking",
                "tool_use",
                "tool_result",
                "image",
              ),
            },
          ),
        ),
      }),
    },
  ),
  nativeIdentities: (record) =>
    identitiesAt(record, [
      ["uuid"],
      ["parentUuid"],
      ["sessionId"],
      ["agentId"],
      ["message", "id"],
      // Both ends of a `derived-from` entry are session ids, so a redacted id still links.
      ...derivations(record.payload).flatMap((_, index) => [
        ["sessions", index, "id"],
        ["sessions", index, "started"],
      ]),
    ]),
  toolIdentities(record) {
    return array(object(record.payload.message).content).flatMap(
      (value, index) => {
        const block = object(value);
        const field =
          block.type === "tool_use"
            ? "id"
            : block.type === "tool_result"
              ? "tool_use_id"
              : null;
        const id = field ? string(block[field]) : null;
        return id && field
          ? [{ id, path: ["message", "content", index, field] }]
          : [];
      },
    );
  },
  toolResults(record) {
    if (record.payload.type !== "user") return [];
    return array(object(record.payload.message).content).flatMap(
      (value, index) => {
        const block = object(value);
        if (block.type !== "tool_result") return [];
        const id = string(block.tool_use_id);
        return [
          {
            toolUseId: id,
            locations: [
              {
                path: ["message", "content", index],
                replacement: {
                  type: "tool_result",
                  tool_use_id: id,
                  content: SENSITIVE_FILE_MARKER,
                },
              },
              ...(record.payload.toolUseResult === undefined
                ? []
                : [
                    {
                      path: ["toolUseResult"],
                      replacement: SENSITIVE_FILE_MARKER,
                    },
                  ]),
            ],
          },
        ];
      },
    );
  },
  toMessages(records) {
    const seenUsage = new Map<string, { input: bigint; output: bigint }>();
    return records.flatMap((record) => {
      const data = record.payload;
      const type = string(data.type);
      if (type === null) return [];
      if (type === "summary")
        return [
          message(record, 0, { kind: "TEXT", content: text(data.summary) }),
        ];
      if (type === "system" || type === "attachment")
        return [
          message(record, 0, {
            content: text(data.content ?? data.attachment ?? data),
          }),
        ];
      const role = recordRoles[type];
      if (!role) return [];
      const native = object(data.message);
      const result: NormalizedMessage[] = blocks(
        record,
        native.content,
        role,
        anthropicBlocks,
        {
          model:
            string(native.model) === SYNTHETIC_MODEL
              ? null
              : string(native.model),
          nativeId: string(data.uuid),
          parentId: string(data.parentUuid),
        },
      );
      for (const item of result) {
        if (item.kind === "TOOL_USE")
          item.files = toolFiles(item.toolName, item.toolInput, fileRules);
        if (item.role === "USER" && item.kind === "TEXT")
          item.author = recordedAuthor(data, item.content);
      }
      const usage = object(native.usage);
      let input = tokens(usage.input_tokens);
      if (input !== null)
        input +=
          (tokens(usage.cache_read_input_tokens) ?? 0n) +
          (tokens(usage.cache_creation_input_tokens) ?? 0n);
      const output = tokens(usage.output_tokens);
      const identity = string(native.id) ?? record.id;
      const previous = seenUsage.get(identity);
      const inputUsage = advanceCumulativeUsage(input, previous?.input ?? 0n);
      const outputUsage = advanceCumulativeUsage(
        output,
        previous?.output ?? 0n,
      );
      assignUsage(result, inputUsage.delta, outputUsage.delta);
      if (result.length > 0)
        seenUsage.set(identity, {
          input: inputUsage.total,
          output: outputUsage.total,
        });
      return result;
    });
  },
  sessionDelta(records) {
    const delta: SessionDelta = {};
    const branches = new Set<string>();
    const pullRequests = new Set<string>();
    let savedTitle: string | null = null;
    for (const { payload: data } of records) {
      if (!knownRecordTypes.has(string(data.type) ?? "")) continue;
      const branch = branchName(data.gitBranch);
      if (branch) branches.add(branch);
      savedTitle = string(data.customTitle) ?? savedTitle;
      if (data.type === "pr-link") {
        const reference = pullRequest(data);
        if (reference) pullRequests.add(reference);
      }
      assignPresent(delta, {
        harnessSessionId: string(data.sessionId),
        harnessVersion: string(data.version),
        entrypoint: string(data.entrypoint),
        cwd: string(data.cwd),
        branch,
        title: string(data.aiTitle),
        agentType: string(data.agentType),
      });
      const subagent = subagentOf(data);
      if (subagent)
        delta.harnessSessionId = subagentSessionId(
          subagent.parent,
          subagent.agent,
        );
      // Attachments can be appended before the prompt that precedes them in time.
      const start = timestamp(data.timestamp);
      if (start && (!delta.startedAt || start < delta.startedAt))
        delta.startedAt = start;
    }
    // Every record of a copy keeps its time, so the start alone tells copies from others.
    if (delta.startedAt) delta.openingTimes = [delta.startedAt];
    if (branches.size) delta.branchesObserved = [...branches];
    if (pullRequests.size) delta.pullRequests = [...pullRequests];
    // The name a person or the desktop app saved outranks the generated one, whichever
    // record came last.
    if (savedTitle) delta.title = savedTitle;
    return delta;
  },
  links(records) {
    const links: NativeLink[] = [];
    for (const { payload: data } of records) {
      if (!knownRecordTypes.has(string(data.type) ?? "")) continue;
      const subagent = subagentOf(data);
      if (subagent) {
        links.push({ relation: "SUBAGENT", parentNativeRef: subagent.parent });
        break;
      }
      const launcher = spawnedBy(data);
      if (launcher) {
        links.push({ relation: "SPAWNED", parentNativeRef: launcher });
        break;
      }
    }
    return links;
  },
  // The `Agent` result record names the finished child (`toolUseResult.agentId`) next to
  // the `tool_result` block that carries the spawning `tool_use_id` (Appendix A).
  spawns(records) {
    const spawns: NativeSpawn[] = [];
    for (const { payload: data } of records) {
      if (data.type !== "user") continue;
      const parent = string(data.sessionId);
      const agent = string(object(data.toolUseResult).agentId);
      if (!parent || !agent) continue;
      for (const value of array(object(data.message).content)) {
        const block = object(value);
        const toolUseId =
          block.type === "tool_result" ? string(block.tool_use_id) : null;
        if (toolUseId)
          spawns.push({
            toolUseId,
            childNativeRef: subagentSessionId(parent, agent),
          });
      }
    }
    return spawns;
  },
});
