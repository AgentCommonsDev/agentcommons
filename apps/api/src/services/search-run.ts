import type { CallerContext, SearchFilters } from "@agentcommons/core";
import type { SearchCoverage } from "@agentcommons/core/format";
import { READ_BUDGET_MS, type TraceReadClient } from "@agentcommons/traces";
import { readLimit } from "../repositories/read-failure.js";
import { guessedAuthorsAcross } from "../repositories/authors.js";
import {
  compareFound,
  pickSessions,
  readPage,
  unjudgedTurns,
  type Found,
  type ListScan,
  type PickedSession,
  type Statement,
  type TextScan,
} from "../repositories/search.js";

/** How long a first page may try to cover every session at once before it goes in batches. */
const WHOLE_SEARCH_MS = 3500;
/** What a search keeps back to read the messages and headers of the rows it found. */
const ROWS_READ_MS = 1000;
/**
 * Sessions of the first batch; each next one is twice as large, up to the most one
 * statement names. Session ids are time-ordered, so the newest sessions are the newest
 * primary-key ranges and a batch reads only those.
 */
const FIRST_BATCH = 50;
const LARGEST_BATCH = 1000;

/** A scan and the statement that reads one page of it, over all sessions or those named. */
export interface SearchTask<Scan extends TextScan | ListScan> {
  scan: Scan;
  statement(scan: Scan, sessions: readonly string[] | null): Statement;
  /** The wider scan to try when this one matches nothing at all. */
  relaxed?: Scan;
  /** The dates asked for, which decide where a search in batches starts. */
  dates: Pick<SearchFilters, "since" | "until">;
}
interface SearchRun<Scan> {
  /** The scan the rows came from: the task's, its relaxed form, or either without vectors. */
  scan: Scan;
  found: Found;
  /** What a search that did not finish covered; null when it covered everything. */
  coverage: SearchCoverage | null;
}

/** One page over all sessions, with the authors nobody recorded guessed when a person was asked for. */
async function wholePage<Scan extends TextScan | ListScan>(
  client: TraceReadClient,
  caller: CallerContext,
  task: SearchTask<Scan>,
  scan: Scan,
): Promise<{ scan: Scan; found: Found }> {
  // Batches cannot answer a later page that they do not finish, so it keeps no time for them.
  const timeLeft = () =>
    client.remainingMs() - (scan.after ? 0 : READ_BUDGET_MS - WHOLE_SEARCH_MS);
  const found = await readPage(client, task.statement(scan, null), timeLeft());
  if (!scan.person || found.totals.unjudged === 0) return { scan, found };
  const turns = await unjudgedTurns(client, scan, timeLeft());
  const authors = await guessedAuthorsAcross(client, caller, turns);
  const guessed = {
    ...scan,
    person: {
      ...scan.person,
      judged: turns.map((turn) => turn.message_id),
      guessed: [...authors].flatMap(([id, author]) =>
        author === "PERSON" ? [id] : [],
      ),
    },
  };
  return {
    scan: guessed,
    found: await readPage(client, task.statement(guessed, null), timeLeft()),
  };
}
/** Where a batch of about `size` sessions from `start` ends without splitting a piece of work. */
function batchEnd(
  sessions: readonly PickedSession[],
  start: number,
  size: number,
): number {
  let end = Math.min(start + size, sessions.length);
  while (
    end < sessions.length &&
    sessions[end]?.work === sessions[end - 1]?.work
  )
    end += 1;
  return end;
}
/** The pages of disjoint batches as the page one statement over all of them would return. */
function mergePages(pages: readonly Found[], limit: number): Found {
  const sum = (
    key: "rows" | "hits" | "others" | "unjudged" | "runs" | "empty",
  ) => pages.reduce((total, page) => total + page.totals[key], 0);
  return {
    totals: {
      rows: sum("rows"),
      hits: sum("hits"),
      others: sum("others"),
      unjudged: sum("unjudged"),
      runs: sum("runs"),
      empty: sum("empty"),
      as_of:
        pages
          .flatMap((page) => page.totals.as_of ?? [])
          .sort()
          .at(-1) ?? null,
    },
    rows: pages
      .flatMap((page) => page.rows)
      .sort(compareFound)
      .slice(0, limit + 1),
  };
}
/** What a search still has for its batches, keeping back what the rows it found need. */
const batchTimeLeft = (client: TraceReadClient) =>
  client.remainingMs() - ROWS_READ_MS;
/** What `read` returns, or null when a read limit ended it. */
async function insideLimits<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (readLimit(error)) return null;
    throw error;
  }
}
/**
 * One scan of the picked sessions, newest first and a batch at a time, until the read's
 * budget is nearly spent (§7.5). A batch that meets a limit is tried again with fewer
 * sessions; null when no batch finished.
 */
async function inBatches<Scan extends TextScan | ListScan>(
  client: TraceReadClient,
  task: SearchTask<Scan>,
  scan: Scan,
  sessions: readonly PickedSession[],
): Promise<SearchRun<Scan> | null> {
  const pages: Found[] = [];
  let covered = 0;
  let size = FIRST_BATCH;
  let largest = LARGEST_BATCH;
  while (covered < sessions.length && batchTimeLeft(client) > 0) {
    const end = batchEnd(sessions, covered, size);
    const ids = sessions
      .slice(covered, end)
      .map((session) => session.session_id);
    const page = await insideLimits(() =>
      readPage(client, task.statement(scan, ids), batchTimeLeft(client)),
    );
    if (!page) {
      // Long messages can fill the reader's memory in a few sessions, so fewer are tried.
      if (size === 1) break;
      largest = size = Math.ceil(size / 5);
      continue;
    }
    pages.push(page);
    covered = end;
    size = Math.min(size * 2, largest);
  }
  const newest = sessions[0];
  const oldest = sessions[covered - 1];
  if (!newest || !oldest) return null;
  return {
    scan,
    found: mergePages(pages, scan.limit),
    coverage:
      covered === newest.sessions
        ? null
        : {
            searched: covered,
            sessions: newest.sessions,
            newest: newest.last_activity_at,
            oldest: oldest.last_activity_at,
          },
  };
}
/** Whether a finished scan matched nothing at all, so that the wider one is worth a try. */
const foundNothing = ({ found, coverage }: SearchRun<unknown>) =>
  coverage === null && found.totals.hits + found.totals.others === 0;
/** Vector ranks compare the messages of one statement, so batches rank by words alone. */
const byWords = <Scan extends TextScan | ListScan>(scan: Scan): Scan =>
  "vector" in scan ? { ...scan, vector: null } : scan;
/** The search in batches: `scan`, then the task's relaxed one when that matched nothing. */
async function batched<Scan extends TextScan | ListScan>(
  client: TraceReadClient,
  task: SearchTask<Scan>,
  scan: Scan,
): Promise<SearchRun<Scan> | null> {
  const sessions = await insideLimits(() =>
    pickSessions(client, scan, task.dates, batchTimeLeft(client)),
  );
  if (!sessions) return null;
  const run = await inBatches(client, task, byWords(scan), sessions);
  if (!run || !task.relaxed || scan === task.relaxed || !foundNothing(run))
    return run;
  const relaxed = await inBatches(
    client,
    task,
    byWords(task.relaxed),
    sessions,
  );
  if (relaxed) return relaxed;
  const [newest] = sessions;
  const oldest = sessions.at(-1);
  if (!newest || !oldest) return null;
  // Every session was searched for the words themselves, but not for the looser match.
  return {
    ...run,
    coverage: {
      searched: newest.sessions,
      sessions: newest.sessions,
      newest: newest.last_activity_at,
      oldest: oldest.last_activity_at,
    },
  };
}
/**
 * One page of a search inside one read budget. It covers every session at once; when that
 * meets a time or memory limit it goes on in batches, and only a first page may cover less
 * than everything, because a cursor names a place in the whole result.
 */
export async function runSearch<Scan extends TextScan | ListScan>(
  client: TraceReadClient,
  caller: CallerContext,
  task: SearchTask<Scan>,
): Promise<SearchRun<Scan>> {
  let scan = task.scan;
  const whole = async (): Promise<SearchRun<Scan>> => ({
    ...(await wholePage(client, caller, task, scan)),
    coverage: null,
  });
  try {
    const strict = await whole();
    if (!task.relaxed || !foundNothing(strict)) return strict;
    scan = task.relaxed;
    return await whole();
  } catch (error) {
    if (!readLimit(error) || scan.after?.strategy === "rrf") throw error;
    const run = await batched(client, task, scan);
    if (!run || (scan.after && run.coverage)) throw error;
    return run;
  }
}
