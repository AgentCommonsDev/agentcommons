import { z } from "zod";
import {
  automationSchema,
  byteBoundedString,
  catalogDescription,
  decimalIntegerSchema,
  emailSchema,
  harnessSchema,
  identityIdSchema,
  messageKindSchema,
  messageRoleSchema,
  messageAuthorSchema,
  type MessageKind,
  nonnegativeIntegerSchema,
  nullableTextSchema,
  parentRelationSchema,
  responseBytes,
  responseFormatSchema,
  sessionIdSchema,
  sessionStatusSchema,
  truncatedFieldsSchema,
  utcDateTimeSchema,
  visibilitySchema,
} from "./common.js";

const session = (column: string) => catalogDescription("sessions", column);
const message = (column: string) => catalogDescription("messages", column);

export const contentCursorSchema = z
  .strictObject({
    seq: nonnegativeIntegerSchema.describe(
      "Message position (seq) to continue from",
    ),
    offset: nonnegativeIntegerSchema.describe(
      "Byte offset inside that message's content",
    ),
  })
  .describe("Position inside a session's messages for continuing a read");
/** The message range of one read; the refinement keeps the bounds and cursor consistent. */
const rangeSchema = z
  .strictObject({
    from: nonnegativeIntegerSchema
      .optional()
      .describe("First message seq to return (inclusive)"),
    to: nonnegativeIntegerSchema
      .optional()
      .describe("Last message seq to return (inclusive)"),
    cursor: contentCursorSchema
      .nullable()
      .optional()
      .describe("The next value of a previous page; omit to start at from"),
  })
  .superRefine((input, context) => {
    if (
      input.from !== undefined &&
      input.to !== undefined &&
      input.to < input.from
    )
      context.addIssue({
        code: "custom",
        path: ["to"],
        message: "The ending sequence must be at least the starting sequence.",
      });
    if (
      input.cursor !== undefined &&
      input.cursor !== null &&
      ((input.from !== undefined && input.cursor.seq < input.from) ||
        (input.to !== undefined && input.cursor.seq > input.to))
    )
      context.addIssue({
        code: "custom",
        path: ["cursor"],
        message: "The cursor must be within the requested sequence range.",
      });
  });
/**
 * Share of the page one message's `content` may take: a quarter (8 KB at the 32 KB agent
 * page, 64 KB at the 256 KB dashboard page), so a tool result reads whole far more often
 * than at the old eighth while a page still holds several messages. Harness housekeeping
 * records (META: tool listings, skill listings, reminders) get a preview of one
 * thirty-second (1 KB) when a caller asks for them at all.
 */
const sliceShare: Record<"default" | "META", number> = {
  default: 1 / 4,
  META: 1 / 32,
};
/**
 * The byte budget of one `get` page (§7.3): the 32 KB agent default, or up to the 256 KB
 * REST page cap for a reader that pages a whole transcript, such as the dashboard. Each
 * message slice within a page is bounded by `contentSliceBytes`.
 */
export const pageBytesSchema = z
  .number()
  .int()
  .min(responseBytes.read)
  .max(responseBytes.page)
  .default(responseBytes.read)
  .describe(
    `Response budget of one page in bytes, ${String(responseBytes.read)} to ${String(responseBytes.page)}; each message slice is bounded to 1/${String(1 / sliceShare.default)} of it`,
  );
/** The longest `content` slice one page carries for a message of `kind` under `pageBytes`. */
export const contentSliceBytes = (pageBytes: number, kind?: MessageKind) =>
  pageBytes * (kind === "META" ? sliceShare.META : sliceShare.default);
/**
 * The message kinds a read returns when the caller names none. Agent and JSON readers get
 * the conversation (META housekeeping records are left out; they were 94% of the bytes an
 * agent paged through in production); a CSV export is a file, so it carries every kind.
 */
export const defaultMessageKinds: Record<
  z.infer<typeof responseFormatSchema>,
  readonly MessageKind[]
> = {
  json: messageKindSchema.options.filter((kind) => kind !== "META"),
  csv: messageKindSchema.options,
};
export const messageKindsSchema = z
  .array(messageKindSchema)
  .min(1)
  .optional()
  .describe(
    "Message kinds to return, in seq order. Left out: META, the harness's housekeeping records (tool listings, skill listings, reminders); list it to read them. Default TEXT, THINKING, TOOL_USE, TOOL_RESULT",
  );
/**
 * Whether a page computes the session header. The header is the expensive part of a read
 * (§7.3); a reader that already holds it, such as the dashboard on its later pages, passes
 * false and gets `header: null` with the messages. Visibility is checked either way.
 */
export const includeHeaderSchema = z
  .boolean()
  .default(true)
  .describe(
    "Compute and return the session header; false answers header: null for a reader that already holds it, so a later page costs only its messages",
  );
/** The REST query of `GET /sessions/:id`: the seq range, the message kinds, the page budget, the header switch, and `csv` for the whole range as one file. */
export const getQuerySchema = rangeSchema.safeExtend({
  kinds: messageKindsSchema,
  format: responseFormatSchema,
  page_bytes: pageBytesSchema,
  header: includeHeaderSchema,
});
/** Every REST `get` call: the query and the session its path names. */
export const getInputSchema = getQuerySchema.safeExtend({
  session_id: sessionIdSchema.describe(
    "Session to read, from a search result or the sessions view",
  ),
});
export const sessionRefSchema = z.strictObject({
  session_id: sessionIdSchema.describe("Related session; pass to get"),
  title: nullableTextSchema.describe(session("title")),
  parent_relation: parentRelationSchema
    .nullable()
    .describe(session("parent_relation")),
  /** Projected identity of the parent's tool call that spawned the child, when the harness records it. */
  parent_tool_use_id: nullableTextSchema.describe(
    session("parent_tool_use_id"),
  ),
  agent_type: nullableTextSchema.describe(session("agent_type")),
});
export const sessionHeaderSchema = z.strictObject({
  session_id: sessionIdSchema.describe(session("session_id")),
  organization_id: identityIdSchema.describe(session("organization_id")),
  title: nullableTextSchema.describe(session("title")),
  harness: harnessSchema.describe(session("harness")),
  harness_version: nullableTextSchema.describe(session("harness_version")),
  entrypoint: nullableTextSchema.describe(session("entrypoint")),
  model: nullableTextSchema.describe(session("model")),
  models_used: z.array(z.string()).describe(session("models_used")),
  user_email: emailSchema.describe(session("user_email")),
  by_teammate: z
    .boolean()
    .default(false)
    .describe(
      "true when this session's author is another member of your organization",
    ),
  installation_hostname: z.string().describe(session("installation_hostname")),
  installation_id: sessionIdSchema.describe(session("installation_id")),
  repo_name: nullableTextSchema.describe(session("repo_name")),
  repo_url: nullableTextSchema.describe(session("repo_url")),
  branch: nullableTextSchema.describe(session("branch")),
  observed_branches: z.array(z.string()).describe(session("observed_branches")),
  cwd_relative: nullableTextSchema.describe(session("cwd_relative")),
  start_commit: nullableTextSchema.describe(session("start_commit")),
  end_commit: nullableTextSchema.describe(session("end_commit")),
  started_at: utcDateTimeSchema.describe(session("started_at")),
  ended_at: utcDateTimeSchema.nullable().describe(session("ended_at")),
  status: sessionStatusSchema.describe(session("status")),
  visibility: visibilitySchema.describe(session("visibility")),
  /** Set when an admin purged the content; only admins can still see the skeleton. */
  purged_at: utcDateTimeSchema.nullable().describe(session("purged_at")),
  end_reason: nullableTextSchema.describe(session("end_reason")),
  message_count: nonnegativeIntegerSchema.describe(session("message_count")),
  tool_call_count: nonnegativeIntegerSchema.describe(
    session("tool_call_count"),
  ),
  input_tokens: decimalIntegerSchema
    .nullable()
    .describe(session("input_tokens")),
  output_tokens: decimalIntegerSchema
    .nullable()
    .describe(session("output_tokens")),
  tools_used: z.array(z.string()).describe(session("tools_used")),
  file_count: nonnegativeIntegerSchema.describe(session("file_count")),
  observed_commit_count: nonnegativeIntegerSchema.describe(
    session("observed_commit_count"),
  ),
  observed_branch_count: nonnegativeIntegerSchema.describe(
    session("observed_branch_count"),
  ),
  reuse_count: nonnegativeIntegerSchema.describe(session("reuse_count")),
  agentcommons_search_calls: nonnegativeIntegerSchema.describe(
    session("agentcommons_search_calls"),
  ),
  reuses_made: nonnegativeIntegerSchema.describe(session("reuses_made")),
  agent_type: nullableTextSchema.describe(session("agent_type")),
  automation: automationSchema.nullable().describe(session("automation")),
  parent_session_id: sessionIdSchema
    .nullable()
    .describe(session("parent_session_id")),
  parent_relation: parentRelationSchema
    .nullable()
    .describe(session("parent_relation")),
  /** Matches the parent's `tool_use_id` message field; null when no harness evidence names the call. */
  parent_tool_use_id: nullableTextSchema.describe(
    session("parent_tool_use_id"),
  ),
  parent: sessionRefSchema
    .nullable()
    .describe("Parent session when visible; null for a root session"),
  children: z
    .array(sessionRefSchema)
    .describe(
      "Up to 10 direct child sessions: subagents, forks and spawned runs",
    ),
  child_count: nonnegativeIntegerSchema.describe(session("child_count")),
  children_truncated: z
    .boolean()
    .describe("True when more children exist than are listed"),
  truncated_fields: truncatedFieldsSchema,
  root_session_id: sessionIdSchema.describe(
    "Top of this session's parent chain; equals session_id for a root session",
  ),
});
export const messageSchema = z.strictObject({
  message_id: sessionIdSchema.describe(message("message_id")),
  session_id: sessionIdSchema.describe(message("session_id")),
  raw_record_id: sessionIdSchema.nullable().describe(message("raw_record_id")),
  ingest_batch_id: sessionIdSchema
    .nullable()
    .describe(message("ingest_batch_id")),
  seq: nonnegativeIntegerSchema.describe(
    `${message("seq")}; counts every kind, so a read that leaves META out shows gaps`,
  ),
  role: messageRoleSchema.describe(message("role")),
  kind: messageKindSchema.describe(message("kind")),
  content: byteBoundedString(contentSliceBytes(responseBytes.page)).describe(
    message("content"),
  ),
  content_cursor: contentCursorSchema
    .nullable()
    .describe(
      "Set when this message's content is bounded here; to read the rest, call get with from and to set to this seq and cursor set to this value",
    ),
  tool_name: nullableTextSchema.describe(message("tool_name")),
  tool_use_id: nullableTextSchema.describe(message("tool_use_id")),
  model: nullableTextSchema.describe(message("model")),
  timestamp: utcDateTimeSchema.nullable().describe(message("timestamp")),
  received_at: utcDateTimeSchema.describe(message("received_at")),
  input_tokens: decimalIntegerSchema
    .nullable()
    .describe(message("input_tokens")),
  output_tokens: decimalIntegerSchema
    .nullable()
    .describe(message("output_tokens")),
  agent_id: nullableTextSchema.describe(message("agent_id")),
  truncated_fields: truncatedFieldsSchema,
});
/**
 * One message as a row of the CSV export: every `get` message field but the paging
 * cursor, in the same order, with the whole content once its page slices are rejoined.
 */
export const messageRowSchema = messageSchema
  .omit({ content_cursor: true })
  .extend({ content: z.string().describe(message("content")) });
export const getOutputSchema = z.strictObject({
  header: sessionHeaderSchema
    .nullable()
    .describe(
      "Who ran the session, where and when, with message, tool, token, file and reuse counts and related sessions; null when the REST caller asked for messages only (header=false)",
    ),
  messages: z
    .array(messageSchema)
    .describe("Messages in seq order within the requested range"),
  next: contentCursorSchema
    .nullable()
    .describe(
      "Cursor for the following page: the next message, or the rest of the last message when the range ends inside it; null when the range is complete",
    ),
});
export type ContentCursor = z.infer<typeof contentCursorSchema>;
export type GetOutput = z.infer<typeof getOutputSchema>;
export type SessionHeader = z.infer<typeof sessionHeaderSchema>;
export type Message = z.infer<typeof messageSchema>;
export type MessageRow = z.infer<typeof messageRowSchema>;

export const sessionEventSchema = z.strictObject({
  session_id: sessionIdSchema,
  status: sessionStatusSchema,
  message_count: nonnegativeIntegerSchema,
  last_received_at: utcDateTimeSchema,
});

/** The `session` a `get` call names: a full id, or the start of one, and where a link points. */
export type SessionReference =
  { id: string; seq?: number } | { prefix: string; seq?: undefined };
/** The start of a session id that is enough to name it: its first two groups. */
const sessionIdPrefix = /^[0-9a-f]{8}-[0-9a-f]{4}$/i;
/** The longest transcript position the store holds (UInt32). */
const MAX_SEQ = 4_294_967_295;
/** The session and message a dashboard address names; `?child=` is a run inside the page's session. */
function linkReference(text: string): SessionReference | null {
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  const page = /^\/app\/sessions\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  const id = sessionIdSchema.safeParse(url.searchParams.get("child") ?? page);
  if (!id.success) return null;
  const seq = /^#\d+$/.test(url.hash) ? Number(url.hash.slice(1)) : undefined;
  return seq === undefined || seq > MAX_SEQ
    ? { id: id.data }
    : { id: id.data, seq };
}
/** What a `session_id` argument names, or null when it is none of the accepted forms. */
export function parseSessionReference(text: string): SessionReference | null {
  const value = text.trim();
  if (sessionIdPrefix.test(value)) return { prefix: value.toLowerCase() };
  const id = sessionIdSchema.safeParse(value);
  return id.success ? { id: id.data } : linkReference(value);
}
const messageSeqSchema = z.number().int().min(0).max(MAX_SEQ);
/** Where the next page of the tool's read starts, and ends when `last` chose the messages. */
const agentGetCursorSchema = contentCursorSchema.extend({
  seq: messageSeqSchema,
  to: messageSeqSchema.optional().describe("Where a read with last ends"),
});
/** The longest preview: past a quarter page a reader wants the message, not its start. */
const PREVIEW_CHARS = 4000;
/** The most messages one call names by `seq`. */
const NAMED_MESSAGES = 100;
/** Fields that choose or shorten messages, which a call that names its messages leaves out. */
const selectors = [
  "from",
  "to",
  "role",
  "kinds",
  "last",
  "preview_chars",
] as const;
/**
 * The `get` tool input (§7.3, ADR 0118). Messages are chosen by range and filters, or named
 * by `seqs`; the refinement refuses a call that mixes the two or contradicts itself.
 */
export const agentGetInputSchema = z
  .strictObject({
    session_id: z
      .string()
      .refine((value) => parseSessionReference(value) !== null, {
        error:
          "Use a full session_id, its first 13 characters, or a dashboard link to a session.",
      })
      .describe(
        "Full id, its first 13 characters, or a dashboard link; a link's #seq is where reading starts",
      ),
    role: z
      .enum(["PERSON", "USER", "ASSISTANT"])
      .optional()
      .describe(
        "One role, TEXT only unless kinds is set. PERSON: only what someone typed, without the notifications, reminders and agent prompts USER also holds",
      ),
    kinds: z
      .array(messageKindSchema)
      .min(1)
      .optional()
      .describe(
        "Default TEXT, THINKING, TOOL_USE, TOOL_RESULT, or TEXT with role. META is harness housekeeping",
      ),
    from: messageSeqSchema.optional().describe("First seq"),
    to: messageSeqSchema.optional().describe("Last seq, inclusive"),
    last: z
      .number()
      .int()
      .min(1)
      .max(MAX_SEQ)
      .optional()
      .describe("Only the last N messages, after the other filters"),
    preview_chars: z
      .number()
      .int()
      .min(1)
      .max(PREVIEW_CHARS)
      .optional()
      .describe("First N characters of each message, with its full length"),
    seqs: z
      .array(messageSeqSchema)
      .min(1)
      .max(NAMED_MESSAGES)
      .optional()
      .describe("These messages, whole; use instead of a range and filters"),
    details: z
      .boolean()
      .optional()
      .describe(
        "Also send every session field: harness, model, repository, commits, tools_used, counts, parent and children",
      ),
    cursor: agentGetCursorSchema
      .nullable()
      .optional()
      .describe("next of the previous page; repeat the other arguments"),
  })
  .superRefine((input, context) => {
    const refuse = (path: string, message: string) => {
      context.addIssue({ code: "custom", path: [path], message });
    };
    const mixed = selectors.filter((field) => input[field] !== undefined);
    if (input.seqs && mixed.length)
      refuse(
        "seqs",
        `seqs names the messages and returns them whole. Leave out ${mixed.join(", ")}, or leave out seqs.`,
      );
    if (
      input.from !== undefined &&
      input.to !== undefined &&
      input.to < input.from
    )
      refuse("to", "to must be at least from.");
    if (input.role === "PERSON" && input.kinds?.some((kind) => kind !== "TEXT"))
      refuse(
        "kinds",
        'role "PERSON" returns TEXT messages only. Leave out kinds, or use role "USER".',
      );
    const cursor = input.cursor;
    if (!cursor) return;
    if (
      (input.from !== undefined && cursor.seq < input.from) ||
      (input.to !== undefined && cursor.seq > input.to) ||
      (input.seqs && !input.seqs.includes(cursor.seq))
    )
      refuse("cursor", "The cursor must be within the requested messages.");
    if (cursor.offset > 0 && input.preview_chars !== undefined)
      refuse(
        "preview_chars",
        "preview_chars shows the start of each message. Leave it out to continue inside one.",
      );
  });
export const agentGetSessionSchema = z.strictObject({
  session_id: sessionHeaderSchema.shape.session_id,
  title: z.string().describe(session("title")),
  user_email: sessionHeaderSchema.shape.user_email,
  active: z
    .string()
    .describe("UTC day, or first and last day, the session was active"),
  message_count: sessionHeaderSchema.shape.message_count,
  child_count: sessionHeaderSchema.shape.child_count,
  branch: z.string().optional().describe(session("branch")),
});
export const agentGetMessageSchema = z.strictObject({
  seq: messageSchema.shape.seq,
  at: z
    .string()
    .optional()
    .describe("When the message was written, YYYY-MM-DD HH:MM in UTC"),
  role: messageRoleSchema
    .optional()
    .describe("Left out when the call named the role"),
  author: messageAuthorSchema
    .exclude(["PERSON"])
    .optional()
    .describe("Who wrote a USER text message no person typed"),
  kind: messageKindSchema
    .exclude(["TEXT"])
    .optional()
    .describe("Left out for TEXT"),
  tool_name: z.string().optional().describe(message("tool_name")),
  tool_use_id: z.string().optional().describe(message("tool_use_id")),
  content: z.string().describe(message("content")),
  length: nonnegativeIntegerSchema
    .optional()
    .describe(
      "Characters in the whole message, when content may be only part of it",
    ),
});
/** What the `get` tool returns, as text and as structured content alike (ADR 0118). */
export const agentGetOutputSchema = z.strictObject({
  session: agentGetSessionSchema
    .optional()
    .describe("The session, on the first page of a read"),
  details: sessionHeaderSchema
    .optional()
    .describe("Every session field, on the first page when the call asks"),
  note: z.string().optional().describe("What to know to read this page"),
  hidden: z
    .array(messageSeqSchema)
    .optional()
    .describe('USER text messages role "PERSON" left out of this page'),
  hidden_count: nonnegativeIntegerSchema
    .optional()
    .describe("How many were left out, when hidden lists only the first"),
  link: z
    .string()
    .describe("Dashboard address of a message; put its seq in place of {seq}"),
  messages: z.array(agentGetMessageSchema).describe("Messages in seq order"),
  next: agentGetCursorSchema
    .optional()
    .describe("Pass as cursor for the following page; absent at the end"),
});
export type AgentGetCursor = z.infer<typeof agentGetCursorSchema>;
export type AgentGetInput = z.infer<typeof agentGetInputSchema>;
export type AgentGetOutput = z.infer<typeof agentGetOutputSchema>;
export type AgentGetSession = z.infer<typeof agentGetSessionSchema>;
export type AgentGetMessage = z.infer<typeof agentGetMessageSchema>;
