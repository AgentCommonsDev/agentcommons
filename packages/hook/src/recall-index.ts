import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import {
  parsePullRequest,
  repositorySlug,
} from "../../core/metadata/pull-request.js";
import { recallFilesPerSession } from "../../core/metadata/recall.js";
import type { HookConfig } from "./config.js";
import { hash, readJsonOr, writeAtomic } from "./files.js";
import { note } from "./paths.js";
import { repositoryAt, repositoryName } from "./repository.js";
import type { HookState } from "./state.js";

/** The uploader refreshes a repository's recall index at most this often (§6.2). */
export const RECALL_REFRESH_MS = 15 * 60_000;
/** Newest root sessions the index holds per repository, and the most bytes they may take. */
export const RECALL_INDEX_SESSIONS = 500;
export const RECALL_INDEX_BYTES = 512 * 1024;
/** The list endpoint's largest page; a page cut at the response budget returns fewer. */
const PAGE_SESSIONS = 100;
const MAX_REQUESTS = 8;
/** One refresh, all its pages included. */
const REFRESH_TIMEOUT_MS = 30_000;
const MAX_TITLE_CHARS = 120;
const MAX_NAME_CHARS = 60;
const MAX_BRANCHES = 8;
/** A longer branch or path is left out: cut short it would name something else. */
const MAX_MATCHED_CHARS = 200;

/** One earlier session: what a hint shows of it and what a prompt or an edit can name. */
const indexedSessionSchema = z.strictObject({
  id: z.string().min(1),
  /** The harness's own id, which is how a hook event names its session. */
  nativeId: z.string().nullable(),
  title: z.string().nullable(),
  person: z.string(),
  startedAt: z.string(),
  /** The session's branch first, then the others it was observed on. */
  branches: z.array(z.string()),
  /** Numbers of this repository's pull requests. */
  pullRequests: z.array(z.number().int().positive()),
  /** Repository-relative paths. */
  files: z.array(z.string()),
});
export type IndexedSession = z.infer<typeof indexedSessionSchema>;
const indexSchema = z.strictObject({
  v: z.literal(3),
  repoName: z.string().min(1),
  /** Every session the repository has, not only the ones listed here. */
  sessions: z.number().int().nonnegative(),
  fetchedAt: z.number(),
  /** Newest first. */
  recent: z.array(indexedSessionSchema),
});
type RecallIndex = z.infer<typeof indexSchema>;

/** Whose sessions an index holds: a key belongs to one member and organization of one server. */
type RecallCaller = Pick<HookConfig, "server" | "key">;
/**
 * One small file per repository and caller under the data directory. What a key may read is
 * its own, so another key, organization or server never finds this index, nor its refresh
 * time. The name is a digest, so the key itself is not written.
 */
export function recallIndexPath(
  directory: string,
  { server, key }: RecallCaller,
  repoName: string,
): string {
  const name = hash(JSON.stringify([server, key, repoName]));
  return join(directory, "recall", `${name}.json`);
}
/** The repository's index; null when it was never fetched or another bundle's shape is there. */
export function readRecallIndex(
  directory: string,
  caller: RecallCaller,
  repoName: string,
): RecallIndex | null {
  try {
    return readJsonOr(
      recallIndexPath(directory, caller, repoName),
      indexSchema,
      null,
    );
  } catch {
    return null;
  }
}
/**
 * Whether the index can hold a session that worked on `file`, told from its raw text. Most
 * edits match nothing, and parsing the whole index is most of what an edit hint costs.
 */
export function indexNamesFile(
  directory: string,
  caller: RecallCaller,
  repoName: string,
  file: string,
): boolean {
  return readFileSync(
    recallIndexPath(directory, caller, repoName),
    "utf8",
  ).includes(JSON.stringify(file));
}
/** The keys `refreshRecallIndex` writes before the sessions, which hold no other field. */
const INDEX_HEAD =
  /^\{"v":3,"repoName":"[^"]*","sessions":\d+,"fetchedAt":(\d+),"recent":/;
/** When the index was last asked for, from its first bytes; null when there is none. */
function lastFetchedAt(
  directory: string,
  caller: RecallCaller,
  repoName: string,
): number | null {
  const head = Buffer.alloc(1024);
  try {
    const fd = openSync(recallIndexPath(directory, caller, repoName), "r");
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  const fetchedAt = INDEX_HEAD.exec(head.toString("utf8"))?.[1];
  return fetchedAt === undefined ? null : Number(fetchedAt);
}

/** What the list endpoint answers in recall mode; a field a server does not send is empty. */
const listSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      session_id: z.string().min(1),
      harness_session_id: z.string().nullable().catch(null),
      title: z.string().nullable(),
      user_name: z.string().catch(""),
      user_email: z.string(),
      started_at: z.string(),
      branch: z.string().nullable(),
      observed_branches: z.array(z.string()).catch([]),
      pull_requests: z.array(z.string()).catch([]),
      files: z.array(z.string()).catch([]),
    }),
  ),
  cursor: z.string().nullable(),
  total: z.looseObject({ sessions: z.number().int().nonnegative() }),
});
type ListItem = z.infer<typeof listSchema>["items"][number];

/** The numbers of the pull requests that belong to `repoName`. */
function ownPullRequests(repoName: string, recorded: string[]): number[] {
  const slug = repositorySlug(repoName).toLowerCase();
  return recorded.flatMap((value) => {
    const reference = parsePullRequest(value);
    return reference?.slug.toLowerCase() === slug ? [reference.number] : [];
  });
}
const bounded = (text: string, characters: number): string =>
  text.length <= characters ? text : `${text.slice(0, characters - 1)}…`;
const matchable = (values: string[], count: number): string[] =>
  [...new Set(values)]
    .filter((value) => value !== "" && value.length <= MAX_MATCHED_CHARS)
    .slice(0, count);
function indexed(repoName: string, item: ListItem): IndexedSession {
  return {
    id: item.session_id,
    nativeId: item.harness_session_id,
    title: item.title === null ? null : bounded(item.title, MAX_TITLE_CHARS),
    person: bounded(item.user_name.trim() || item.user_email, MAX_NAME_CHARS),
    startedAt: item.started_at,
    branches: matchable(
      [
        ...(item.branch === null ? [] : [item.branch]),
        ...item.observed_branches,
      ],
      MAX_BRANCHES,
    ),
    pullRequests: ownPullRequests(repoName, item.pull_requests),
    files: matchable(item.files, recallFilesPerSession),
  };
}
/** The newest sessions whose serialized entries fit the index's byte bound. */
function withinBytes(sessions: readonly IndexedSession[]): IndexedSession[] {
  let bytes = 0;
  const kept: IndexedSession[] = [];
  for (const session of sessions) {
    bytes += Buffer.byteLength(JSON.stringify(session)) + 1;
    if (bytes > RECALL_INDEX_BYTES) break;
    kept.push(session);
  }
  return kept;
}

interface RefreshOptions {
  fetch?: typeof fetch;
  now?: () => number;
}
/** The repository's newest root sessions, page by page until the index is full. */
async function fetchSessions(
  config: HookConfig,
  repoName: string,
  fetcher: typeof fetch,
): Promise<{ sessions: number; recent: IndexedSession[] }> {
  const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  // Keyed by id: a session that starts between two pages shifts the next page by one row.
  const found = new Map<string, IndexedSession>();
  let sessions = 0;
  let cursor: string | null = null;
  for (let request = 0; request < MAX_REQUESTS; request++) {
    const url = new URL("/api/v1/sessions", config.server);
    url.searchParams.set("limit", String(PAGE_SESSIONS));
    url.searchParams.set("roots_only", "true");
    // Automated runs (scripts, probes, sessions another session launched) are not what a
    // person opens for prior work, so neither the count nor the list includes them.
    url.searchParams.set("automated", "exclude");
    url.searchParams.set("recall", "true");
    url.searchParams.set("filters", JSON.stringify({ repo_name: repoName }));
    if (cursor !== null) url.searchParams.set("cursor", cursor);
    const response = await fetcher(url, {
      headers: {
        authorization: `Bearer ${config.key}`,
        accept: "application/json",
      },
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `The session list returned HTTP ${String(response.status)}.`,
      );
    }
    const page = listSchema.parse(await response.json());
    sessions = page.total.sessions;
    for (const item of page.items)
      found.set(item.session_id, indexed(repoName, item));
    cursor = page.cursor;
    if (cursor === null || found.size >= RECALL_INDEX_SESSIONS) break;
  }
  const recent = [...found.values()]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, RECALL_INDEX_SESSIONS);
  return { sessions, recent: withinBytes(recent) };
}
/**
 * Upload mode only. After a drain, the repository's recall index is read from the configured
 * server through the session list (§7.6), at most every RECALL_REFRESH_MS per repository
 * and key, and stored under `recall/` for hook mode. The attempt is recorded before the
 * first request, so a failing server is asked again only after the interval; a failure is
 * logged and keeps the last index, and the durability path is never involved. The repository is the checkout at
 * the state's root as it is now (`repositoryAt`); the state's own `remoteUrl` dates from the
 * first drain and is never the name asked for or stored, so a renamed remote takes effect at
 * the next refresh.
 */
export async function refreshRecallIndex(
  directory: string,
  config: HookConfig,
  git: HookState["context"]["git"],
  options: RefreshOptions = {},
): Promise<"refreshed" | "current" | "skipped"> {
  const repoName = repositoryName(git ? repositoryAt(git.root) : null);
  if (!repoName) return "skipped";
  const now = options.now?.() ?? Date.now();
  const fetchedAt = lastFetchedAt(directory, config, repoName);
  if (fetchedAt !== null && now - fetchedAt < RECALL_REFRESH_MS)
    return "current";
  const write = (index: Pick<RecallIndex, "sessions" | "recent">) => {
    writeAtomic(recallIndexPath(directory, config, repoName), {
      v: 3,
      repoName,
      sessions: index.sessions,
      fetchedAt: now,
      recent: index.recent,
    } satisfies RecallIndex);
  };
  write(
    readRecallIndex(directory, config, repoName) ?? { sessions: 0, recent: [] },
  );
  try {
    write(await fetchSessions(config, repoName, options.fetch ?? fetch));
    return "refreshed";
  } catch (error) {
    note(
      directory,
      `Recall index not refreshed for ${repoName}: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    return "skipped";
  }
}
