import { z } from "zod";
import {
  automatedFilterSchema,
  catalogDescription,
  createListInputSchema,
  decimalIntegerSchema,
  identityIdSchema,
  jsonValueSchema,
  nonnegativeIntegerSchema,
  nullableTextSchema,
  opaqueCursorSchema,
  paginatedOutput,
  sessionIdSchema,
  sha256Schema,
  truncatedFieldsSchema,
  utcDateTimeSchema,
} from "./common.js";
import { recallFilesPerSession } from "../metadata/recall.js";
import { searchFiltersSchema } from "./search.js";
import { sessionHeaderSchema } from "./get.js";
import { reuseEdgeSchema, reuseListInputSchema } from "./reuse.js";
// The dashboard still reads the reuse contract through this subpath.
export * from "./reuse.js";

const session = (column: string) => catalogDescription("sessions", column);
const repo = (column: string) => catalogDescription("repos", column);
const installation = (column: string) =>
  catalogDescription("installations", column);

export { recallFilesPerSession };
export const sessionsInputSchema = createListInputSchema([
  "title",
  "harness",
  "harness_version",
  "model",
  "repo_name",
  "branch",
  "user_email",
  "installation_hostname",
  "started_at",
  "duration_seconds",
  "message_count",
  "tool_call_count",
  "observed_commit_count",
  "reuse_count",
  "agentcommons_search_calls",
  "reuses_made",
  "status",
  "last_activity_at",
]).extend({
  filters: searchFiltersSchema.default({}),
  /** Only sessions without a caller-visible parent: subagent, fork and spawned runs stay inside their parent. */
  roots_only: z.boolean().default(false),
  /**
   * Automated sessions (`automation IS NOT NULL`, ADR 0109) with the rest, left out, or
   * alone. The API default keeps every session; the Sessions page asks for `exclude`.
   */
  automated: automatedFilterSchema
    .default("include")
    .describe(
      "include: every session; exclude: only sessions whose automation is NULL; only: only sessions whose automation is set",
    ),
  /**
   * What the install hook's recall index needs beside the header (§7.6): each item also
   * carries `user_name`, `harness_session_id`, up to `recallFilesPerSession` `files` and up
   * to `RECALL_PULL_REQUESTS` `pull_requests`.
   */
  recall: z
    .boolean()
    .default(false)
    .describe(
      "Attach user_name, harness_session_id and the files and pull requests of each session, as the install hook's recall index reads them",
    ),
  /** Sessions whose agent searched AgentCommons (`agentcommons_search_calls > 0`), or only those that did not; absent means either. */
  searched: z
    .boolean()
    .optional()
    .describe(
      "true: only sessions whose agent made a search or sql call while active; false: only sessions that made none",
    ),
  /** Sessions whose agent read an earlier session (`reuses_made > 0`), or only those that did not; absent means either. */
  used_prior_work: z
    .boolean()
    .optional()
    .describe(
      "true: only sessions whose agent read an earlier session through get while active; false: only sessions that read none",
    ),
});
export const sessionReuseInputSchema = reuseListInputSchema.extend({
  direction: z.enum(["by", "from"]).default("by"),
});
export const sessionReuseOutputSchema = paginatedOutput(reuseEdgeSchema);
/** Pull requests one recall item carries: the most recently linked. */
export const RECALL_PULL_REQUESTS = 50;
export const sessionListItemSchema = sessionHeaderSchema.extend({
  duration_seconds: z.number().nullable(),
  last_activity_at: utcDateTimeSchema,
  /** Present only when the request set `recall=true`, like the three fields after it. */
  user_name: z
    .string()
    .optional()
    .describe(`${session("user_name")}; present only in recall mode`),
  harness_session_id: z
    .string()
    .optional()
    .describe(`${session("harness_session_id")}; present only in recall mode`),
  /** Not an api_ro column: the paths of the session's `session_files` rows. */
  files: z
    .array(z.string())
    .max(recallFilesPerSession)
    .optional()
    .describe(
      `Up to ${String(recallFilesPerSession)} repository-relative paths this session touched, changed files first; present only in recall mode`,
    ),
  /** Recall only, so the hook can match the pull request of the branch at hand. */
  pull_requests: z
    .array(z.string())
    .max(RECALL_PULL_REQUESTS)
    .optional()
    .describe(
      `Up to ${String(RECALL_PULL_REQUESTS)} pull requests linked in the session as org/repo#number, latest last; present only in recall mode`,
    ),
});
/** Counts over the whole filtered, caller-visible set; the page window never changes them. */
export const sessionsTotalSchema = z.strictObject({
  sessions: nonnegativeIntegerSchema.describe(
    "Sessions the filters match under the caller's visibility, across every page",
  ),
  messages: nonnegativeIntegerSchema.describe(
    "Sum of message_count over those sessions",
  ),
});
export const sessionsOutputSchema = paginatedOutput(
  sessionListItemSchema,
).extend({
  total: sessionsTotalSchema.describe(
    "Totals over every matching session, computed with the same filters, roots_only and automated as the page",
  ),
});
export const rawRecordSchema = z.strictObject({
  id: sessionIdSchema,
  session_id: sessionIdSchema,
  organization_id: identityIdSchema,
  pos: decimalIntegerSchema,
  key: nullableTextSchema,
  source_version: nonnegativeIntegerSchema,
  record_type: z.string(),
  payload: jsonValueSchema,
  payload_fragment: z
    .strictObject({
      offset: nonnegativeIntegerSchema,
      next_offset: nonnegativeIntegerSchema.nullable(),
    })
    .nullable(),
  ingest_batch_id: sessionIdSchema,
  received_at: utcDateTimeSchema,
});
export const rawOutputSchema = paginatedOutput(rawRecordSchema);
/** The header fields a tree node carries, in the same shape and meaning as `get`. */
export const treeNodeSchema = sessionHeaderSchema
  .pick({
    session_id: true,
    title: true,
    harness: true,
    agent_type: true,
    parent_relation: true,
    parent_session_id: true,
    parent_tool_use_id: true,
    user_email: true,
    started_at: true,
    status: true,
    message_count: true,
  })
  .extend({
    gap: z.boolean(),
    truncated_fields: truncatedFieldsSchema,
  });
export const treeOutputSchema = z.strictObject({
  nodes: z.array(treeNodeSchema),
  cursor: opaqueCursorSchema,
});
export const schemaOutputSchema = z.strictObject({
  columns: z.array(
    z.strictObject({
      view_name: z.string(),
      column_name: z.string(),
      data_type: z.string(),
      ordinal_position: z.number().int().positive(),
      description: nullableTextSchema,
    }),
  ),
  functions: z.array(
    z.strictObject({
      function_name: z.string(),
      arguments: z.string(),
      result_type: z.string(),
      description: nullableTextSchema,
    }),
  ),
});
export const healthOutputSchema = z.strictObject({
  status: z.enum(["ok", "unavailable"]),
});
export const similarInputSchema = z.strictObject({
  max_rows: z.number().int().min(1).max(50).default(5),
});
export const similarOutputSchema = z.strictObject({
  sessions: z.array(sessionHeaderSchema),
});

export const repoSchema = z.strictObject({
  repo_name: z.string().describe(repo("repo_name")),
  repo_url: nullableTextSchema.describe(repo("repo_url")),
  session_count: nonnegativeIntegerSchema.describe(repo("session_count")),
  user_count: nonnegativeIntegerSchema.describe(repo("user_count")),
  first_seen_at: utcDateTimeSchema.describe(repo("first_seen_at")),
  last_activity_at: utcDateTimeSchema.describe(repo("last_activity_at")),
  truncated_fields: truncatedFieldsSchema,
});
export const reposOutputSchema = paginatedOutput(repoSchema);
export const installationSchema = z.strictObject({
  installation_id: sessionIdSchema.describe(installation("installation_id")),
  tools_enabled: z.boolean().describe(installation("tools_enabled")),
  organization_id: identityIdSchema.describe(installation("organization_id")),
  hostname: z.string().describe(installation("hostname")),
  os_user: z.string().describe(installation("os_user")),
  platform: z.string().describe(installation("platform")),
  arch: z.string().describe(installation("arch")),
  hook_sha256: sha256Schema.nullable().describe(installation("hook_sha256")),
  first_seen_at: utcDateTimeSchema.describe(installation("first_seen_at")),
  last_seen_at: utcDateTimeSchema.describe(installation("last_seen_at")),
  session_count: nonnegativeIntegerSchema.describe(
    installation("session_count"),
  ),
  truncated_fields: truncatedFieldsSchema,
});
export const installationsOutputSchema = paginatedOutput(installationSchema);

export const repoSortKeys = [
  "repo_name",
  "session_count",
  "user_count",
  "first_seen_at",
  "last_activity_at",
] as const;
export const installationSortKeys = [
  "hostname",
  "os_user",
  "platform",
  "arch",
  "first_seen_at",
  "last_seen_at",
  "session_count",
  "tools_enabled",
] as const;
export const reposInputSchema = createListInputSchema(repoSortKeys).extend({
  filters: z
    .strictObject({ repo_name: z.string().trim().min(1).max(256).optional() })
    .default({}),
});
export const installationsInputSchema = createListInputSchema(
  installationSortKeys,
).extend({
  filters: z
    .strictObject({
      hostname: z.string().trim().min(1).max(256).optional(),
      tools_enabled: z.boolean().optional(),
    })
    .default({}),
});
