import type { CallerContext, SearchFilters } from "@agentcommons/core";
import type { SearchCoverage } from "@agentcommons/core/format";
import { READ_BUDGET_MS, type TraceReadClient } from "@agentcommons/traces";
import { traceReadFailure } from "../repositories/read-failure.js";
import {
  compareFound,
  guessedAuthors,
  pickSessions,
  readPage,
  unjudgedTurns,
  type Found,
  type ListScan,
  type PickedSession,
  type Statement,
  type TextScan,
} from "../repositories/search.js";

/** How long a search may try to cover every session at once before it goes in batches. */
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
export interface SearchRun<Scan> {
  /** The scan the rows came from: the task's, its relaxed form, or either without vectors. */
  scan: Scan;
  found: Found;
  /** What a search that did not finish covered; null when it covered everything. */
  coverage: SearchCoverage | null;
}
const readLimits = new Set(["READ_TIME_LIMIT", "READ_MEMORY_LIMIT"]);
const isReadLimit = (error: unknown) =>
  readLimits.has(traceReadFailure(error)?.code ?? "");

/** One page over all sessions, with the authors nobody recorded guessed when a person was asked for. */
async function wholePage<Scan extends TextScan | ListScan>(
  client: TraceReadClient,
  caller: CallerContext,
  task: SearchTask<Scan>,
  scan: Scan,
): Promise<{ scan: Scan; found: Found }> {
  const timeLeft = () =>
    client.remainingMs() - (READ_BUDGET_MS - WHOLE_SEARCH_MS);
  const found = await readPage(client, task.statement(scan, null), timeLeft());
  if (!scan.person || found.totals.unjudged === 0) return { scan, found };
  const turns = await unjudgedTurns(client, scan, timeLeft());
  const authors = await guessedAuthors(client, caller, turns);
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
/**
 * The newest sessions first, a batch at a time, until the read's budget is nearly spent
 * (§7.5); null when not even the first batch finished.
 */
async function inBatches<Scan extends TextScan | ListScan>(
  client: TraceReadClient,
  task: SearchTask<Scan>,
  scan: Scan,
): Promise<Omit<SearchRun<Scan>, "scan"> | null> {
  const timeLeft = () => client.remainingMs() - ROWS_READ_MS;
  const pages: Found[] = [];
  let sessions: PickedSession[] = [];
  let covered = 0;
  try {
    sessions = await pickSessions(client, scan, task.dates, timeLeft());
    for (
      let size = FIRST_BATCH;
      covered < sessions.length && timeLeft() > 0;
      size = Math.min(size * 2, LARGEST_BATCH)
    ) {
      const end = batchEnd(sessions, covered, size);
      const ids = sessions
        .slice(covered, end)
        .map((session) => session.session_id);
      pages.push(await readPage(client, task.statement(scan, ids), timeLeft()));
      covered = end;
    }
  } catch (error) {
    if (!isReadLimit(error)) throw error;
  }
  const newest = sessions[0];
  const oldest = sessions[covered - 1];
  if (!newest || !oldest) return null;
  return {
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
  try {
    const strict = await wholePage(client, caller, task, scan);
    const { hits, others } = strict.found.totals;
    if (!task.relaxed || hits + others > 0)
      return { ...strict, coverage: null };
    scan = task.relaxed;
    return {
      ...(await wholePage(client, caller, task, scan)),
      coverage: null,
    };
  } catch (error) {
    if (!isReadLimit(error) || scan.after?.strategy === "rrf") throw error;
    // Vector ranks compare the messages of one statement, so batches rank by words alone.
    const lexical = "vector" in scan ? { ...scan, vector: null } : scan;
    const batches = await inBatches(client, task, lexical);
    if (!batches || (scan.after && batches.coverage)) throw error;
    return { scan: lexical, ...batches };
  }
}
