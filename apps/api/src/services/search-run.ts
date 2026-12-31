import type { CallerContext, SearchFilters } from "@agentcommons/core";
import type { SearchCoverage } from "@agentcommons/core/format";
import {
  READ_BUDGET_MS,
  type TraceParameters,
  type TraceReadClient,
} from "@agentcommons/traces";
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
 * statement names. ClickHouse orders UUIDs by their second half, so the sessions of a batch
 * are scattered over the corpus and a large batch reads much of it.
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

/**
 * One page over all sessions or those named, with the authors nobody recorded guessed when
 * a person was asked for.
 */
async function judgedPage<Scan extends TextScan | ListScan>(
  client: TraceReadClient,
  caller: CallerContext,
  task: SearchTask<Scan>,
  scan: Scan,
  sessions: readonly string[] | null,
  timeLeft: () => number,
): Promise<Found> {
  const found = await readPage(
    client,
    task.statement(scan, sessions),
    timeLeft(),
  );
  if (!scan.person || found.totals.unjudged === 0) return found;
  const turns = await unjudgedTurns(client, scan, sessions, timeLeft());
  const authors = await guessedAuthorsAcross(
    {
      ...client,
      query: <Row extends Record<string, unknown>>(
        sql: string,
        parameters?: TraceParameters,
      ) => client.query<Row>(sql, parameters, { timeoutMs: timeLeft() }),
    },
    caller,
    turns,
  );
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
  return readPage(client, task.statement(guessed, sessions), timeLeft());
}
const sameRow = (
  sessions: readonly PickedSession[],
  a: number,
  b: number,
): boolean => sessions[a]?.row_key === sessions[b]?.row_key;
/**
 * Where a batch of at most `size` sessions from `start` ends. It holds all the sessions of
 * each of its rows, or some of one row's and nothing else, so that parts can be joined.
 */
function batchEnd(
  sessions: readonly PickedSession[],
  start: number,
  size: number,
): number {
  const most = Math.min(start + size, sessions.length);
  let first = start + 1;
  while (first < most && sameRow(sessions, start, first)) first += 1;
  if (first === most || sameRow(sessions, start - 1, start)) return first;
  let end = most;
  while (end < sessions.length && sameRow(sessions, end - 1, end)) end -= 1;
  return end;
}
/** Two pages of sessions that share one row, as the page of all of them. */
function joinParts(a: Found, b: Found): Found {
  const { totals } = mergePages([a, b], 1);
  const [best] = [...a.rows, ...b.rows].sort(compareFound);
  const copies = new Set([...a.rows, ...b.rows].flatMap((row) => row.copies));
  return {
    totals: { ...totals, rows: Math.max(a.totals.rows, b.totals.rows) },
    rows: best ? [{ ...best, copies: [...copies] }] : [],
  };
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
/** What a search of these sessions covered; null for none. */
function coverageOf(searched: readonly PickedSession[]): SearchCoverage | null {
  const [first] = searched;
  const active = searched.map((session) => session.last_activity_at).sort();
  const [oldest] = active;
  const newest = active.at(-1);
  if (!first || !oldest || !newest) return null;
  return {
    searched: searched.length,
    sessions: first.sessions,
    newest,
    oldest,
  };
}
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
 * sessions, and the next ones grow again, so a few long sessions do not slow the rest; null
 * when no batch finished.
 */
async function inBatches<Scan extends TextScan | ListScan>(
  client: TraceReadClient,
  caller: CallerContext,
  task: SearchTask<Scan>,
  scan: Scan,
  sessions: readonly PickedSession[],
): Promise<SearchRun<Scan> | null> {
  const pages: Found[] = [];
  let covered = 0;
  let size = FIRST_BATCH;
  while (covered < sessions.length && batchTimeLeft(client) > 0) {
    const end = batchEnd(sessions, covered, size);
    const ids = sessions
      .slice(covered, end)
      .map((session) => session.session_id);
    const page = await insideLimits(() =>
      judgedPage(client, caller, task, scan, ids, () => batchTimeLeft(client)),
    );
    if (!page) {
      // Long messages can fill the reader's memory in a few sessions, so fewer are tried.
      if (ids.length === 1) break;
      size = Math.ceil(ids.length / 5);
      continue;
    }
    const part = sameRow(sessions, covered - 1, covered) ? pages.pop() : null;
    pages.push(part ? joinParts(part, page) : page);
    covered = end;
    size = Math.min(size * 2, LARGEST_BATCH);
  }
  const coverage = coverageOf(sessions.slice(0, covered));
  return (
    coverage && {
      scan,
      found: mergePages(pages, scan.limit),
      coverage: coverage.searched === coverage.sessions ? null : coverage,
    }
  );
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
  caller: CallerContext,
  task: SearchTask<Scan>,
  scan: Scan,
): Promise<SearchRun<Scan> | null> {
  const sessions = await insideLimits(() =>
    pickSessions(client, scan, task.dates, batchTimeLeft(client)),
  );
  if (!sessions) return null;
  const run = await inBatches(client, caller, task, byWords(scan), sessions);
  if (!run || !task.relaxed || scan === task.relaxed || !foundNothing(run))
    return run;
  const relaxed = await inBatches(
    client,
    caller,
    task,
    byWords(task.relaxed),
    sessions,
  );
  if (relaxed) return relaxed;
  // Every session was searched for the words themselves, but not for the looser match.
  return { ...run, coverage: coverageOf(sessions) };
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
  // Batches cannot answer a later page that they do not finish, so it keeps no time for them.
  const timeLeft = () =>
    client.remainingMs() - (scan.after ? 0 : READ_BUDGET_MS - WHOLE_SEARCH_MS);
  const whole = async (): Promise<SearchRun<Scan>> => ({
    scan,
    found: await judgedPage(client, caller, task, scan, null, timeLeft),
    coverage: null,
  });
  try {
    const strict = await whole();
    if (!task.relaxed || !foundNothing(strict)) return strict;
    scan = task.relaxed;
    return await whole();
  } catch (error) {
    if (!readLimit(error) || scan.after?.strategy === "rrf") throw error;
    const run = await batched(client, caller, task, scan);
    if (!run || (scan.after && run.coverage)) throw error;
    return run;
  }
}
