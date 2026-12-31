import { responseBytes } from "../schemas/common.js";
import type { MessageAuthor } from "../metadata/author.js";
import type {
  AgentSearchOutput,
  AgentSearchRow,
  SearchBlock,
  SearchOutput,
} from "../schemas/search.js";

/** Past this many rows a page suggests narrowing the search. */
const BROAD_SEARCH_SESSIONS = 500;
type Hit = SearchBlock["messages"][number];

const day = (timestamp: string) => timestamp.slice(0, 10);
/** A timestamp to the minute, `YYYY-MM-DD HH:MM` in UTC. */
export const minute = (timestamp: string) =>
  `${day(timestamp)} ${timestamp.slice(11, 16)}`;
/** The UTC day a session was active, or its first and last. */
export function activeDays(startedAt: string, lastActivityAt: string): string {
  const [first, last] = [day(startedAt), day(lastActivityAt)];
  // The start is the client's clock and the activity the server's, so a session that
  // began just before midnight can seem to end the day before.
  return last > first ? `${first} to ${last}` : first;
}
/** The dashboard address of a session, with the parts a reader fills in left in braces. */
const sessionLink = (publicUrl: string, sessionId = "{session_id}") =>
  `${publicUrl}/app/sessions/${sessionId}`;
/** The address of one of its messages. */
export const messageLink = (publicUrl: string, sessionId?: string) =>
  `${sessionLink(publicUrl, sessionId)}#{seq}`;
/**
 * What a search that ran out of time covered: the newest `searched` of `sessions`. All of
 * them when the words themselves were looked for everywhere and only the looser match for
 * words spread over a session was not (ADR 0081).
 */
export interface SearchCoverage {
  searched: number;
  sessions: number;
  /** Last activity of the newest and the oldest session covered. */
  newest: string;
  oldest: string;
}
/** What an agent's result says about any page, whichever rows it holds. */
export interface AgentPageDetails {
  /** Null when the search covered every session. */
  coverage: SearchCoverage | null;
  /** Matching USER messages left out by role PERSON, and those of them with no known author. */
  notByPerson: { left_out: number; unknown: number };
  activeHere: readonly { title: string | null; session_id: string }[];
}
/** What an agent reads of a query's result beside the rows the dashboard also shows. */
export interface AgentSearchDetails extends AgentPageDetails {
  /** Who wrote each USER hit, by `hitKey`. */
  authors: ReadonlyMap<string, MessageAuthor>;
  /** Copies merged into a session's row, by session id. */
  copies: ReadonlyMap<string, number>;
}
export const hitKey = (sessionId: string, seq: number) =>
  `${sessionId}:${String(seq)}`;
/** A session as a list row, with its first and last matching message. */
export interface ListedSession {
  title: string | null;
  user_email: string;
  first: string;
  last: string;
  started_at: string;
  message_count: number;
  branch: string | null;
  session_id: string;
  root_session_id: string;
  copies: number;
}
export interface AgentListing extends AgentPageDetails {
  sessions: readonly ListedSession[];
  total: number;
  hidden: { subagent_runs: number; empty_sessions: number };
  /** Set when the named sessions have more runs than the newest this many, which it covers. */
  newestRuns: number | null;
  /** What to try when nothing matches; null otherwise. */
  next: string | null;
  cursor: string | null;
}

export const titled = (title: string | null) => title ?? "Untitled session";

/** An excerpt with its cut ends marked, so a mid-JSON fragment reads as one. */
export function excerptText({ content, content_range: range }: Hit): string {
  return range
    ? `${range.start > 0 ? "…" : ""}${content}${range.end < range.total ? "…" : ""}`
    : content;
}
function match(hit: Hit, author: MessageAuthor | undefined) {
  const range = hit.content_range;
  return {
    seq: hit.seq,
    ...(hit.timestamp ? { at: minute(hit.timestamp) } : {}),
    role: hit.role,
    ...(author ? { author } : {}),
    ...(hit.tool_name ? { tool_name: hit.tool_name } : {}),
    excerpt: excerptText(hit),
    ...(range && range.total > responseBytes.read
      ? { offset: range.start }
      : {}),
  };
}
function sessionIds(
  session: Pick<SearchBlock, "session_id" | "root_session_id">,
  copies: number,
) {
  return {
    session_id: session.session_id,
    ...(session.root_session_id === session.session_id
      ? {}
      : { root_session_id: session.root_session_id }),
    ...(copies > 0 ? { copies_hidden: copies } : {}),
  };
}
function row(
  block: SearchBlock,
  hits: readonly Hit[],
  details: AgentSearchDetails,
  namedSessions: boolean,
): AgentSearchRow[] {
  const [best] = hits;
  if (!best) return [];
  const shown = (hit: Hit) =>
    match(hit, details.authors.get(hitKey(block.session_id, hit.seq)));
  return [
    {
      title: titled(block.title),
      user_email: block.user_email,
      active: activeDays(block.started_at, block.last_activity_at),
      message_count: block.message_count,
      ...(block.branch ? { branch: block.branch } : {}),
      ...(namedSessions
        ? {
            total_matches: block.hits,
            matches: [...hits].sort((a, b) => a.seq - b.seq).map(shown),
          }
        : { match: shown(best) }),
      ...sessionIds(block, details.copies.get(block.session_id) ?? 0),
    },
  ];
}
function listedRow(session: ListedSession): AgentSearchRow {
  const [first, last] = [minute(session.first), minute(session.last)];
  const end = day(first) === day(last) ? last.slice(11) : last;
  return {
    title: titled(session.title),
    user_email: session.user_email,
    active: first === last ? first : `${first} to ${end}`,
    ...(day(session.started_at) < day(session.first)
      ? { started: day(session.started_at) }
      : {}),
    message_count: session.message_count,
    ...(session.branch ? { branch: session.branch } : {}),
    ...sessionIds(session, session.copies),
  };
}
/** What a search that did not finish says before anything else. */
function unfinishedNote(coverage: SearchCoverage, found: boolean): string {
  if (coverage.searched === coverage.sessions)
    return "This search did not finish: no message holds every word, and there was no time to look for sessions that hold them across several messages. Narrow since and until, add user_email or repo_name, or use fewer words.";
  const days = `${day(coverage.oldest)} to ${day(coverage.newest)}`;
  return `This search did not finish: it covered the ${String(coverage.searched)} most recently active of ${String(coverage.sessions)} sessions the filters match, last active ${days}. ${found ? "More matches may exist" : "It found nothing there, which does not mean nothing exists"} in the rest. Narrow since and until to other dates, add user_email or repo_name, or use a rarer word.`;
}
function personNote({ left_out, unknown }: AgentPageDetails["notByPerson"]) {
  return [
    ...(left_out > 0
      ? [
          "hidden.messages_not_by_person counts matching USER messages an agent or the harness wrote; role USER shows them.",
        ]
      : []),
    ...(unknown > 0
      ? [
          `${String(unknown)} of them have no recorded author and may be a person's.`,
        ]
      : []),
  ];
}
function searchNote(result: SearchOutput, details: AgentPageDetails): string {
  return [
    ...(details.coverage
      ? [unfinishedNote(details.coverage, result.blocks.length > 0)]
      : result.next
        ? [result.next]
        : [
            ...(result.total.sessions > BROAD_SEARCH_SESSIONS
              ? ["Many sessions match; add user_email or since to narrow."]
              : []),
            ...(result.blocks.length ? ["Times are UTC."] : []),
          ]),
    ...personNote(details.notByPerson),
  ].join(" ");
}
function listNote(listing: AgentListing): string {
  return [
    ...(listing.coverage
      ? [unfinishedNote(listing.coverage, listing.sessions.length > 0)]
      : listing.next
        ? [listing.next]
        : []),
    ...(listing.sessions.length
      ? [
          "Latest first. Times are UTC. active and message_count cover only the messages the filters match.",
        ]
      : listing.total === 0 &&
          listing.hidden.subagent_runs + listing.hidden.empty_sessions > 0
        ? ["Every session the filters match is hidden."]
        : []),
    ...(listing.newestRuns === null
      ? []
      : [`Only the newest ${String(listing.newestRuns)} runs are covered.`]),
    ...(listing.hidden.subagent_runs > 0
      ? ["include_subagents: true lists subagent runs."]
      : []),
    ...personNote(listing.notByPerson),
  ].join(" ");
}
/** The counts that are not zero, or nothing when all are. */
function hiddenCounts(counts: Record<string, number>) {
  const hidden = Object.fromEntries(
    Object.entries(counts).filter(([, count]) => count),
  );
  return Object.keys(hidden).length ? { hidden } : {};
}
function page(
  details: AgentPageDetails,
  total: number,
  parts: Omit<AgentSearchOutput, "complete" | "active_on_this_machine">,
): AgentSearchOutput {
  const shown = {
    ...parts,
    ...(details.activeHere.length
      ? {
          active_on_this_machine: details.activeHere.map((session) => ({
            title: titled(session.title),
            session_id: session.session_id,
          })),
        }
      : {}),
  };
  return details.coverage
    ? { complete: false, ...shown }
    : { complete: true, total_sessions: total, ...shown };
}
/**
 * A query's result as an agent reads it (ADR 0113): one row per piece of work, best match
 * first, without the empty, repeated and transcript-window fields the dashboard uses.
 */
export function agentSearchOutput(
  result: SearchOutput,
  details: AgentSearchDetails,
  options: { publicUrl: string; namedSessions: boolean },
): AgentSearchOutput {
  // Hits of one session that are not neighbours arrive as separate blocks.
  const sessions = new Map<string, { block: SearchBlock; hits: Hit[] }>();
  for (const block of result.blocks) {
    const hits = block.messages.filter((message) => message.hit);
    const session = sessions.get(block.session_id);
    if (session) session.hits.push(...hits);
    else sessions.set(block.session_id, { block, hits });
  }
  return page(details, result.total.sessions, {
    note: searchNote(result, details),
    ...hiddenCounts({ messages_not_by_person: details.notByPerson.left_out }),
    ...(sessions.size ? { link: messageLink(options.publicUrl) } : {}),
    results: [...sessions.values()].flatMap(({ block, hits }) =>
      row(block, hits, details, options.namedSessions),
    ),
    ...(result.cursor === null ? {} : { cursor: result.cursor }),
  });
}
/** The sessions an empty query lists, as an agent reads them (ADR 0119). */
export function agentListOutput(
  listing: AgentListing,
  options: { publicUrl: string },
): AgentSearchOutput {
  return page(listing, listing.total, {
    note: listNote(listing),
    ...hiddenCounts({
      ...listing.hidden,
      messages_not_by_person: listing.notByPerson.left_out,
    }),
    ...(listing.sessions.length
      ? { link: sessionLink(options.publicUrl) }
      : {}),
    results: listing.sessions.map(listedRow),
    ...(listing.cursor === null ? {} : { cursor: listing.cursor }),
  });
}
