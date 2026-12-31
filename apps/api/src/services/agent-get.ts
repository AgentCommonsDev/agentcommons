import {
  agentGetInputSchema,
  agentGetOutputSchema,
  defaultMessageKinds,
  jsonByteLength,
  messageAuthorSchema,
  messageKindSchema,
  messageRoleSchema,
  parseSessionReference,
  responseBytes,
  utcDateTimeSchema,
  utf8Slice,
  type AgentGetInput,
  type AgentGetMessage,
  type AgentGetOutput,
  type CallerContext,
  type ContentCursor,
  type MessageKind,
} from "@agentcommons/core";
import {
  agentGetMessage,
  agentGetNote,
  agentGetSession,
  messageLink,
} from "@agentcommons/core/format";
import type { TraceReadClient } from "@agentcommons/traces";
import { z } from "zod";
import { guessedAuthors } from "../repositories/authors.js";
import {
  characterCount,
  messagePayloadBatches,
  messageText,
  readMessagePayloads,
  readMessagePreviews,
} from "../repositories/message-payload.js";
import {
  namedSession,
  sessionNotFound,
  sessionPageById,
  sessionSummary,
  visibleSession,
  type NamedSession,
} from "../repositories/read-model.js";
import { ServiceError } from "./context.js";
import { compactMetadata, wireRow } from "./read-budget.js";

/** The most messages one page considers; the byte budget usually ends it sooner. */
const PAGE_MESSAGES = 300;
/**
 * The most USER text messages one PERSON read considers before it hands back `next`. Their
 * ids fit the form field ClickHouse takes a query parameter in (128 KB, some 3,400 ids).
 */
const USER_MESSAGES = 2_000;
/** What a long message keeps when the messages of a page do not all fit whole. */
const CUT_BYTES = responseBytes.read / 4;
/** How many left-out messages a PERSON page lists by seq. */
const HIDDEN_LISTED = 50;
/** Room kept for the note, the hidden list, `next` and the field names around them. */
const FRAME_BYTES = 1536;

const rowSchema = z.object({
  message_id: z.uuid(),
  session_id: z.uuid(),
  seq: z.coerce.number(),
  role: messageRoleSchema,
  kind: messageKindSchema,
  author: messageAuthorSchema.nullable(),
  tool_name: z.string().nullable(),
  tool_use_id: z.string().nullable(),
  timestamp: utcDateTimeSchema.nullable(),
  payload_bytes: z.coerce.number(),
});
type Row = z.infer<typeof rowSchema>;
const ROW_COLUMNS = Object.keys(rowSchema.shape).join(",");
const summarySchema = z.object({
  session_id: z.uuid(),
  title: z.string().nullable(),
  user_email: z.string(),
  branch: z.string().nullable(),
  started_at: utcDateTimeSchema,
  last_activity_at: utcDateTimeSchema,
  message_count: z.coerce.number(),
  child_count: z.coerce.number(),
});

const invalidCursor = (message: string) =>
  new ServiceError(400, "INVALID_CURSOR", message);

/**
 * The message rows of one session that pass the filters, without their text, in seq order,
 * and where the ones `last` chose end, which can be past `limit`.
 */
async function selectRows(
  client: TraceReadClient,
  sessionId: string,
  filter: {
    from: number;
    to: number | null;
    seqs: readonly number[] | null;
    role: "USER" | "ASSISTANT" | null;
    kinds: readonly MessageKind[];
    /** Keep only this many of the newest rows. */
    last: number | null;
    limit: number;
  },
): Promise<{ rows: Row[]; end: number | null }> {
  const matching = `SELECT ${ROW_COLUMNS} FROM api_ro.message_metadata WHERE session_id={id:UUID} AND seq>={from:UInt32}${filter.to === null ? "" : " AND seq<={to:UInt32}"}${filter.seqs ? " AND seq IN {seqs:Array(UInt32)}" : ""}${filter.role ? " AND role={role:String}" : ""} AND kind IN {kinds:Array(String)}`;
  const chosen =
    filter.last === null
      ? matching
      : `SELECT *,max(seq) OVER () AS last_seq FROM (${matching} ORDER BY seq DESC LIMIT {last:UInt32})`;
  const result = await client.query(
    `${chosen} ORDER BY seq LIMIT {limit:UInt32}`,
    {
      id: sessionId,
      from: filter.from,
      kinds: [...filter.kinds],
      limit: filter.limit,
      ...(filter.to === null ? {} : { to: filter.to }),
      ...(filter.seqs ? { seqs: [...filter.seqs] } : {}),
      ...(filter.role ? { role: filter.role } : {}),
      ...(filter.last === null ? {} : { last: filter.last }),
    },
  );
  const [first] = result.rows;
  return {
    rows: result.rows.map((row) => rowSchema.parse(wireRow(row))),
    end: filter.last === null || !first ? null : Number(first.last_seq),
  };
}
/**
 * The rows with an author on every USER text message. A session the projection has not
 * rebuilt stores none (ADR 0114), so its messages are judged by how their text starts.
 */
async function withAuthors(
  client: TraceReadClient,
  session: NamedSession,
  rows: readonly Row[],
): Promise<{ rows: Row[]; guessed: boolean }> {
  const unlabelled = rows.filter(
    (row) => row.author === null && row.role === "USER" && row.kind === "TEXT",
  );
  if (!unlabelled.length) return { rows: [...rows], guessed: false };
  const authors = await guessedAuthors(
    client,
    unlabelled,
    new Map([[session.id, session.parentRelation]]),
  );
  return {
    guessed: true,
    rows: rows.map((row) => ({
      ...row,
      author: row.author ?? authors.get(row.message_id) ?? null,
    })),
  };
}

/** The messages a call selects, from the position its page starts at. */
interface Selection {
  /** At most one page's messages and the one after them, or every match of a PERSON read. */
  rows: Row[];
  /** USER text messages role PERSON left out, in seq order. */
  hidden: number[];
  guessed: boolean;
  /** Where to go on when the read stopped before the end of the range. */
  resume: number | null;
  /** The last seq `last` chose from, so later pages take no message written since. */
  end: number | null;
  /** Set when a PERSON read with `last` gave up after this many user messages. */
  searched: number | null;
}
async function selectMessages(
  client: TraceReadClient,
  session: NamedSession,
  request: AgentGetInput,
  from: number,
): Promise<Selection> {
  // A cursor continues what `last` chose, so the choice is not made again.
  const last = request.cursor ? null : (request.last ?? null);
  const range = {
    from,
    to: request.cursor?.to ?? request.to ?? null,
    seqs: request.seqs ?? null,
  };
  if (request.role === "PERSON")
    return selectPersonMessages(client, session, { ...range, last });
  const kinds: readonly MessageKind[] =
    request.kinds ??
    (request.role
      ? ["TEXT"]
      : request.seqs
        ? messageKindSchema.options
        : defaultMessageKinds.json);
  const { rows, end } = await selectRows(client, session.id, {
    ...range,
    role: request.role ?? null,
    kinds,
    last,
    limit: PAGE_MESSAGES + 1,
  });
  return {
    ...(await withAuthors(client, session, rows)),
    hidden: [],
    end,
    resume: null,
    searched: null,
  };
}
/**
 * What a person typed. The page names the messages it leaves out and an unlabelled session
 * is judged by its text, so SQL narrows to the USER text rows and the author is read here.
 */
async function selectPersonMessages(
  client: TraceReadClient,
  session: NamedSession,
  range: {
    from: number;
    to: number | null;
    seqs: null | readonly number[];
    last: number | null;
  },
): Promise<Selection> {
  const { from, last } = range;
  const { rows: found, end } = await selectRows(client, session.id, {
    ...range,
    role: "USER",
    kinds: ["TEXT"],
    last: last === null ? null : USER_MESSAGES + 1,
    limit: USER_MESSAGES + 1,
  });
  const over = found.length > USER_MESSAGES;
  const considered = !over
    ? found
    : last === null
      ? found.slice(0, USER_MESSAGES)
      : found.slice(1);
  const labelled = await withAuthors(client, session, considered);
  const typed = labelled.rows.filter((row) => row.author === "PERSON");
  const rows = last === null ? typed : typed.slice(-last);
  const first = last === null ? from : (rows[0]?.seq ?? from);
  return {
    rows,
    hidden: labelled.rows
      .filter((row) => row.author !== "PERSON" && row.seq >= first)
      .map((row) => row.seq),
    guessed: labelled.guessed,
    end,
    resume: over && last === null ? (found[USER_MESSAGES]?.seq ?? null) : null,
    searched:
      over && last !== null && rows.length < last ? USER_MESSAGES : null,
  };
}

/** What a message takes of a page, with the comma after it. */
const listedBytes = (message: AgentGetMessage) => jsonByteLength(message) + 1;
/** The messages of one page as they fill its byte budget. */
class Page {
  readonly messages: AgentGetMessage[] = [];
  constructor(private room: number) {}
  /** Adds the message when it fits whole. */
  add(message: AgentGetMessage): boolean {
    const bytes = listedBytes(message);
    if (bytes > this.room) return false;
    this.messages.push(message);
    this.room -= bytes;
    return true;
  }
  /** Adds as much of a text as fits and returns the byte it stopped at. */
  addStart(
    text: string,
    offset: number,
    message: (content: string) => AgentGetMessage,
  ): number {
    let size = this.room;
    while (size > 0) {
      const slice = utf8Slice(text, offset, size);
      const candidate = message(slice.content);
      if (slice.content && this.add(candidate))
        return slice.nextOffset ?? Buffer.byteLength(text);
      // JSON escapes some characters, so shrink by how far this try was over.
      size = Math.min(
        size - 1,
        Math.floor((size * this.room) / (jsonByteLength(candidate) + 1)),
      );
    }
    throw new Error("A message does not fit an empty page.");
  }
}
interface Filled {
  /** Where the next page starts; null when these messages are all shown. */
  next: ContentCursor | null;
  /** A message was cut so that the ones after it fit. */
  cut: boolean;
}
/** The first characters of each message, as many messages as fit. */
async function fillPreviews(
  client: TraceReadClient,
  page: Page,
  rows: readonly Row[],
  characters: number,
  message: MessageOf,
): Promise<Filled> {
  // Each preview costs at least its characters, so rows past the page's bytes are not read.
  let bytes = 0;
  const near = rows.slice(0, PAGE_MESSAGES).filter((row) => {
    const reached = bytes <= responseBytes.read;
    bytes += Math.min(row.payload_bytes, characters);
    return reached;
  });
  const previews = await readMessagePreviews(client, near, characters);
  for (const row of near) {
    const preview = previews.get(row.message_id);
    if (!preview) throw new Error("The message preview is unavailable.");
    if (!page.add(message(row, preview.content, preview.length)))
      return { next: { seq: row.seq, offset: 0 }, cut: false };
  }
  return { next: startOf(rows[near.length]), cut: false };
}
type MessageOf = (
  row: Row,
  content: string,
  length: number | null,
) => AgentGetMessage;
const startOf = (row: Row | undefined): ContentCursor | null =>
  row ? { seq: row.seq, offset: 0 } : null;
/**
 * The text of each message and how many characters it has: the start of those in `cut`,
 * which the store cuts, and the whole of the others.
 */
async function readTexts(
  client: TraceReadClient,
  rows: readonly Row[],
  cut: (row: Row) => boolean,
): Promise<Map<string, { text: string; length: () => number }>> {
  const [previews, payloads] = await Promise.all([
    // One character more than is shown tells a message that long from a longer one.
    readMessagePreviews(client, rows.filter(cut), CUT_BYTES + 1),
    readMessagePayloads(
      client,
      rows.filter((row) => !cut(row)),
    ),
  ]);
  const kinds = new Map(rows.map((row) => [row.message_id, row.kind]));
  return new Map([
    ...[...previews].map(
      ([id, preview]) =>
        [id, { text: preview.content, length: () => preview.length }] as const,
    ),
    ...payloads.map((payload) => {
      const id = String(payload.message_id);
      const text = messageText({ ...payload, kind: kinds.get(id) });
      return [id, { text, length: () => characterCount(text) }] as const;
    }),
  ]);
}
/**
 * Whole messages (ADR 0118). When the messages do not all fit, one over `CUT_BYTES` is cut
 * to that so the ones after it are seen, unless the call named its messages, is reading on
 * inside this one, or has nothing after it. A message that does not fit in what is left of
 * the page starts the next one; one longer than a page is split, and `next` goes on in it.
 */
async function fillMessages(
  client: TraceReadClient,
  page: Page,
  rows: readonly Row[],
  options: { offset: number; named: boolean; room: number },
  message: MessageOf,
): Promise<Filled> {
  // JSON escapes some characters, so messages that fit by their bytes may still not fit.
  let fits =
    rows.length <= PAGE_MESSAGES &&
    rows.reduce((bytes, row) => bytes + row.payload_bytes, 0) <= options.room;
  const mayCut = (row: Row) =>
    !options.named &&
    !fits &&
    row !== rows.at(-1) &&
    !(options.offset > 0 && row === rows[0]);
  const batch = messagePayloadBatches(
    rows.slice(0, PAGE_MESSAGES),
    responseBytes.read,
    (row) => Math.min(row.payload_bytes, mayCut(row) ? CUT_BYTES : Infinity),
  ).next();
  const near = batch.value ?? [];
  const texts = await readTexts(
    client,
    near,
    (row) => mayCut(row) && row.payload_bytes > CUT_BYTES,
  );
  const parts = near.map((row) => {
    const read = texts.get(row.message_id);
    if (!read) throw new Error("The published message payload is unavailable.");
    const offset = row === rows[0] ? options.offset : 0;
    return { row, read, offset, rest: remainder(read.text, offset) };
  });
  fits &&=
    parts.reduce(
      (bytes, { row, read, offset, rest }) =>
        bytes +
        listedBytes(message(row, rest, offset > 0 ? read.length() : null)),
      0,
    ) <= options.room;
  let cut = false;
  for (const { row, read, offset, rest } of parts) {
    const shorten = mayCut(row) && Buffer.byteLength(rest) > CUT_BYTES;
    const content = shorten ? utf8Slice(rest, 0, CUT_BYTES).content : rest;
    const length = shorten || offset > 0 ? read.length() : null;
    if (page.add(message(row, content, length))) {
      cut ||= shorten;
      continue;
    }
    if (page.messages.length) return { next: { seq: row.seq, offset }, cut };
    const total = read.length();
    const end = page.addStart(read.text, offset, (part) =>
      message(row, part, total),
    );
    return { next: { seq: row.seq, offset: end }, cut };
  }
  return { next: startOf(rows[near.length]), cut };
}
/** The text from a cursor's byte on. */
function remainder(text: string, offset: number): string {
  if (offset === 0) return text;
  try {
    return utf8Slice(text, offset, Buffer.byteLength(text)).content;
  } catch {
    throw invalidCursor(
      "The cursor must fall on a UTF-8 character boundary within this message.",
    );
  }
}

/** The session a first page opens with, and every field of it when the call asks. */
async function sessionFields(
  client: TraceReadClient,
  caller: CallerContext,
  sessionId: string,
  details: boolean,
): Promise<Pick<AgentGetOutput, "session" | "details">> {
  const found = details
    ? (await sessionPageById(client, caller, [sessionId]))[0]
    : { row: await sessionSummary(client, sessionId), header: null };
  if (!found) throw sessionNotFound();
  const summary = summarySchema.parse(
    compactMetadata(wireRow(found.row), ["title", "branch"]),
  );
  return {
    session: agentGetSession(summary),
    ...(found.header ? { details: found.header } : {}),
  };
}
/** Where a page starts: its cursor, the range, or the message a link points at. */
function startSeq(request: AgentGetInput, linked: number | undefined): number {
  if (request.cursor) return request.cursor.seq;
  if (request.from !== undefined) return request.from;
  return request.to === undefined && !request.seqs ? (linked ?? 0) : 0;
}

/** One page of the `get` tool (§7.3, ADR 0118), read under the caller's fence. */
export async function readAgentPage(
  client: TraceReadClient,
  caller: CallerContext,
  input: z.input<typeof agentGetInputSchema>,
  publicUrl: string,
): Promise<{ sessionId: string; output: AgentGetOutput }> {
  const request = agentGetInputSchema.parse(input);
  const reference = parseSessionReference(request.session_id);
  if (!reference) throw sessionNotFound();
  const session = await namedSession(client.control, caller, reference);
  const cursor = request.cursor ?? null;
  // A later page shows no session fields, so it only checks that the caller may read on.
  const [opening, selection] = await Promise.all([
    cursor
      ? visibleSession(client, session.id).then(() => ({}))
      : sessionFields(client, caller, session.id, request.details === true),
    selectMessages(client, session, request, startSeq(request, reference.seq)),
  ]);
  const { rows } = selection;
  const offset = cursor?.offset ?? 0;
  if (offset > 0 && rows[0]?.seq !== cursor?.seq)
    throw invalidCursor("The cursor does not name a message of this read.");
  const link = messageLink(publicUrl, session.id);
  const room =
    responseBytes.read - FRAME_BYTES - jsonByteLength({ ...opening, link });
  const page = new Page(room);
  const message: MessageOf = (row, content, length) =>
    agentGetMessage(
      {
        ...compactRow(row),
        content,
        length,
      },
      { roleNamed: request.role !== undefined },
    );
  const { next, cut } =
    request.preview_chars === undefined
      ? await fillMessages(
          client,
          page,
          rows,
          { offset, named: request.seqs !== undefined, room },
          message,
        )
      : await fillPreviews(client, page, rows, request.preview_chars, message);
  const following: ContentCursor | null =
    next ??
    (selection.resume === null ? null : { seq: selection.resume, offset: 0 });
  const end = cursor?.to ?? selection.end;
  const hidden = selection.hidden.filter(
    (seq) => following === null || seq < following.seq,
  );
  const shown = new Set(rows.map((row) => row.seq));
  const note = agentGetNote({
    firstPage: cursor === null,
    listed: page.messages.length,
    more: following !== null,
    hidden: hidden.length,
    guessed: selection.guessed,
    cut,
    missing: cursor
      ? []
      : [...new Set(request.seqs ?? [])].filter((seq) => !shown.has(seq)),
    searched: selection.searched,
  });
  return {
    sessionId: session.id,
    output: agentGetOutputSchema.parse({
      ...opening,
      ...(note === null ? {} : { note }),
      ...(hidden.length ? { hidden: hidden.slice(0, HIDDEN_LISTED) } : {}),
      ...(hidden.length > HIDDEN_LISTED ? { hidden_count: hidden.length } : {}),
      link,
      messages: page.messages,
      ...(following === null
        ? {}
        : { next: end === null ? following : { ...following, to: end } }),
    }),
  };
}
/** The row with its tool fields bounded like every other metadata string. */
function compactRow(row: Row): Row {
  return rowSchema.parse(compactMetadata(row, ["tool_name", "tool_use_id"]));
}
