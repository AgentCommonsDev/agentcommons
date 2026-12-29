import { contentSliceBytes } from "../schemas/get.js";
import { responseBytes } from "../schemas/common.js";
import type {
  AgentSearchOutput,
  AgentSearchRow,
  SearchBlock,
  SearchOutput,
} from "../schemas/search.js";
import type { Formatted } from "./index.js";

/** Past this many matching sessions a page suggests narrowing the search. */
const BROAD_SEARCH_SESSIONS = 500;
type Hit = SearchBlock["messages"][number];

const day = (timestamp: string) => timestamp.slice(0, 10);
const minute = (timestamp: string) =>
  `${day(timestamp)} ${timestamp.slice(11, 16)}`;

/** An excerpt with its cut ends marked, so a mid-JSON fragment reads as one. */
export function excerptText({ content, content_range: range }: Hit): string {
  return range
    ? `${range.start > 0 ? "…" : ""}${content}${range.end < range.total ? "…" : ""}`
    : content;
}
function match(hit: Hit) {
  const range = hit.content_range;
  return {
    seq: hit.seq,
    ...(hit.timestamp ? { at: minute(hit.timestamp) } : {}),
    role: hit.role,
    ...(hit.tool_name ? { tool_name: hit.tool_name } : {}),
    excerpt: excerptText(hit),
    ...(range && range.total > contentSliceBytes(responseBytes.read, hit.kind)
      ? { offset: range.start }
      : {}),
  };
}
function row(
  block: SearchBlock,
  hits: readonly Hit[],
  namedSessions: boolean,
): AgentSearchRow[] {
  const [best] = hits;
  if (!best) return [];
  const [first, last] = [day(block.started_at), day(block.last_activity_at)];
  return [
    {
      title: block.title ?? "Untitled session",
      user_email: block.user_email,
      // The start is the client's clock and the activity the server's, so a session that
      // began just before midnight can seem to end the day before.
      active: last > first ? `${first} to ${last}` : first,
      message_count: block.message_count,
      ...(block.branch ? { branch: block.branch } : {}),
      ...(namedSessions
        ? {
            total_matches: block.hits,
            matches: [...hits].sort((a, b) => a.seq - b.seq).map(match),
          }
        : { match: match(best) }),
      session_id: block.session_id,
      ...(block.root_session_id === block.session_id
        ? {}
        : { root_session_id: block.root_session_id }),
    },
  ];
}
function note(result: SearchOutput): string {
  if (result.partial)
    return `This search did not finish: it ran out of time or memory and covered only the ${String(result.partial.sessions_searched)} most recently active sessions that match the filters. ${result.blocks.length ? "More matches may exist" : "It found nothing there, which does not mean nothing exists"}. Add user_email, repo_name, since or until, or use a rarer word.`;
  if (result.next) return result.next;
  return `${result.total.sessions > BROAD_SEARCH_SESSIONS ? "Many sessions match; add user_email or since to narrow. " : ""}Times are UTC.`;
}
/**
 * A search result as an agent reads it (ADR 0113): one row per session, best match first,
 * without the empty, repeated and transcript-window fields the dashboard uses.
 */
export function agentSearchOutput(
  result: SearchOutput,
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
  const results = [...sessions.values()].flatMap(({ block, hits }) =>
    row(block, hits, options.namedSessions),
  );
  const page = {
    note: note(result),
    ...(results.length
      ? { link: `${options.publicUrl}/app/sessions/{session_id}#{seq}` }
      : {}),
    results,
    ...(result.cursor === null ? {} : { cursor: result.cursor }),
  };
  return result.partial
    ? { complete: false, ...page }
    : { complete: true, total_sessions: result.total.sessions, ...page };
}
/** The text is the same JSON as `structuredContent`, so every client's model reads one shape. */
export function formatAgentSearch(
  output: AgentSearchOutput,
): Formatted<AgentSearchOutput> {
  return { text: JSON.stringify(output), structuredContent: output };
}
