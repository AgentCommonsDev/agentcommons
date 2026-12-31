import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod";
import { typedText } from "../../core/metadata/author.js";
import { redactedIdentity } from "../../core/redaction/identity.js";
import { objectSchema, type HookConfig } from "./config.js";
import { hash, readJsonOr, writeAtomic } from "./files.js";
import {
  HARNESSES,
  nativeHookSchema,
  type CliHarness,
  type PreToolPayload,
} from "./harnesses.js";
import {
  indexNamesFile,
  readRecallIndex,
  type IndexedSession,
} from "./recall-index.js";
import {
  matchPrompt,
  newestOnFile,
  repositoryRelative,
  type Match,
} from "./recall-match.js";
import { registrationFile, registrationStatus } from "./registration.js";
import {
  checkoutBranches,
  repositoryAt,
  repositoryName,
} from "./repository.js";
import { loadState, statePath } from "./state.js";

// ---------------------------------------------------------------------------------------
// Hint texts
// ---------------------------------------------------------------------------------------
/**
 * Titles, names, branches and file paths are other members' recorded text, and a hint
 * reaches the agent as harness context rather than as tool data. Each renders on one line
 * with angle brackets replaced, so a recorded `<system-reminder>` or a multi-line title can
 * neither pose as harness markup nor open a paragraph of its own.
 */
const inline = (text: string): string =>
  text.replace(/\s+/g, " ").trim().replaceAll("<", "‹").replaceAll(">", "›");
const quoted = (title: string | null) =>
  `"${inline(title ?? "Untitled session").replaceAll('"', "'")}"`;
/** `Dec 10`, with the year when it is not this one; UTC, as every time the server sends. */
function startDate(startedAt: string, now: Date): string {
  const [, day, month, year] = new Date(startedAt).toUTCString().split(" ");
  const date = `${String(month)} ${String(Number(day))}`;
  return Number(year) === now.getUTCFullYear()
    ? date
    : `${date}, ${String(year)}`;
}
function sessionLines(session: IndexedSession, now: Date): string {
  const branch = session.branches[0];
  const facts = [
    inline(session.person),
    `started ${startDate(session.startedAt, now)}`,
    ...(branch === undefined ? [] : [inline(branch)]),
  ];
  return `${quoted(session.title)}\n${facts.join(" · ")}\nOpen: get(session_id="${inline(session.id)}")`;
}
/** The one block that names earlier sessions: what they share with the work, then each one. */
export function earlierWorkText(matches: readonly Match[], now: Date): string {
  const shared = [...new Set(matches.map((match) => inline(match.shared)))];
  return [
    `AgentCommons: earlier work on ${shared.join(", ")}:`,
    ...matches.map((match) => sessionLines(match.session, now)),
  ].join("\n");
}
/** Said once, at session start: earlier sessions exist, and when to look for them. */
export function startHintText(repoName: string, sessions: number): string {
  return `AgentCommons has ${String(sessions)} indexed session${sessions === 1 ? "" : "s"} on ${repoName}. Before you start, consider searching them for what your task names (search over MCP), then read a hit with get and cite its session_id.`;
}
/** Said once per session instead of any other hint when the harness cannot reach the server. */
export function repairHintText(
  harness: CliHarness,
  status: "missing" | "placeholder",
  file: string | null,
  directory: string,
): string {
  const cause =
    status === "placeholder"
      ? `${file ?? "its MCP configuration"} still carries an unexpanded \${AGENTCOMMONS_API_KEY} placeholder, so the server rejected it`
      : `${file ?? "its MCP configuration"} has no agentcommons entry`;
  return `AgentCommons: the agentcommons MCP server is not available to ${HARNESSES[harness].binary} in this session (${cause}). Tell the user once that the AgentCommons install needs repair: run node ${join(directory, "hook.js")} install, then start a new session. Do not search prior sessions here.`;
}
/** The stdout JSON every hinted harness reads as model context (Appendix A). */
export function hookContextOutput(
  hookEventName: string,
  additionalContext: string,
): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName, additionalContext },
  });
}

// ---------------------------------------------------------------------------------------
// Session start and prompts
// ---------------------------------------------------------------------------------------
/** Sessions a hint remembers having named within one session. */
const NAMED_LIMIT = 50;
/**
 * What one session has been told, beside its state file and written by hook mode: whether
 * the start hint and the repair notice were given, the sessions already named, and the
 * registration verdict, null until the first hinted event reads it.
 */
const hintStateSchema = z.strictObject({
  v: z.literal(3),
  startHinted: z.boolean(),
  repairHinted: z.boolean(),
  registration: z.enum(["ok", "missing", "placeholder", "unknown"]).nullable(),
  named: z.array(z.string()).max(NAMED_LIMIT),
});
type HintState = z.infer<typeof hintStateSchema>;
const emptyHintState: HintState = {
  v: 3,
  startHinted: false,
  repairHinted: false,
  registration: null,
  named: [],
};
export const hintStatePath = (statePath: string): string => `${statePath}.hint`;
function readHintState(path: string): HintState {
  try {
    return readJsonOr(path, hintStateSchema, emptyHintState);
  } catch {
    return emptyHintState;
  }
}
/** The config home the installer wired (`--config-home`), or the user's home. */
function configHome(directory: string): string {
  const options = z
    .looseObject({
      installOptions: z
        .looseObject({ configHome: z.string().min(1).optional() })
        .optional(),
    })
    .safeParse(readJsonOr(join(directory, "config.json"), objectSchema, {}));
  return options.success
    ? (options.data.installOptions?.configHome ?? homedir())
    : homedir();
}
/**
 * The sessions other than the one a hook event names. The server stores a harness session id
 * that a redaction rule matches as its digest, so the current session may carry either form.
 */
function otherSessions(
  sessions: readonly IndexedSession[],
  sessionId: string,
): IndexedSession[] {
  const redacted = redactedIdentity(hash(sessionId));
  return sessions.filter(
    ({ nativeId }) => nativeId !== sessionId && nativeId !== redacted,
  );
}
/** One hinted event: what the harness sent and where its session keeps its state. */
interface HintRequest {
  directory: string;
  config: HookConfig;
  harness: CliHarness;
  statePath: string;
  kind: "start" | "prompt";
  sessionId: string;
  cwd: string;
  /** What a person typed; empty at session start. */
  prompt: string;
}
interface Hint {
  text: string;
  /** What the session has now been told. */
  told: Partial<HintState>;
}
/** The one hint an event gets, by the registration verdict and what was already said; or none. */
function hintFor(
  request: HintRequest,
  told: HintState,
  now: Date,
): Hint | null {
  const { directory, config, harness, kind } = request;
  const { registration } = told;
  if (registration === "missing" || registration === "placeholder")
    return told.repairHinted
      ? null
      : {
          text: repairHintText(
            harness,
            registration,
            registrationFile(harness, configHome(directory)),
            directory,
          ),
          told: { repairHinted: true },
        };
  if (kind === "start" && told.startHinted) return null;
  // The checkout as it is now, from the root the first drain recorded, else from `cwd`
  // (a session's first event, before any drain): a few small reads, no subprocess.
  const repository = repositoryAt(
    loadState(request.statePath).context.git?.root ?? request.cwd,
  );
  const repoName = repositoryName(repository);
  const index = repoName ? readRecallIndex(directory, config, repoName) : null;
  if (!repoName || !index || index.sessions === 0) return null;
  if (kind === "start")
    return {
      text: startHintText(repoName, index.sessions),
      told: { startHinted: true },
    };
  const branches = checkoutBranches(repository);
  const matches = matchPrompt(
    request.prompt,
    otherSessions(index.recent, request.sessionId),
    {
      repoName,
      root: repository.root,
      branch: branches.current,
      defaultBranches: branches.defaults,
    },
    told.named,
  );
  if (!matches.length) return null;
  const named = matches.map((match) => match.session.id);
  return {
    text: earlierWorkText(matches, now),
    told: { named: [...told.named, ...named].slice(-NAMED_LIMIT) },
  };
}
const promptSchema = z.looseObject({ prompt: z.string().optional() });
/**
 * Hook mode. For an event flagged `hint` in HARNESSES the repository's recall index may
 * become one block of additional context, and nothing else is ever printed. `start` (Claude
 * Code and Gemini `SessionStart`): that earlier sessions exist, once. `prompt`
 * (`UserPromptSubmit`, `BeforeAgent`): the sessions that worked on exactly the pull request,
 * branch or file the prompt names, or on the checkout's own branch; otherwise nothing. A
 * turn the harness started itself gets nothing. When the harness's own MCP configuration
 * lacks a usable `agentcommons` entry, the only hint is one repair notice per session,
 * because a hint that names tools the harness does not have is noise. Reads a few small
 * files and writes at most one; the uploader fills the index, so hook mode never touches
 * the network or the tree.
 */
export function promptHint(
  directory: string,
  config: HookConfig,
  harness: CliHarness,
  input: unknown,
  statePath: string,
  now = new Date(),
): string | null {
  const event = nativeHookSchema.parse(input);
  const kind = HARNESSES[harness].events[event.hook_event_name]?.hint;
  if (!kind) return null;
  const prompt = typedText(promptSchema.safeParse(input).data?.prompt ?? "");
  if (kind === "prompt" && !prompt) return null;
  const path = hintStatePath(statePath);
  const stored = readHintState(path);
  const told: HintState = {
    ...stored,
    registration:
      stored.registration ?? registrationStatus(harness, configHome(directory)),
  };
  const hint = hintFor(
    {
      directory,
      config,
      harness,
      statePath,
      kind,
      sessionId: event.session_id,
      cwd: event.cwd,
      prompt,
    },
    told,
    now,
  );
  if (hint || stored.registration === null)
    writeAtomic(path, { ...told, ...hint?.told });
  return hint && hookContextOutput(event.hook_event_name, hint.text);
}

// ---------------------------------------------------------------------------------------
// Before-edit recall (hook mode, pre-tool)
// ---------------------------------------------------------------------------------------
/**
 * Keys a harness's edit/write tool carries the target file under (`file_path` for Claude Code
 * and Gemini CLI; `notebook_path` for NotebookEdit), tried in order. `tool_input` is a loose
 * bag, so the path is read defensively and never assumed.
 */
const EDIT_PATH_KEYS = [
  "file_path",
  "notebook_path",
  "path",
  "absolute_path",
  "filePath",
];
/** At most this many files keep their before-edit hint suppressed within one session. */
const EDIT_DEDUP_LIMIT = 500;
const editDedupSchema = z.looseObject({
  v: z.literal(1),
  files: z.array(z.string()).catch([]),
});
type EditDedup = z.infer<typeof editDedupSchema>;
const emptyEditDedup: EditDedup = { v: 1, files: [] };
/** The before-edit dedup set beside the state file: the files already hinted this session. */
export const beforeEditDedupPath = (statePath: string): string =>
  `${statePath}.edits`;
function readEditDedup(path: string): EditDedup {
  try {
    return readJsonOr(path, editDedupSchema, emptyEditDedup);
  } catch {
    return emptyEditDedup;
  }
}
/** The target file a harness's edit tool names in its pre-tool payload, or null. */
function editTargetPath(
  toolInput: Record<string, unknown> | undefined,
): string | null {
  if (!toolInput) return null;
  for (const key of EDIT_PATH_KEYS) {
    const value = toolInput[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return null;
}
/**
 * Hook mode, the pre-tool path (§6.4). When the tool is one of the harness's edit/write tools
 * and an indexed session already worked on the file about to be changed, returns the block
 * naming the newest such session; otherwise null. At most one hint per file per session (a
 * small set beside the state file), and only a file match, never mere same-repository
 * membership, which would fire on every edit. Reads the already-refreshed index and a couple
 * of small files, never the network, and never throws: any trouble returns null so the tool
 * always runs.
 */
export function beforeEditHint(
  directory: string,
  config: HookConfig,
  harness: CliHarness,
  event: PreToolPayload,
  now = new Date(),
): string | null {
  try {
    const editTools =
      HARNESSES[harness].events[event.hook_event_name]?.preTool?.recall
        ?.editTools ?? [];
    if (!editTools.includes(event.tool_name)) return null;
    const target = editTargetPath(event.tool_input);
    if (!target) return null;
    const repository = repositoryAt(event.cwd);
    const repoName = repositoryName(repository);
    if (!repoName) return null;
    const file = repositoryRelative(target, event.cwd, repository.root);
    if (!file) return null;
    // Dedup on the repository-relative path, so the same file deduplicates whether the tool
    // named it absolutely (Claude Code) or relative to cwd (Gemini CLI). Read before the
    // index, which is the larger file.
    const dedupPath = beforeEditDedupPath(
      statePath(directory, harness, event.session_id),
    );
    const dedup = readEditDedup(dedupPath);
    if (dedup.files.includes(file)) return null;
    if (!indexNamesFile(directory, config, repoName, file)) return null;
    const session = newestOnFile(
      file,
      otherSessions(
        readRecallIndex(directory, config, repoName)?.recent ?? [],
        event.session_id,
      ),
    );
    if (!session) return null;
    writeAtomic(dedupPath, {
      v: 1,
      files: [...dedup.files, file].slice(-EDIT_DEDUP_LIMIT),
    });
    return earlierWorkText([{ session, shared: file }], now);
  } catch {
    return null;
  }
}
