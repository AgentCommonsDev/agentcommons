import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import * as z from "zod";
import type { Harness } from "@agentcommons/core/schemas/common";
import { isCode, jsonFiles, readJson } from "./files.js";
import { opencodePlugin } from "./opencode-plugin.js";

export const nativeHookSchema = z.looseObject({
  session_id: z.string().min(1),
  transcript_path: z.string().min(1).optional(),
  cwd: z.string().min(1),
  hook_event_name: z.string().min(1),
  source: z.string().optional(),
  reason: z.string().optional(),
  agent_id: z.string().optional(),
  agent_type: z.string().optional(),
  agent_transcript_path: z.string().optional(),
  activeLeafId: z.string().nullable().optional(),
  prompt_id: z.string().optional(),
  turn_id: z.string().optional(),
  tool_use_id: z.string().optional(),
  timestamp: z.string().optional(),
  event_id: z.string().optional(),
  // The tool a tool event names and the step it occupies (Antigravity); a child source reads them.
  tool_name: z.string().optional(),
  step_index: z.number().int().nonnegative().optional(),
  // Host facts a bridge observes that its transcript lacks (pi: version, entry point).
  transcript_metadata: z.record(z.string(), z.json()).optional(),
});
export type NativeHook = z.infer<typeof nativeHookSchema>;
/**
 * A harness's pre-tool payload (ADR 0080): the fields the enforcement path reads to
 * evaluate a call. `tool_input` is a loose bag — its `command` is a string for a shell
 * tool and absent for an MCP call — so the command is extracted defensively, never assumed.
 * Claude Code, Codex and Gemini CLI all name the tool `tool_name` and carry the shell
 * command at `tool_input.command` (Appendix A, 2026-09-14), so one shape reads all three.
 */
export const preToolPayloadSchema = z.looseObject({
  session_id: z.string().min(1),
  cwd: z.string().min(1),
  hook_event_name: z.string().min(1),
  tool_name: z.string().min(1),
  tool_input: z.record(z.string(), z.unknown()).optional(),
});
export type PreToolPayload = z.infer<typeof preToolPayloadSchema>;
export const cliHarnessSchema = z.enum([
  "claude",
  "codex",
  "gemini",
  "pi",
  "antigravity",
  "opencode",
]);
export type CliHarness = z.infer<typeof cliHarnessSchema>;
export type ReaderKind = "jsonl-append" | "json-document";
export interface ChildSource {
  sessionId: string;
  transcriptPath: string;
  agentType?: string;
}
export interface EventDefinition {
  behavior: "start" | "sync" | "end";
  always?: boolean;
  child?: boolean;
  childBehavior?: "start" | "end";
  parentPath?: boolean;
  /** The harness may append its final record after this hook fires; the uploader briefly waits for growth (§6.2). */
  settle?: boolean;
  /**
   * The harness adds this hook's stdout JSON (`hookSpecificOutput.additionalContext`) to
   * the model's context; the recall hint rides on it (§6.2): `start` says once
   * that earlier sessions exist, `prompt` names the ones a prompt matches exactly.
   */
  hint?: "start" | "prompt";
  /**
   * A pre-tool enforcement event (ADR 0080, §6.4): evaluated against the cached policy
   * before the tool runs and never captured as a transcript record. `deny` renders this
   * harness's block decision and `allow` writes nothing. `warn` renders the harness's
   * warn channel, and is absent where the harness has none that leaves the user's own
   * permission flow untouched (Antigravity), so a warn there writes nothing either.
   * `recall` is the before-edit recall hint (§6.2): for one of `editTools`, `context` renders
   * a purely informational block on an already-allowed tool as model context where the harness
   * has one (Claude Code `additionalContext`) and on Gemini's only pre-tool channel
   * (`systemMessage`). It never carries a decision or permission field, so it cannot change
   * the allow outcome or read as a caution. Absent where no edit tool names its file (Codex
   * edits through the shell) or no channel exists (Antigravity).
   */
  preTool?: {
    deny(reason: string): string;
    warn?(reason: string): string;
    recall?: {
      editTools: readonly string[];
      context(text: string): string;
    };
  };
}
/**
 * The deny shape Claude Code, Codex and Gemini CLI all honour (Appendix A, 2026-09-14): exit 0
 * with `decision: "block"`. Antigravity's documented decisions name it `deny` instead.
 */
const blockDeny = (reason: string): string =>
  JSON.stringify({ decision: "block", reason });
/**
 * Warn-channel stdout per harness (Appendix A pre-tool contracts, 2026-09-14). A `warn`
 * decision lets the tool run but surfaces the reason: Codex delivers it to the model as
 * `additionalContext`, Gemini to the user as `systemMessage`, Claude Code on both channels.
 */
const claudePreToolWarn = (reason: string): string =>
  JSON.stringify({
    systemMessage: reason,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: reason,
    },
  });
const codexPreToolWarn = (reason: string): string =>
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: reason,
    },
  });
const geminiPreToolWarn = (reason: string): string =>
  JSON.stringify({ systemMessage: reason });
/**
 * The informational context channel for an already-allowed tool (the before-edit recall hint):
 * Claude Code takes it as model `additionalContext` only (no user-facing warning line, so it
 * never reads as a caution); Gemini CLI has no pre-tool `additionalContext`, so it uses its
 * only channel, `systemMessage`. Neither carries a decision, so the allow outcome is unchanged.
 */
const claudePreToolContext = (text: string): string =>
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: text,
    },
  });
const geminiPreToolContext = (text: string): string =>
  JSON.stringify({ systemMessage: text });
/**
 * Antigravity's pre-tool deny (Appendix A, 2026-11-28): the call reaches the model as an
 * `ERROR` result step reading "tool call denied by pre-tool hook: R". It has no warn: every
 * documented decision is a permission (`allow` runs the call without the user's own prompt),
 * and an allowed call's `reason` never reached the model live.
 */
const antigravityPreToolDeny = (reason: string): string =>
  JSON.stringify({ decision: "deny", reason });
/**
 * What the installer knows when it writes a harness's MCP entry that a stdio bridge command
 * needs (ADR 0089): where the bundle and its Node runtime live, and the server to reach. Only a
 * harness whose entry is a stdio command (Codex) reads it; the HTTP-embedding harnesses do not.
 */
export interface McpRegistrationContext {
  /** The installation directory holding hook.js and config.json. */
  directory: string;
  /** The Node executable that runs the bridge (config.node). */
  node: string;
  /** The AgentCommons server base URL, placed in the stdio server's env table. */
  server: string;
}
export interface HarnessDefinition {
  id: Harness;
  reader: ReaderKind;
  /**
   * The fields that make a source record's native key, joined with `@`; a record missing any
   * has none, and the server keys it by position.
   */
  recordKeyFields: readonly string[];
  /**
   * Translates the harness's hook stdin into the shared shape `nativeHookSchema` and
   * `preToolPayloadSchema` read. The shell harnesses already write it; Antigravity's camelCase
   * payload is renamed field by field. A payload it cannot read is returned unchanged, so the
   * shared parse rejects it and the hook fails open.
   */
  hookInput(payload: unknown): unknown;
  binary: string;
  /**
   * Home-relative directories that mean the harness is installed even without `binary` on
   * PATH: the Antigravity desktop app ships no CLI, and `agy` is optional; the opencode
   * desktop app bundles its own engine and puts no `opencode` command on PATH.
   */
  homeMarkers?: readonly (readonly string[])[];
  processMarkers: readonly string[];
  configPath: readonly string[];
  /** Global instructions file that receives the §8.3 guidance block; null when the harness's extension carries it. */
  instructionsPath: readonly string[] | null;
  /** Instructions file this harness reads from a repository root; `hook.js guidance --repo` writes the §8.3 block there. */
  repositoryInstructionsFile: string;
  mcpConfigPath: readonly string[] | null;
  configFormat: "json" | "toml" | "extension" | "antigravity" | "opencode";
  /**
   * A plugin file the installer writes (opencode): its home-relative `path`, its text for an
   * installation directory, and the data-directory folder it keeps session documents in,
   * which uninstall removes.
   */
  plugin?: {
    path: readonly string[];
    source(directory: string): string;
    documents: readonly string[];
  };
  /**
   * The MCP entry the installer writes. `key` is written literally where the client's IDE
   * host cannot expand `${VAR}` (Claude Code's `~/.claude.json`, Gemini's `settings.json`,
   * which the Gemini Code Assist extension reads without a shell; both files are 0600).
   * Codex registers `agentcommons` as a *stdio* server (`node hook.js mcp`, ADR 0083/0089):
   * Codex 0.154 has no literal-token or `--header` option for a streamable-HTTP server, so the
   * literal key rides in the stdio server's per-server `env` table and reaches the server even
   * from a GUI/IDE launch that sourced no shell. `context` carries the bundle location that
   * command needs and is required for a stdio harness (Codex); the HTTP harnesses ignore it.
   */
  mcp(
    url: string,
    key: string,
    context?: McpRegistrationContext,
  ): Record<string, unknown> | null;
  mcpCommand(
    url: string,
    key: string,
    context?: McpRegistrationContext,
  ): string[] | null;
  /** Printed once after `install` wires this harness. */
  installNote?: string;
  /** Printed after `install` wires this harness and wrote the shell exports (§8.4). */
  shellExportNote?: string;
  timeout: number;
  events: Readonly<Record<string, EventDefinition>>;
  child(event: NativeHook, parentPath: string | null): ChildSource | null;
}
/**
 * Antigravity's hook stdin (Appendix A, 2026-11-28): one payload shape for the desktop app and
 * the agy CLI, camelCase, with the conversation as the session. Google's documentation omits
 * `hookEventName` and `cwd` and names `transcript.jsonl`; live payloads carry both fields and
 * point at `transcript_full.jsonl`, which keeps tool arguments as JSON.
 */
const antigravityPayloadSchema = z.looseObject({
  conversationId: z.string().min(1),
  hookEventName: z.string().min(1),
  transcriptPath: z.string().min(1).optional(),
  // Empty for a desktop conversation opened without a workspace.
  cwd: z.string().optional(),
  workspacePaths: z.array(z.string()).optional(),
  stepIdx: z.number().int().nonnegative().optional(),
  toolCall: z
    .looseObject({
      id: z.string().optional(),
      name: z.string().min(1),
      args: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});
/** The surface each Antigravity app data directory belongs to, reported as the entrypoint. */
const ANTIGRAVITY_SURFACES: Readonly<Record<string, string>> = {
  antigravity: "app",
  "antigravity-cli": "cli",
  "antigravity-ide": "ide",
};
/** `<app data>/brain/<conversationId>`, the conversation's artifact directory. */
const conversationDirectory = (transcriptPath: string): string =>
  dirname(dirname(dirname(transcriptPath)));
function antigravityHookInput(payload: unknown): unknown {
  const parsed = antigravityPayloadSchema.safeParse(payload);
  if (!parsed.success) return payload;
  const event = parsed.data;
  const surface = event.transcriptPath
    ? ANTIGRAVITY_SURFACES[
        basename(dirname(dirname(conversationDirectory(event.transcriptPath))))
      ]
    : undefined;
  return {
    session_id: event.conversationId,
    hook_event_name: event.hookEventName,
    ...(event.transcriptPath ? { transcript_path: event.transcriptPath } : {}),
    // A desktop conversation without a workspace reports no directory; its commands run in
    // the language server's working directory, `/` (observed live).
    cwd: event.cwd || event.workspacePaths?.[0] || "/",
    ...(event.toolCall
      ? {
          tool_name: event.toolCall.name,
          tool_input: event.toolCall.args ?? {},
          ...(event.toolCall.id ? { tool_use_id: event.toolCall.id } : {}),
        }
      : {}),
    ...(event.stepIdx === undefined ? {} : { step_index: event.stepIdx }),
    ...(surface ? { transcript_metadata: { entrypoint: surface } } : {}),
  };
}
const subagentDescriptorSchema = z.looseObject({
  conversationId: z.string().min(1),
  spawnStepIndex: z.number().int().nonnegative(),
  subagentDescriptor: z
    .looseObject({ typeName: z.string().optional() })
    .optional(),
});
/**
 * The conversation an `invoke_subagent` call created. A subagent runs as its own conversation
 * with its own hooks and transcript, which never name the parent; the parent records each child
 * in `.system_generated/subagents/<childId>.json` with the step that spawned it, which is the
 * call's result step and the post-tool event's `stepIdx` (Appendix A, 2026-11-28). A rewind
 * reuses step indexes, so of several descriptors naming the step the newest is this call's.
 */
function antigravitySubagent(event: NativeHook): ChildSource | null {
  if (
    event.tool_name !== "invoke_subagent" ||
    event.step_index === undefined ||
    !event.transcript_path
  )
    return null;
  const parent = conversationDirectory(event.transcript_path);
  let newest: { descriptor: SubagentDescriptor; written: number } | null = null;
  for (const file of jsonFiles(
    join(parent, ".system_generated", "subagents"),
  )) {
    const read = readDescriptor(file);
    if (read?.descriptor.spawnStepIndex !== event.step_index) continue;
    if (!newest || read.written > newest.written) newest = read;
  }
  if (!newest) return null;
  const { conversationId, subagentDescriptor } = newest.descriptor;
  return {
    sessionId: conversationId,
    // The child keeps the parent's layout beside it under the same brain directory.
    transcriptPath: join(
      dirname(parent),
      conversationId,
      relative(parent, event.transcript_path),
    ),
    ...(subagentDescriptor?.typeName
      ? { agentType: subagentDescriptor.typeName }
      : {}),
  };
}
type SubagentDescriptor = z.infer<typeof subagentDescriptorSchema>;
/**
 * A descriptor and when it was written, or null for a file that is not one: Antigravity writes
 * the descriptor just before the post-tool event, so it can still be partial or already gone.
 */
function readDescriptor(
  file: string,
): { descriptor: SubagentDescriptor; written: number } | null {
  try {
    const descriptor = subagentDescriptorSchema.safeParse(
      readJson(file, z.unknown()),
    ).data;
    return descriptor ? { descriptor, written: statSync(file).mtimeMs } : null;
  } catch (error) {
    if (error instanceof SyntaxError || isCode(error, "ENOENT")) return null;
    throw error;
  }
}
const shellEvents: Readonly<Record<string, EventDefinition>> = {
  // Claude Code delivers SessionStart additionalContext to the model (Appendix A,
  // 2026-09-11); Codex documents no such output and overrides this entry below.
  SessionStart: { behavior: "start", always: true, hint: "start" },
  UserPromptSubmit: { behavior: "sync", always: true, hint: "prompt" },
  // Claude Code uses `shellEvents` directly; Codex spreads it and overrides `PreToolUse`
  // below with its own warn channel. The installer wires this event from the same table.
  PreToolUse: {
    behavior: "sync",
    preTool: {
      deny: blockDeny,
      warn: claudePreToolWarn,
      recall: {
        editTools: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
        context: claudePreToolContext,
      },
    },
  },
  PostToolUse: { behavior: "sync" },
  Stop: { behavior: "sync", always: true, settle: true },
  SubagentStart: { behavior: "sync", child: true, childBehavior: "start" },
  SubagentStop: {
    behavior: "sync",
    always: true,
    child: true,
    childBehavior: "end",
    settle: true,
  },
  SessionEnd: { behavior: "end", always: true },
};
export const HARNESSES: Readonly<Record<CliHarness, HarnessDefinition>> = {
  claude: {
    id: "CLAUDE_CODE",
    mcpConfigPath: [".claude.json"],
    mcpCommand: (url, key) => [
      "mcp",
      "add",
      "-s",
      "user",
      "-t",
      "http",
      "agentcommons",
      url,
      "--header",
      `Authorization: Bearer ${key}`,
    ],
    reader: "jsonl-append",
    recordKeyFields: ["uuid"],
    hookInput: (payload) => payload,
    binary: "claude",
    processMarkers: ["claude", "@anthropic-ai/claude-code"],
    // Claude Code 2.1.x defers every MCP tool behind ToolSearch unless the server is
    // marked always-loaded; the budgeted catalog (ADR 0053) makes eager loading cheap.
    // `claude mcp add` has no flag for it, so install merges the field after the CLI writes.
    mcp: (url, key) => ({
      type: "http",
      url,
      headers: { Authorization: `Bearer ${key}` },
      alwaysLoad: true,
    }),
    configPath: [".claude", "settings.json"],
    instructionsPath: [".claude", "CLAUDE.md"],
    repositoryInstructionsFile: "CLAUDE.md",
    configFormat: "json",
    timeout: 3,
    events: shellEvents,
    child(event, parentPath) {
      if (!event.agent_id) return null;
      const transcriptPath =
        event.agent_transcript_path ??
        (parentPath
          ? join(
              dirname(parentPath),
              event.session_id,
              "subagents",
              `agent-${event.agent_id}.jsonl`,
            )
          : null);
      return transcriptPath
        ? {
            sessionId: `${event.session_id}:agent-${event.agent_id}`,
            transcriptPath,
            ...(event.agent_type ? { agentType: event.agent_type } : {}),
          }
        : null;
    },
  },
  codex: {
    id: "CODEX",
    mcpConfigPath: [".codex", "config.toml"],
    // `codex mcp add <name> --env K=V … -- <command…>`: `--env` is valid only for a stdio
    // server (its `--help`), so the literal key travels in the entry rather than a shell.
    mcpCommand: (_url, key, context) => {
      if (!context)
        throw new Error("Codex MCP registration needs the install context.");
      return [
        "mcp",
        "add",
        "agentcommons",
        "--env",
        `AGENTCOMMONS_API_KEY=${key}`,
        "--env",
        `AGENTCOMMONS_SERVER=${context.server}`,
        "--",
        context.node,
        join(context.directory, "hook.js"),
        "mcp",
      ];
    },
    reader: "jsonl-append",
    recordKeyFields: ["ordinal"],
    hookInput: (payload) => payload,
    binary: "codex",
    processMarkers: ["codex", "@openai/codex"],
    // A stdio server the hook itself provides (ADR 0089): `node hook.js mcp` bridges the
    // client's JSON-RPC to the server's streamable-HTTP `/mcp`. The literal key lives in the
    // per-server `env` table (which Codex supports for stdio servers), so it reaches the
    // server even from a GUI/IDE launch that sourced no shell.
    mcp: (_url, key, context) => {
      if (!context)
        throw new Error("Codex MCP registration needs the install context.");
      return {
        command: context.node,
        args: [join(context.directory, "hook.js"), "mcp"],
        env: {
          AGENTCOMMONS_API_KEY: key,
          AGENTCOMMONS_SERVER: context.server,
        },
      };
    },
    installNote:
      "Codex asks you to trust hooks on the next interactive launch.",
    shellExportNote:
      "Codex reaches AgentCommons through a stdio bridge that carries the key in its own config, so it no longer needs this shell export; the export stays for other tools that read AGENTCOMMONS_API_KEY.",
    configPath: [".codex", "config.toml"],
    instructionsPath: [".codex", "AGENTS.md"],
    repositoryInstructionsFile: "AGENTS.md",
    configFormat: "toml",
    timeout: 3,
    events: {
      ...shellEvents,
      SessionStart: { behavior: "start", always: true },
      PreToolUse: {
        behavior: "sync",
        // Codex edits run through the shell tool (apply_patch), which names no file, so it
        // has no before-edit recall.
        preTool: { deny: blockDeny, warn: codexPreToolWarn },
      },
      SubagentStart: {
        behavior: "sync",
        child: true,
        parentPath: false,
        childBehavior: "start",
      },
    },
    child(event) {
      const transcriptPath =
        event.agent_transcript_path ??
        (event.hook_event_name === "SubagentStart"
          ? event.transcript_path
          : undefined);
      return event.agent_id && transcriptPath
        ? {
            sessionId: event.agent_id,
            transcriptPath,
            ...(event.agent_type ? { agentType: event.agent_type } : {}),
          }
        : null;
    },
  },
  gemini: {
    id: "GEMINI_CLI",
    mcpConfigPath: [".gemini", "settings.json"],
    mcpCommand: () => null,
    reader: "json-document",
    recordKeyFields: ["id"],
    hookInput: (payload) => payload,
    binary: "gemini",
    processMarkers: ["gemini", "@google/gemini-cli"],
    // Gemini Code Assist (VS Code) reads this file without a shell: an env placeholder
    // would be sent literally and rejected every few seconds (Appendix A, 2026-09-11).
    mcp: (url, key) => ({
      httpUrl: url,
      headers: { Authorization: `Bearer ${key}` },
    }),
    configPath: [".gemini", "settings.json"],
    instructionsPath: [".gemini", "GEMINI.md"],
    repositoryInstructionsFile: "GEMINI.md",
    configFormat: "json",
    timeout: 3000,
    events: {
      // Gemini CLI 0.35.3 documents SessionStart additionalContext (first turn in
      // history, or prepended to the prompt when non-interactive); canary-pending.
      SessionStart: { behavior: "start", always: true, hint: "start" },
      BeforeAgent: { behavior: "sync", always: true, hint: "prompt" },
      BeforeTool: {
        behavior: "sync",
        preTool: {
          deny: blockDeny,
          warn: geminiPreToolWarn,
          recall: {
            editTools: ["write_file", "replace"],
            context: geminiPreToolContext,
          },
        },
      },
      AfterTool: { behavior: "sync" },
      AfterAgent: { behavior: "sync", always: true, settle: true },
      SessionEnd: { behavior: "end", always: true },
    },
    child: () => null,
  },
  pi: {
    id: "PI",
    mcpConfigPath: null,
    mcpCommand: () => null,
    reader: "jsonl-append",
    recordKeyFields: ["id"],
    hookInput: (payload) => payload,
    binary: "pi",
    processMarkers: ["pi", "@mariozechner/pi-coding-agent"],
    mcp: () => null,
    configPath: [".pi", "agent", "settings.json"],
    instructionsPath: null,
    repositoryInstructionsFile: "AGENTS.md",
    configFormat: "extension",
    timeout: 3,
    events: {
      session_start: { behavior: "start", always: true },
      input: { behavior: "sync", always: true },
      tool_result: { behavior: "sync" },
      agent_end: { behavior: "sync", always: true, settle: true },
      session_tree: { behavior: "sync", always: true },
      session_shutdown: { behavior: "end", always: true },
    },
    child: () => null,
  },
  antigravity: {
    id: "ANTIGRAVITY",
    // Read by the desktop app, the agy CLI and the IDE alike (Appendix A, 2026-11-28).
    mcpConfigPath: [".gemini", "config", "mcp_config.json"],
    mcpCommand: () => null,
    reader: "jsonl-append",
    // A step index is reused after a rewind; its creation time tells the two steps apart.
    recordKeyFields: ["step_index", "created_at"],
    hookInput: antigravityHookInput,
    binary: "agy",
    // The app data directory of each surface (Appendix A, 2026-11-28).
    homeMarkers: [
      [".gemini", "antigravity"],
      [".gemini", "antigravity-cli"],
      [".gemini", "antigravity-ide"],
    ],
    // agy runs its hooks itself; the desktop app runs them from its bundled language server.
    processMarkers: ["agy", "Antigravity.app"],
    // `serverUrl` is Antigravity's remote-server field; the file documents no `${VAR}`
    // expansion and is read by the desktop app without a shell, so the key is literal (0600).
    mcp: (url, key) => ({
      serverUrl: url,
      headers: { Authorization: `Bearer ${key}` },
    }),
    configPath: [".gemini", "config", "hooks.json"],
    // A global rules file every Antigravity surface reads; Gemini CLI reads it too, and the
    // block is marker-delimited, so wiring both harnesses writes it once.
    instructionsPath: [".gemini", "GEMINI.md"],
    repositoryInstructionsFile: "AGENTS.md",
    configFormat: "antigravity",
    timeout: 3,
    events: {
      SessionStart: { behavior: "start", always: true },
      // Before each model call; a resumed conversation fires no SessionStart, so its first
      // prompt arrives here.
      PreInvocation: { behavior: "sync" },
      PreToolUse: {
        behavior: "sync",
        preTool: { deny: antigravityPreToolDeny },
      },
      PostToolUse: { behavior: "sync", child: true },
      Stop: { behavior: "sync", always: true, settle: true },
    },
    child: antigravitySubagent,
  },
  opencode: {
    id: "OPENCODE",
    // One JSON document per session, written by the plugin from opencode's own store
    // (SQLite); messages change in place while a turn runs.
    reader: "json-document",
    recordKeyFields: ["id"],
    hookInput: (payload) => payload,
    binary: "opencode",
    homeMarkers: [[".config", "opencode"]],
    processMarkers: ["opencode", "opencode-cli"],
    configPath: [".config", "opencode", "opencode.json"],
    // The plugin adds the guidance to the system prompt. A global AGENTS.md would stop
    // opencode from reading ~/.claude/CLAUDE.md.
    instructionsPath: null,
    repositoryInstructionsFile: "AGENTS.md",
    mcpConfigPath: [".config", "opencode", "opencode.json"],
    mcpCommand: () => null,
    mcp: (url, key) => ({
      type: "remote",
      url,
      headers: { Authorization: `Bearer ${key}` },
      oauth: false,
      enabled: true,
    }),
    configFormat: "opencode",
    // Both opencode generations load every plugin file in this folder.
    plugin: {
      path: [".config", "opencode", "plugin", "agentcommons.js"],
      source: opencodePlugin,
      documents: ["opencode"],
    },
    timeout: 3,
    events: {
      "session.start": { behavior: "start", always: true },
      prompt: { behavior: "sync", always: true },
      "tool.after": { behavior: "sync" },
      idle: { behavior: "sync", always: true, settle: true },
      "session.end": { behavior: "end", always: true },
      "subagent.start": {
        behavior: "sync",
        always: true,
        child: true,
        childBehavior: "start",
      },
      "subagent.sync": { behavior: "sync", always: true, child: true },
      "subagent.end": {
        behavior: "sync",
        always: true,
        child: true,
        childBehavior: "end",
      },
    },
    // The plugin sends a child session's events on its parent and names the child.
    child(event) {
      return event.agent_id && event.agent_transcript_path
        ? {
            sessionId: event.agent_id,
            transcriptPath: event.agent_transcript_path,
            ...(event.agent_type ? { agentType: event.agent_type } : {}),
          }
        : null;
    },
  },
};
/**
 * A harness path under the user's home. A path in `.config` follows `XDG_CONFIG_HOME`, as
 * opencode does, unless the installer was pointed at another home (`--config-home`).
 */
export function harnessPath(home: string, path: readonly string[]): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return path[0] === ".config" && xdg && isAbsolute(xdg) && home === homedir()
    ? join(xdg, ...path.slice(1))
    : join(home, ...path);
}
