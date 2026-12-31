import {
  messageAuthorSchema,
  searchBlockSchema,
  searchOutputSchema,
  type CallerContext,
  type MessageAuthor,
  type SearchBlock,
  type SearchOutput,
} from "@agentcommons/core";
import { formatSearch, hitKey } from "@agentcommons/core/format";
import type { TraceReadClient } from "@agentcommons/traces";
import type { z } from "zod";
import {
  messagePayloadBatches,
  messageText,
  readMessagePayloads,
} from "../repositories/message-payload.js";
import { guessedAuthorsAcross } from "../repositories/authors.js";
import type { FoundRow } from "../repositories/search.js";
import { ServiceError } from "./context.js";
import {
  compactMetadata,
  fitsToolBudget,
  wireRow,
  wireValue,
} from "./read-budget.js";
import { excerpt, type Excerpt } from "./search-excerpt.js";

const searchHeaderSchema = searchBlockSchema.omit({
  messages: true,
  hits: true,
});
type SearchHeader = z.infer<typeof searchHeaderSchema>;
const searchMessageSchema = searchBlockSchema.shape.messages.element;
/** One hit with its surrounding context rows, as message ordinals within the session. */
interface Window {
  hit: FoundRow;
  first: number;
  last: number;
  rows: Record<string, unknown>[];
}
/** Windows of one session whose ordinal ranges touch or overlap merge into one group, in hit order. */
function groupWindows(windows: readonly Window[]): Window[][] {
  const groups: Window[][] = [];
  for (const next of windows) {
    const overlapping = groups.filter((group) =>
      group.some(
        (member) =>
          member.hit.session_id === next.hit.session_id &&
          member.first <= next.last + 1 &&
          next.first <= member.last + 1,
      ),
    );
    if (!overlapping.length) groups.push([next]);
    else {
      const first = overlapping[0];
      if (first) first.push(next, ...overlapping.slice(1).flat());
      for (const other of overlapping.slice(1))
        groups.splice(groups.indexOf(other), 1);
    }
  }
  return groups;
}
/** One block per group: the session header plus its distinct context rows in seq order. */
function blockFor(
  group: readonly Window[],
  header: SearchHeader & { hits: number },
  excerpts: ReadonlyMap<unknown, Excerpt>,
): SearchBlock {
  const matched = new Set(group.map((item) => item.hit.seq));
  const rows = new Map(
    group.flatMap((item) => item.rows).map((row) => [Number(row.seq), row]),
  );
  return {
    ...header,
    messages: [...rows.entries()]
      .sort(([a], [b]) => a - b)
      .map(([seq, row]) =>
        searchMessageSchema.parse(
          compactMetadata(
            {
              seq,
              role: row.role,
              kind: row.kind,
              timestamp: wireValue(row.timestamp),
              tool_name: row.tool_name,
              tool_use_id: row.tool_use_id,
              ...excerpts.get(row.message_id),
              hit: matched.has(seq),
            },
            ["tool_name", "tool_use_id"],
          ),
        ),
      ),
  };
}
/** The headers of a page's sessions, with the roots of their visible trees. */
export async function readHeaders(
  client: TraceReadClient,
  caller: CallerContext,
  ids: readonly string[],
): Promise<Map<string, SearchHeader>> {
  if (!ids.length) return new Map();
  const { rows } = await client.query(
    "SELECT session_id,root_session_id,parent_relation,agent_type,parent_tool_use_id,title,harness,model,repo_name,branch,user_email,user_id,started_at,last_activity_at,message_count FROM api_ro.session_details_by_id(session_ids={ids:Array(UUID)})",
    { ids },
  );
  return new Map(
    rows.map((row) => {
      // `user_id` is selected only to derive `by_teammate`; it is not a header field, so it
      // is dropped before the strict header parse. A session another member of the
      // organization ran is a teammate's; one without a member is nobody's.
      const { user_id, ...header } = wireRow(row);
      return [
        String(row.session_id),
        searchHeaderSchema.parse(
          compactMetadata(
            {
              ...header,
              message_count: Number(header.message_count),
              by_teammate:
                typeof user_id === "string" &&
                user_id !== "" &&
                user_id !== caller.userId,
            },
            ["title", "model", "repo_name", "branch", "agent_type"],
          ),
        ),
      ];
    }),
  );
}
/**
 * The hits of a page and `context` messages either side of each, by `hitKey`. The ordered
 * metadata is materialized once: anchors and neighbours share its stored payload sizes and
 * ordinals instead of scanning twice.
 */
async function readContext(
  client: TraceReadClient,
  hits: readonly FoundRow[],
  context: number,
): Promise<Map<string, Record<string, unknown>[]>> {
  const byAnchor = new Map<string, Record<string, unknown>[]>();
  if (!hits.length) return byAnchor;
  const { rows } = await client.query(
    `WITH ordered AS MATERIALIZED (
      SELECT message_id,session_id,seq,role,kind,author,timestamp,tool_name,tool_use_id,payload_bytes,
        has(arrayZip({anchor_ids:Array(UUID)},{anchor_seqs:Array(UInt32)}),(session_id,seq)) AS is_anchor,
        row_number() OVER(PARTITION BY session_id ORDER BY seq) AS ordinal
      FROM api_ro.message_metadata WHERE session_id IN {ids:Array(UUID)} AND kind!='THINKING' AND (kind!='META' OR is_anchor)
    ), anchors AS (SELECT session_id,seq,ordinal FROM ordered WHERE is_anchor)
    SELECT o.message_id AS message_id,o.session_id AS session_id,o.seq AS seq,o.role AS role,o.kind AS kind,o.author AS author,o.timestamp AS timestamp,o.tool_name AS tool_name,
      o.tool_use_id AS tool_use_id,o.payload_bytes AS payload_bytes,o.ordinal AS ordinal,
      a.seq AS anchor_seq,a.ordinal AS anchor_ordinal
    FROM ordered o JOIN anchors a ON o.session_id=a.session_id
    WHERE o.ordinal+{context:UInt32}>=a.ordinal AND o.ordinal<=a.ordinal+{context:UInt32}
    ORDER BY o.session_id,a.seq,o.ordinal`,
    {
      ids: [...new Set(hits.map((hit) => hit.session_id))],
      anchor_ids: hits.map((hit) => hit.session_id),
      anchor_seqs: hits.map((hit) => hit.seq),
      context,
    },
  );
  for (const row of rows) {
    const anchor = hitKey(String(row.session_id), Number(row.anchor_seq));
    byAnchor.set(anchor, [...(byAnchor.get(anchor) ?? []), row]);
  }
  return byAnchor;
}
/** Excerpts of messages as a page needs them, reading payloads in bounded batches. */
function excerptReader(
  client: TraceReadClient,
  rows: readonly Record<string, unknown>[],
  terms: ReadonlySet<string>,
) {
  const batches = messagePayloadBatches(rows, 2 * 1024 * 1024);
  const excerpts = new Map<unknown, Excerpt>();
  /** Reads the next batch; false when every one has been read. */
  const readBatch = async (): Promise<boolean> => {
    const batch = batches.next();
    if (batch.done) return false;
    const kinds = new Map(batch.value.map((row) => [row.message_id, row.kind]));
    for (const payload of await readMessagePayloads(client, batch.value))
      excerpts.set(
        payload.message_id,
        excerpt(
          messageText({ ...payload, kind: kinds.get(payload.message_id) }),
          terms,
        ),
      );
    return true;
  };
  return {
    excerpts,
    readBatch,
    async ensure(needed: readonly Record<string, unknown>[]): Promise<void> {
      while (needed.some((row) => !excerpts.has(row.message_id)))
        if (!(await readBatch()))
          throw new Error("The published search context is unavailable.");
    },
  };
}
/** The messages a page shows: those around each hit, by `hitKey`, and their excerpts. */
interface PageMessages {
  around: ReadonlyMap<string, Record<string, unknown>[]>;
  reader: ReturnType<typeof excerptReader>;
}
/**
 * The hits of a page with `context` messages either side, and the first batch of their
 * texts: all of them, unless they are long. It runs beside the headers, which take as long.
 */
export async function readMessages(
  client: TraceReadClient,
  hits: readonly FoundRow[],
  context: number,
  terms: ReadonlySet<string>,
): Promise<PageMessages> {
  const around = await readContext(client, hits, context);
  const reader = excerptReader(client, [...around.values()].flat(), terms);
  await reader.readBatch();
  return { around, reader };
}
interface SearchPage {
  /** The page's rows as they were found, best first, and one more when others follow. */
  hits: readonly FoundRow[];
  limit: number;
  context: number;
  headers: ReadonlyMap<string, SearchHeader>;
  messages: PageMessages;
  /** The cursor that continues after a row. */
  cursorAfter(hit: FoundRow): string;
}
/** The messages around a page's hits, cut to what one result may carry. */
export async function readBlocks(
  page: SearchPage,
  output: Pick<SearchOutput, "total" | "partial" | "next">,
): Promise<{ output: SearchOutput; rows: Record<string, unknown>[] }> {
  const hits = page.hits.slice(0, page.limit);
  const { around, reader } = page.messages;
  const windows: Window[] = [];
  let blocks: SearchBlock[] = [];
  let consumed: FoundRow | null = null;
  let truncated = false;
  for (const hit of hits) {
    const rows = around.get(hitKey(hit.session_id, hit.seq)) ?? [];
    if (!rows.length || !page.headers.has(hit.session_id)) continue;
    await reader.ensure(rows);
    const ordinal = Number(rows[0]?.anchor_ordinal);
    windows.push({
      hit,
      first: Math.max(1, ordinal - page.context),
      last: ordinal + page.context,
      rows,
    });
    const candidate = groupWindows(windows).flatMap((group) => {
      const first = group[0]?.hit;
      const header = first && page.headers.get(first.session_id);
      return header
        ? [blockFor(group, { ...header, hits: first.hits }, reader.excerpts)]
        : [];
    });
    if (
      !fitsToolBudget(
        {
          blocks: candidate,
          cursor: page.cursorAfter(hit),
          truncated_response: false,
          ...output,
        },
        formatSearch,
      )
    ) {
      windows.pop();
      truncated = true;
      break;
    }
    blocks = candidate;
    consumed = hit;
  }
  const more = truncated || page.hits.length > page.limit;
  if (more && !consumed)
    throw new ServiceError(
      413,
      "SEARCH_BLOCK_TOO_LARGE",
      "The session metadata exceeds the response limit. Use SQL to select the fields you need.",
    );
  return {
    output: searchOutputSchema.parse({
      blocks,
      // An unfinished search has no place to go on from.
      cursor:
        more && consumed && output.partial === null
          ? page.cursorAfter(consumed)
          : null,
      truncated_response: truncated,
      ...output,
    }),
    rows: windows.flatMap((window) =>
      window.rows.filter((row) => Number(row.seq) === window.hit.seq),
    ),
  };
}
const authorSchema = messageAuthorSchema.nullable();
/** Who wrote the user turns among a page's hits, by `hitKey`: as recorded, else guessed. */
export async function hitAuthors(
  client: TraceReadClient,
  caller: CallerContext,
  rows: readonly Record<string, unknown>[],
): Promise<Map<string, MessageAuthor>> {
  const turns = rows
    .filter((row) => row.role === "USER" && row.kind === "TEXT")
    .map((row) => ({
      message_id: String(row.message_id),
      session_id: String(row.session_id),
      seq: Number(row.seq),
      author: authorSchema.parse(row.author),
    }));
  const guessed = await guessedAuthorsAcross(
    client,
    caller,
    turns.filter((turn) => turn.author === null),
  );
  return new Map(
    turns.flatMap((turn) => {
      const author = turn.author ?? guessed.get(turn.message_id);
      return author
        ? [[hitKey(turn.session_id, turn.seq), author] as const]
        : [];
    }),
  );
}
