import { z } from "zod";
import {
  catalogDescription,
  emailSchema,
  fileOperationSchema,
  harnessSchema,
  messageAuthorSchema,
  messageKindSchema,
  messageRoleSchema,
  nullableTextSchema,
  nonnegativeIntegerSchema,
  opaqueCursorSchema,
  parentRelationSchema,
  scalarOrArray,
  sessionIdSchema,
  truncatedFieldsSchema,
  utcDateTimeSchema,
} from "./common.js";

/** Field scope is shared by schema consumers and the session-list planner. */
export const searchConditionFields = {
  tool_name: "message",
  tool_use_id: "message",
  content: "message",
  role: "message",
  kind: "message",
  model: "message",
  harness: "session",
  title: "session",
  repo_name: "session",
  branch: "session",
  user_email: "session",
  status: "session",
  tool_input: "message",
} as const;
/** The condition fields of one scope as prose, so descriptions follow the map. */
const fieldsOf = (scope: "message" | "session", omit: string[] = []) =>
  Object.entries(searchConditionFields)
    .filter(([key, value]) => value === scope && !omit.includes(key))
    .map(([key]) => key)
    .join(", ");
const messageFields = fieldsOf("message", ["tool_input"]);
const sessionFields = fieldsOf("session");
const conditionFieldSchema = z
  .enum(
    Object.keys(
      searchConditionFields,
    ) as (keyof typeof searchConditionFields)[],
  )
  .describe(
    `Field to test. Message fields: ${messageFields}, tool_input (JSON, needs path). Session fields: ${sessionFields}`,
  );
const conditionText = z
  .string()
  .max(4096)
  .refine((value) => !value.includes("\0"));
const conditionTarget = {
  field: conditionFieldSchema,
  path: z
    .array(
      z
        .string()
        .max(256)
        .refine((value) => !value.includes("\0")),
    )
    .min(1)
    .max(8)
    .optional()
    .describe(
      'JSON keys or array positions inside tool_input, such as ["file_path"]; only with field tool_input',
    ),
};
export const searchConditionSchema = z
  .discriminatedUnion("op", [
    z
      .strictObject({
        ...conditionTarget,
        op: z.literal("eq"),
        value: z.union([conditionText, z.number(), z.boolean(), z.null()]),
      })
      .describe(
        "Exact, case-sensitive match; null matches a missing value. tool_input compares a JSON primitive with its type",
      ),
    z
      .strictObject({
        ...conditionTarget,
        op: z.literal("contains"),
        value: conditionText.refine((value) => value.length > 0),
      })
      .describe(
        "Case-insensitive literal substring match; no wildcards or regex",
      ),
    z
      .strictObject({
        ...conditionTarget,
        op: z.literal("starts_with"),
        value: conditionText.refine((value) => value.length > 0),
      })
      .describe("Case-insensitive literal prefix match"),
    z
      .strictObject({ ...conditionTarget, op: z.literal("exists") })
      .describe("The field, or the tool_input path, has a non-null value"),
  ])
  .superRefine((condition, context) => {
    if ((condition.field === "tool_input") !== (condition.path !== undefined))
      context.addIssue({
        code: "custom",
        path: ["path"],
        message: "Choose a JSON path only for tool_input.",
      });
    if (
      condition.field !== "tool_input" &&
      condition.op === "eq" &&
      condition.value !== null &&
      typeof condition.value !== "string"
    )
      context.addIssue({
        code: "custom",
        path: ["value"],
        message: "Use text or null for a text field.",
      });
  });
export type SearchCondition = z.infer<typeof searchConditionSchema>;

function filter<T extends z.ZodType>(
  schema: T,
): ReturnType<typeof scalarOrArray<T>> {
  return scalarOrArray(
    schema,
    () =>
      `Choose at least one filter value. Valid filters: ${searchFilterKeys.join(", ")}.`,
  );
}
/** One value or a list per key: any listed value matches, and every key must hold. */
const filterShape = {
  repo_name: filter(z.string().min(1))
    .optional()
    .describe(
      "Sessions in these repositories: host/org/repo, or org/repo or the bare repository name when only one repository matches",
    ),
  branch: filter(z.string().min(1))
    .optional()
    .describe("Sessions on these git branches (exact)"),
  user_email: filter(emailSchema)
    .optional()
    .describe("Sessions run by these members (exact email)"),
  ingest_api_key_id: filter(z.string().min(1))
    .optional()
    .describe(
      "Sessions uploaded with these ingest API keys (key id, exact); the Install page uses it to show one machine's sessions",
    ),
  tool_name: filter(z.string().min(1))
    .optional()
    .describe(
      "Messages calling or answering these tools, such as Read or Bash",
    ),
  file_prefix: filter(z.string().min(1))
    .optional()
    .describe(
      "Sessions that touched a file whose path starts with this text, such as src/auth/",
    ),
  file_operation: filter(fileOperationSchema)
    .optional()
    .describe(
      "Sessions where a file was read, edited, written or deleted; with file_prefix, the same file must match both",
    ),
  role: filter(messageRoleSchema)
    .optional()
    .describe("Messages with these roles"),
  session_id: filter(sessionIdSchema)
    .optional()
    .describe("Search inside these sessions only"),
  since: filter(utcDateTimeSchema)
    .optional()
    .describe("Messages at or after this UTC time (inclusive)"),
  until: filter(utcDateTimeSchema)
    .optional()
    .describe("Messages before this UTC time (exclusive)"),
};
const whereDescription = `Up to 10 extra conditions that must all hold, on a message field (${messageFields}, or a JSON path inside tool_input) or a session field (${sessionFields})`;
export const searchFilterKeys: string[] = [
  ...Object.keys(filterShape),
  "where",
];
const filtersDescription =
  "Narrow by session or message fields. Each key takes one value or a list (any of); every key given must hold";
/** The role an agent asks for to read what people typed: messages whose author is PERSON. */
export const PERSON_ROLE = "PERSON";
/** The first moment of a UTC day given as `YYYY-MM-DD`. */
export const dayStart = (day: string) => `${day}T00:00:00Z`;
/** The first moment of the UTC day after it. */
export const dayAfter = (day: string) => {
  const next = new Date(dayStart(day));
  next.setUTCDate(next.getUTCDate() + 1);
  return dayStart(next.toISOString().slice(0, 10));
};
/** A time, or a plain date that `at` turns into one end of that UTC day. */
const dayOrTime = (at: (day: string) => string) =>
  z.union([
    z.iso.date().transform(at).pipe(utcDateTimeSchema),
    utcDateTimeSchema,
  ]);
/** The filters an agent gives in its own words: a first name, a plain date, a person's messages. */
const agentFilterShape = {
  ...filterShape,
  user_email: filter(z.string().trim().min(1))
    .optional()
    .describe("Sessions run by these members: email or first name"),
  role: filter(z.enum([...messageRoleSchema.options, PERSON_ROLE]))
    .optional()
    .describe(
      "Messages with these roles; PERSON is what someone typed, USER also what agents and the harness sent",
    ),
  since: filter(dayOrTime(dayStart)).optional(),
  until: filter(dayOrTime(dayAfter)).optional(),
};
/** The same filters as the catalog shows them: a date or time is text with one description. */
const toolFilterShape = {
  ...agentFilterShape,
  ingest_api_key_id: filterShape.ingest_api_key_id.describe(
    "Sessions uploaded with these ingest API keys (key id, exact)",
  ),
  since: filter(z.string())
    .optional()
    .describe(
      "Messages from this UTC date (2026-08-01) or time (2026-08-01T09:00:00Z) on",
    ),
  until: filter(z.string())
    .optional()
    .describe("Messages to the end of this UTC date, or before this time"),
};
function filtersSchema<
  Shape extends z.ZodRawShape,
  Where extends z.ZodOptional<z.ZodType>,
>(shape: Shape, where: Where) {
  return z
    .strictObject(
      { ...shape, where },
      {
        error: (issue) =>
          issue.code === "unrecognized_keys"
            ? `Unknown filter. Valid filters: ${searchFilterKeys.join(", ")}.`
            : undefined,
      },
    )
    .describe(filtersDescription);
}
const whereSchema = z
  .array(searchConditionSchema)
  .min(1)
  .max(10)
  .optional()
  .describe(whereDescription);
export const searchFiltersSchema = filtersSchema(filterShape, whereSchema);
/**
 * The condition shape advertised in the MCP catalog: one object instead of four
 * discriminated variants, so `tools/list` stays inside its budget (§8.2). Calls are still
 * parsed with `searchConditionSchema`.
 */
export const searchConditionToolSchema = z.strictObject({
  field: conditionFieldSchema.describe("Field to test"),
  op: z
    .enum(searchConditionSchema.options.map((option) => option.shape.op.value))
    .describe(
      "eq is exact and null matches missing; contains and starts_with are literal and ignore case; exists takes no value",
    ),
  path: z
    .array(z.string())
    .optional()
    .describe("JSON keys or array positions, only with field tool_input"),
  // A bounded string keeps the union rendered as anyOf branches (one type each), which
  // Gemini's function-declaration schema accepts; a bare primitive union flattens to a type array.
  value: z
    .union([z.string().max(4096), z.number(), z.boolean(), z.null()])
    .optional()
    .describe("Text for text fields; any JSON primitive for a tool_input path"),
});
export const searchToolFiltersSchema = filtersSchema(
  toolFilterShape,
  z
    .array(searchConditionToolSchema)
    .min(1)
    .max(10)
    .optional()
    .describe(
      "Up to 10 extra conditions that must all hold, on a message or its session",
    ),
);
const queryField = z
  .string()
  .describe(
    "Words to find; every word must appear (English stems match). May be empty when a filter is given",
  );
/** A call names words or a filter; with neither it would ask for everything. */
const namesSomething = (input: {
  query: string;
  filters: Record<string, unknown>;
}) =>
  input.query.trim().length > 0 ||
  Object.values(input.filters).some((value) => value !== undefined);
const namesNothing = {
  path: ["query"],
  error: "Enter a search query or choose a filter.",
};
export function createSearchInputSchema(
  defaults: { context: number; limit: number } = { context: 1, limit: 5 },
) {
  const context = z.number().int().min(0).max(3);
  const limit = z.number().int().min(1).max(50);
  context.parse(defaults.context);
  limit.parse(defaults.limit);
  return z
    .strictObject({
      query: queryField,
      filters: searchFiltersSchema.default({}).describe(filtersDescription),
      context: context
        .default(defaults.context)
        .describe(
          "Neighbouring messages either side of each hit, skipping thinking and META records",
        ),
      limit: limit
        .default(defaults.limit)
        .describe("Hit messages per page; at most 3 hits per session"),
      cursor: opaqueCursorSchema.describe(
        "Cursor from the previous page; null for the first page",
      ),
    })
    .refine(namesSomething, namesNothing);
}
export const searchInputSchema = createSearchInputSchema();
/** Rows an empty query lists on a page when the call names no limit (ADR 0119). */
export const LISTED_SESSIONS = 20;
/** The input of the `search` tool around one rendering of its filters. */
const agentInputSchema = <Filters extends z.ZodType>(filters: Filters) =>
  z.strictObject({
    query: queryField.describe(
      "Words to find; every word must appear (English stems match). Empty lists the sessions with messages the filters match, latest first",
    ),
    filters,
    include_subagents: z
      .boolean()
      .optional()
      .describe(
        "Empty query only: list subagent runs too, or only the runs of filters.session_id",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(
        `Results per page; ${String(LISTED_SESSIONS)} by default for an empty query`,
      ),
    cursor: searchInputSchema.shape.cursor,
  });
/** What the `search` tool advertises (ADR 0113): the input below in fewer bytes. */
export const searchToolInputSchema = agentInputSchema(
  searchToolFiltersSchema.default({}).describe(filtersDescription),
);
/** What a call of the `search` tool is parsed with; plain dates come out as UTC times. */
export const agentSearchInputSchema = agentInputSchema(
  filtersSchema(agentFilterShape, whereSchema).default({}),
).refine(namesSomething, namesNothing);
export type AgentSearchInput = z.output<typeof agentSearchInputSchema>;
export const searchMessageSchema = z.strictObject({
  seq: nonnegativeIntegerSchema.describe(catalogDescription("messages", "seq")),
  role: messageRoleSchema.describe(catalogDescription("messages", "role")),
  kind: messageKindSchema.describe(catalogDescription("messages", "kind")),
  timestamp: utcDateTimeSchema
    .nullable()
    .describe(catalogDescription("messages", "timestamp")),
  tool_name: nullableTextSchema
    .optional()
    .describe(catalogDescription("messages", "tool_name")),
  tool_use_id: nullableTextSchema
    .optional()
    .describe(catalogDescription("messages", "tool_use_id")),
  content: z
    .string()
    .describe("Excerpt of the message text, centred on the match"),
  hit: z
    .boolean()
    .describe("True for a matched message, false for surrounding context"),
  truncated: z
    .boolean()
    .describe("True when content is an excerpt of a longer message"),
  content_range: z
    .strictObject({
      start: nonnegativeIntegerSchema.describe(
        "First UTF-8 byte of the excerpt inside the full content",
      ),
      end: nonnegativeIntegerSchema.describe(
        "Byte after the excerpt's last byte",
      ),
      total: nonnegativeIntegerSchema.describe(
        "UTF-8 bytes of the full content",
      ),
    })
    .nullable()
    .describe(
      "Where the excerpt sits in the full content when truncated; null when content is complete. Read the rest with get(session_id, cursor: {seq, offset: start})",
    ),
  truncated_fields: truncatedFieldsSchema,
});
export const searchBlockSchema = z.strictObject({
  session_id: sessionIdSchema.describe(
    "Session the messages belong to; pass to get for the full transcript",
  ),
  root_session_id: sessionIdSchema.describe(
    "Root of the session tree. Equals session_id unless the hit sits inside a subagent, fork or spawned run; open the root and read the run inline.",
  ),
  parent_relation: parentRelationSchema
    .nullable()
    .describe(
      "How this session relates to its parent; null for a root session.",
    ),
  agent_type: nullableTextSchema.describe(
    "Harness agent type of a subagent run, when the harness reports one.",
  ),
  parent_tool_use_id: nullableTextSchema.describe(
    "The parent's tool call that spawned this run, when recorded and the parent is visible; null for a root session.",
  ),
  title: nullableTextSchema.describe(catalogDescription("sessions", "title")),
  harness: harnessSchema.describe(catalogDescription("sessions", "harness")),
  model: nullableTextSchema.describe(catalogDescription("sessions", "model")),
  repo_name: nullableTextSchema.describe(
    catalogDescription("sessions", "repo_name"),
  ),
  branch: nullableTextSchema.describe(catalogDescription("sessions", "branch")),
  user_email: emailSchema.describe(
    catalogDescription("sessions", "user_email"),
  ),
  by_teammate: z
    .boolean()
    .default(false)
    .describe(
      "true when this session's author is another member of your organization",
    ),
  started_at: utcDateTimeSchema.describe(
    catalogDescription("sessions", "started_at"),
  ),
  last_activity_at: utcDateTimeSchema.describe(
    catalogDescription("sessions", "last_activity_at"),
  ),
  message_count: nonnegativeIntegerSchema.describe(
    catalogDescription("sessions", "message_count"),
  ),
  hits: nonnegativeIntegerSchema.describe(
    "Matching messages in this session, before the per-session cap and paging",
  ),
  messages: z
    .array(searchMessageSchema)
    .describe("Matched messages and their context, in seq order"),
  truncated_fields: truncatedFieldsSchema,
});
/** Counts over every hit the query and filters match; paging and the per-session cap never change them. */
export const searchTotalSchema = z.strictObject({
  sessions: nonnegativeIntegerSchema.describe(
    "Distinct sessions with at least one matching message, across every page",
  ),
  hits: nonnegativeIntegerSchema.describe(
    "Matching messages before the per-session cap and paging",
  ),
});
export const searchOutputSchema = z.strictObject({
  blocks: z
    .array(searchBlockSchema)
    .describe("Message windows grouped by session, best match first"),
  cursor: opaqueCursorSchema.describe(
    "Cursor for the next page; null when there is none",
  ),
  truncated_response: z
    .boolean()
    .describe(
      "True when the page was cut to fit the response size limit; continue with cursor",
    ),
  total: searchTotalSchema.describe(
    "Totals over every hit the query and filters match under the caller's visibility, not only this page",
  ),
  partial: z
    .strictObject({
      sessions_searched: nonnegativeIntegerSchema.describe(
        "How many of the most recently active matching sessions this bounded page searched",
      ),
    })
    .nullable()
    .describe(
      "Set when the full search exceeded the read time or memory limit and this page searched only the most recently active matching sessions; null for a complete search. Narrow the filters to search the rest.",
    ),
  next: z
    .string()
    .nullable()
    .describe(
      "What to try when this page has no hit: the shorter query, the filter to drop or the sql that lists the indexed repositories; null when the page has hits",
    ),
});
const agentMatchSchema = z.strictObject({
  seq: searchMessageSchema.shape.seq,
  at: z
    .string()
    .optional()
    .describe("When the message was written, YYYY-MM-DD HH:MM in UTC"),
  role: searchMessageSchema.shape.role,
  author: messageAuthorSchema
    .optional()
    .describe("Who wrote a USER message; absent for every other"),
  tool_name: z
    .string()
    .optional()
    .describe(catalogDescription("messages", "tool_name")),
  excerpt: z
    .string()
    .describe(
      "The passage with the most search words, with … where it was cut",
    ),
  offset: nonnegativeIntegerSchema
    .optional()
    .describe(
      "Byte where the excerpt starts, when get returns the message in parts; read on with get(session_id, cursor: {seq, offset})",
    ),
});
const agentSession = {
  title: z.string().describe(catalogDescription("sessions", "title")),
  user_email: searchBlockSchema.shape.user_email,
  active: z
    .string()
    .describe("UTC day, or first and last day, the session was active"),
  message_count: searchBlockSchema.shape.message_count,
  branch: z
    .string()
    .optional()
    .describe(catalogDescription("sessions", "branch")),
};
const agentSessionIds = {
  session_id: searchBlockSchema.shape.session_id,
  root_session_id: sessionIdSchema
    .optional()
    .describe("Root of the session tree, when the session is not its own root"),
  copies_hidden: nonnegativeIntegerSchema
    .optional()
    .describe("Copies of this work, such as forks, that share this row"),
};
/**
 * One row of an agent's result: a piece of work with its best match, a named session with
 * its matches, or a listed session (ADR 0119).
 */
export const agentSearchRowSchema = z.union([
  z.strictObject({
    ...agentSession,
    match: agentMatchSchema,
    ...agentSessionIds,
  }),
  z.strictObject({
    ...agentSession,
    total_matches: searchBlockSchema.shape.hits,
    matches: z.array(agentMatchSchema).min(1),
    ...agentSessionIds,
  }),
  z.strictObject({
    ...agentSession,
    active: z
      .string()
      .describe("UTC time of the first and last message the filters match"),
    started: z
      .string()
      .optional()
      .describe("UTC day the session started, when that is an earlier one"),
    message_count: nonnegativeIntegerSchema.describe(
      "Messages the filters match",
    ),
    ...agentSessionIds,
  }),
]);
const hiddenCount = nonnegativeIntegerSchema.positive().optional();
const agentPage = {
  note: z
    .string()
    .describe("How to read this page and, when it falls short, what to try"),
  hidden: z
    .strictObject({
      subagent_runs: hiddenCount.describe(
        "Subagent runs the filters match that the list leaves out",
      ),
      empty_sessions: hiddenCount.describe(
        "Sessions the filters match in which the model never answered",
      ),
      messages_not_by_person: hiddenCount.describe(
        "Matching USER messages that role PERSON leaves out",
      ),
    })
    .optional()
    .describe("What matched and is not in results; absent when nothing is"),
  link: z
    .string()
    .optional()
    .describe(
      "Dashboard address of a row: fill in its {session_id} and, for a match, {seq}",
    ),
  results: z.array(agentSearchRowSchema),
  active_on_this_machine: z
    .array(z.strictObject({ title: z.string(), session_id: sessionIdSchema }))
    .min(1)
    .optional()
    .describe(
      "Other sessions active now on the machine this key belongs to, latest first; one may be the caller's own",
    ),
  cursor: z
    .string()
    .optional()
    .describe("Pass to the same call for the next page; absent on the last"),
};
/**
 * What an agent receives from `search` (ADR 0113). `complete` comes first and an unfinished
 * search has no total, so it cannot be read as "nothing exists".
 */
export const agentSearchOutputSchema = z.discriminatedUnion("complete", [
  z.strictObject({
    complete: z.literal(true),
    total_sessions: nonnegativeIntegerSchema.describe(
      "Rows across every page: pieces of work, or sessions when the call named them",
    ),
    ...agentPage,
  }),
  z.strictObject({ complete: z.literal(false), ...agentPage }),
]);
export type AgentSearchOutput = z.infer<typeof agentSearchOutputSchema>;
export type AgentSearchRow = z.infer<typeof agentSearchRowSchema>;
export type SearchTotal = z.infer<typeof searchTotalSchema>;
export type SearchFilters = z.infer<typeof searchFiltersSchema>;
export type SearchOutput = z.infer<typeof searchOutputSchema>;
export type SearchBlock = z.infer<typeof searchBlockSchema>;
