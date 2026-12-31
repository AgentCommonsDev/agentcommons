import {
  sqlIdentifier,
  type TraceQueryClient,
  type TraceReadClient,
  type TraceParameters,
} from "@agentcommons/traces";
import { hasAdminAuthority, Prisma } from "@agentcommons/db";
import {
  sessionHeaderSchema,
  jsonValueSchema,
  type CallerContext,
  type SearchFilters,
  type SearchCondition,
  searchConditionFields,
  type SessionHeader,
  truncateUtf8,
  reuseEdgeSchema,
  reusePagePositionSchema,
  type ReuseSort,
  type ReusePagePosition,
  parentRelationSchema,
  type ParentRelation,
  type SessionReference,
} from "@agentcommons/core";
import {
  sessionReadAggregateColumns,
  traceViewCatalog,
} from "@agentcommons/core/sql";
import { ServiceError } from "../services/context.js";
import {
  wireRow,
  compactMetadata,
  pickSchema,
} from "../services/read-budget.js";

export class Parameters {
  constructor(readonly values: TraceParameters = {}) {}
  /** These parameters for one more statement, which may add its own without changing them. */
  fork(): Parameters {
    return new Parameters({ ...this.values });
  }
  add(value: TraceParameters[string], type?: string): string {
    const name = `p${String(Object.keys(this.values).length + 1)}`;
    this.values[name] = value;
    if (type === "DateTime64(6, 'UTC')")
      return `parseDateTime64BestEffort({${name}:String},6,'UTC')`;
    const inferred =
      typeof value === "boolean"
        ? "Bool"
        : typeof value === "number"
          ? Number.isInteger(value)
            ? "Int64"
            : "Float64"
          : typeof value === "bigint"
            ? "Int64"
            : Array.isArray(value)
              ? "Array(String)"
              : value === null
                ? "Nullable(String)"
                : "String";
    return `{${name}:${type ?? inferred}}`;
  }
}
export function array<T>(value: T | readonly T[]): readonly T[] {
  return Array.isArray(value) ? value : [value as T];
}
export function traceJson(value: unknown) {
  return jsonValueSchema.parse(
    typeof value === "string" ? JSON.parse(value) : value,
  );
}
/**
 * The relation a filter predicate reads (ADR 0098): the session relation aliased `s`, the
 * search corpus aliased `m` (`search_messages`, `search_corpus`), which carries every message
 * field but the payload, or the payload-carrying `api_ro.messages` aliased `p`.
 */
type FilterRelation = "session" | "message" | "payload";
const relationAlias: Record<FilterRelation, string> = {
  session: "s",
  message: "m",
  payload: "p",
};
/** The message fields only the payload-carrying `messages` view has. */
const PAYLOAD_FIELDS = new Set<SearchCondition["field"]>([
  "content",
  "tool_input",
]);
const relationOf = (field: SearchCondition["field"]): FilterRelation =>
  PAYLOAD_FIELDS.has(field) ? "payload" : searchConditionFields[field];
function conditionSql(condition: SearchCondition, params: Parameters): string {
  if (condition.field === "tool_input") {
    // Traverse with native JSON functions. Object keys remain strings; array offsets are zero-based,
    // including negative offsets, matching the shared filter contract.
    const path = params.add(condition.path ?? [], "Array(String)");
    const offset = "accurateCastOrNull(key,'Int64')";
    const json = `arrayFold((value,key)->if(toString(JSONType(value))='Array' AND match(key,'^-?[0-9]+$'),JSONExtractRaw(value,ifNull(if(${offset}<0,${offset},if(${offset}<9223372036854775807,${offset}+1,NULL)),0)),JSONExtractRaw(value,key)),${path},p.tool_input)`;
    const exists = `${json}!=''`;
    const type = `toString(JSONType(${json}))`;
    const text = `JSONExtractString(${json})`;
    if (condition.op === "exists") return exists;
    if (condition.op === "eq") {
      const value = condition.value;
      if (value === null) return `(${exists} AND ${type}='Null')`;
      if (typeof value === "string")
        return `(${type}='String' AND ${text}=${params.add(value)})`;
      if (typeof value === "boolean")
        return `(${type}='Bool' AND JSONExtractBool(${json})=${params.add(value)})`;
      return `(${type} IN ('Int64','UInt64','Float64') AND JSONExtractFloat(${json})=${params.add(value, "Float64")})`;
    }
    const value = params.add(condition.value);
    const comparison =
      condition.op === "contains"
        ? `positionCaseInsensitiveUTF8(${text},${value})>0`
        : `startsWith(lowerUTF8(${text}),lowerUTF8(${value}))`;
    return `(${type}='String' AND ${comparison})`;
  }
  const expression = `${relationAlias[relationOf(condition.field)]}.${condition.field}`;
  if (condition.op === "exists") return `${expression} IS NOT NULL`;
  if (condition.op === "eq")
    return condition.value === null
      ? `${expression} IS NULL`
      : `${expression}=${params.add(condition.value)}`;
  const value = params.add(condition.value);
  return condition.op === "contains"
    ? `positionCaseInsensitiveUTF8(${expression},${value})>0`
    : `startsWith(lowerUTF8(${expression}),lowerUTF8(${value}))`;
}
/**
 * One filter set split by the relation each predicate reads (`FilterRelation`), so a caller
 * scans each relation once and reads payload only for a payload condition.
 */
export type FilterPlan = Record<FilterRelation, string[]>;
/** Predicates joined with AND; `true` when there are none. */
export function andSql(predicates: readonly string[]): string {
  return predicates.length
    ? predicates.map((predicate) => `(${predicate})`).join(" AND ")
    : "true";
}
/**
 * The plan's payload predicates as one semi-join of a corpus relation aliased `m`: the same
 * message must satisfy them in `api_ro.messages`. `sessions`, a session-id set (a
 * parenthesized subquery or an `Array(UUID)` parameter), bounds that payload read to the
 * sessions it names, which reach the primary key.
 */
export function payloadSql(plan: FilterPlan, sessions?: string): string[] {
  if (!plan.payload.length) return [];
  const bound = sessions ? [`p.session_id IN ${sessions}`] : [];
  return [
    `m.message_id IN (SELECT p.message_id FROM api_ro.messages p WHERE ${andSql([...bound, ...plan.payload])})`,
  ];
}
export async function filterSql(
  client: TraceQueryClient,
  filters: SearchFilters,
  params: Parameters,
): Promise<FilterPlan> {
  const plan: FilterPlan = { session: [], message: [], payload: [] };
  for (const condition of filters.where ?? [])
    plan[relationOf(condition.field)].push(conditionSql(condition, params));
  const conditions = plan.session;
  if (filters.repo_name !== undefined) {
    // Three accepted forms (§7.2): the canonical `host/org/repo` (exact), the `org/repo`
    // pair agents read off a remote (one slash: exact, or the unique repository whose
    // name ends with it), and the bare repository name (unique last segment). The
    // canonical form needs no lookup; the other two share one query over the repos view.
    const requested = array(filters.repo_name);
    const slashes = (repo: string) => repo.split("/").length - 1;
    const aliases = [
      ...new Set(requested.filter((repo) => slashes(repo) === 0)),
    ];
    const pairs = [...new Set(requested.filter((repo) => slashes(repo) === 1))];
    const matches =
      aliases.length || pairs.length
        ? await client.query<{ repo_name: string; alias: string }>(
            "SELECT repo_name,arrayElement(splitByChar('/',repo_name),-1) AS alias FROM api_ro.repos WHERE alias IN {aliases:Array(String)} OR repo_name IN {pairs:Array(String)} OR arrayExists(pair -> endsWith(repo_name,concat('/',pair)),{pairs:Array(String)})",
            { aliases, pairs },
          )
        : { rows: [] };
    const resolve = (repo: string): string[] =>
      slashes(repo) === 0
        ? matches.rows
            .filter((match) => match.alias === repo)
            .map((match) => match.repo_name)
        : matches.rows.some((match) => match.repo_name === repo)
          ? [repo]
          : matches.rows
              .filter((match) => match.repo_name.endsWith(`/${repo}`))
              .map((match) => match.repo_name);
    const names: string[] = [];
    for (const repo of requested) {
      if (slashes(repo) > 1) {
        names.push(repo);
        continue;
      }
      const resolved = resolve(repo);
      if (resolved.length > 1)
        throw new ServiceError(
          400,
          "AMBIGUOUS_REPO",
          "This repository name matches several repositories. Use its full host/organization/repository name.",
        );
      names.push(resolved[0] ?? repo);
    }
    conditions.push(`s.repo_name IN ${params.add(names)}`);
  }
  // A branch filter matches every branch the session worked on, not only the last one,
  // so a session that switched to the named branch is found. New rows carry the whole set
  // in observed_branches (which always includes the current branch); rows projected before
  // observed_branches existed have an empty set, so the equality test on `branch` keeps
  // them findable until they re-project.
  if (filters.branch !== undefined) {
    const branches = params.add(array(filters.branch), "Array(String)");
    conditions.push(
      `(hasAny(s.observed_branches,${branches}) OR s.branch IN ${branches})`,
    );
  }
  for (const key of [
    "user_email",
    "session_id",
    "ingest_api_key_id",
  ] as const) {
    const value = filters[key];
    if (value !== undefined)
      conditions.push(
        `s.${key} IN ${params.add(array(value), key === "session_id" ? "Array(UUID)" : "Array(String)")}`,
      );
  }
  for (const key of ["role", "tool_name"] as const) {
    const value = filters[key];
    if (value !== undefined)
      plan.message.push(`m.${key} IN ${params.add(array(value))}`);
  }
  // Both file filters test the same session_files row, so "edited a file under src/"
  // never matches a session that edited elsewhere and merely read src/.
  const file = [
    ...(filters.file_prefix === undefined
      ? []
      : [
          `arrayExists(prefix -> startsWith(path,prefix),${params.add(array(filters.file_prefix))})`,
        ]),
    ...(filters.file_operation === undefined
      ? []
      : [`hasAny(ops,${params.add(array(filters.file_operation))})`]),
  ];
  if (file.length)
    conditions.push(
      `s.session_id IN (SELECT session_id FROM api_ro.session_files WHERE ${file.join(" AND ")})`,
    );
  for (const key of ["since", "until"] as const) {
    const value = filters[key];
    if (value !== undefined)
      plan.message.push(
        `arrayExists(bound -> m.message_time ${key === "since" ? ">=" : "<"} parseDateTime64BestEffort(bound,6,'UTC'),${params.add(array(value))})`,
      );
  }
  return plan;
}

export const sessionNotFound = () =>
  new ServiceError(404, "SESSION_NOT_FOUND", "This session is not available.");
/** The light visibility answer for a read that carries no header: state from `session_state`. */
export async function visibleSession(
  client: TraceQueryClient,
  sessionId: string,
): Promise<Record<string, unknown>> {
  const result = await client.query(
    "SELECT session_id,status,message_count,last_activity_at FROM api_ro.session_state_by_id(session_ids={ids:Array(UUID)})",
    { ids: [sessionId] },
  );
  const row = result.rows[0];
  if (!row) throw sessionNotFound();
  return row;
}
/** What a read needs of a session before its messages: its id and how its parent started it. */
export interface NamedSession {
  id: string;
  parentRelation: ParentRelation | null;
}
/** How many sessions an ambiguous prefix lists. */
const AMBIGUOUS_SESSIONS = 10;
/**
 * The session a reference names. A prefix resolves among the sessions the caller can
 * browse, by a range over the primary key, and one that names several is an error listing
 * them. A full id is taken as given: the read that follows decides whether it is visible.
 */
export async function namedSession(
  control: Prisma.TransactionClient,
  caller: CallerContext,
  reference: SessionReference,
): Promise<NamedSession> {
  const named =
    "id" in reference
      ? Prisma.sql`s.id=${reference.id}::uuid`
      : Prisma.sql`s.id BETWEEN ${`${reference.prefix}-0000-0000-000000000000`}::uuid AND ${`${reference.prefix}-ffff-ffff-ffffffffffff`}::uuid AND ${visibleControlSql(caller)}`;
  const rows = await control.$queryRaw<
    { id: string; parent_relation: string | null }[]
  >`
    SELECT s.id::text AS id,s.parent_relation::text AS parent_relation FROM public.trace_session_control s
    WHERE s.organization_id=${caller.organizationId} AND ${named} ORDER BY s.id LIMIT ${AMBIGUOUS_SESSIONS + 1}`;
  const [first, second] = rows;
  if (!first) throw sessionNotFound();
  if (second)
    throw new ServiceError(
      400,
      "SESSION_AMBIGUOUS",
      `More than one session starts with these characters. Use a full session_id: ${rows
        .slice(0, AMBIGUOUS_SESSIONS)
        .map((row) => row.id)
        .join(", ")}${rows.length > AMBIGUOUS_SESSIONS ? ", …" : "."}`,
    );
  return {
    id: first.id,
    parentRelation: parentRelationSchema
      .nullable()
      .parse(first.parent_relation),
  };
}
/** The few session fields the `get` tool shows, without the header's relatives and read counts. */
export async function sessionSummary(
  client: TraceQueryClient,
  sessionId: string,
): Promise<Record<string, unknown>> {
  const result = await client.query(
    "SELECT * FROM api_ro.session_summary_by_id(session_ids={ids:Array(UUID)})",
    { ids: [sessionId] },
  );
  const row = result.rows[0];
  if (!row) throw sessionNotFound();
  return row;
}
/**
 * The control-side visibility rule the tree and the header links share (alias `s` over
 * `trace_session_control`): published and unpurged, and public unless the caller is an
 * admin. A purged session is gone from the browse surfaces for everyone, admins included
 * (ADR 0088), so `purged_at IS NULL` gates every caller here; admins still reach a purged
 * session's skeleton through `get` and the Moderation route, which read control directly.
 * Private (non-public, unpurged) sessions stay admin-visible, as the native row policies do.
 */
export function visibleControlSql(caller: CallerContext): Prisma.Sql {
  const admin = hasAdminAuthority(caller);
  return Prisma.sql`(s.published_revision>0 AND s.purged_at IS NULL AND (s.visibility='PUBLIC' OR ${admin}))`;
}
interface SessionLinks {
  /** The nearest visible ancestor; null when the session is a visible root. */
  parent_session_id: string | null;
  /** The top of the visible parent chain; the session itself for a root. */
  root_session_id: string;
}
/**
 * Parent and root links of a batch of sessions from compact control in the fenced
 * transaction, walking parents while they stay caller-visible; one recursive PostgreSQL
 * query instead of a recursive scan of the `session_details` view per batch.
 */
export async function sessionLinks(
  control: Prisma.TransactionClient,
  caller: CallerContext,
  ids: readonly string[],
): Promise<Map<string, SessionLinks>> {
  if (!ids.length) return new Map();
  const visible = visibleControlSql(caller);
  const rows = await control.$queryRaw<
    {
      origin: string;
      root_session_id: string;
      parent_session_id: string | null;
    }[]
  >`
    WITH RECURSIVE ancestors AS (
      SELECT s.id AS origin,s.id,s.parent_session_id,ARRAY[s.id] AS path FROM public.trace_session_control s
      WHERE s.organization_id=${caller.organizationId} AND s.id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}) AND ${visible}
      UNION ALL SELECT a.origin,s.id,s.parent_session_id,a.path||s.id FROM public.trace_session_control s JOIN ancestors a ON s.id=a.parent_session_id
      WHERE s.organization_id=${caller.organizationId} AND NOT s.id=ANY(a.path) AND ${visible}
    ) SELECT origin,(array_agg(id ORDER BY cardinality(path) DESC))[1] AS root_session_id,
      (array_agg(id ORDER BY cardinality(path)) FILTER (WHERE cardinality(path)=2))[1] AS parent_session_id
    FROM ancestors GROUP BY origin`;
  return new Map(
    rows.map((row) => [
      row.origin,
      {
        parent_session_id: row.parent_session_id,
        root_session_id: row.root_session_id,
      },
    ]),
  );
}
/** The `sessions` columns in catalog order; the relatives query pads the read aggregates per branch. */
const AGGREGATE_COLUMNS: readonly string[] = sessionReadAggregateColumns;
/** Without the root, which costs a walk per row: a header takes it from `sessionLinks`. */
const RELATIVE_COLUMNS = Object.keys(traceViewCatalog.sessions.columns).filter(
  (name) => !AGGREGATE_COLUMNS.includes(name) && name !== "root_session_id",
);
/** Every `sessions` column but the root from alias `s`; branches over `session_details` pad the aggregates with zero. */
function relativeSelect(aggregated: boolean): string {
  return [
    ...RELATIVE_COLUMNS.map(
      (name) => `s.${sqlIdentifier(name)} AS ${sqlIdentifier(name)}`,
    ),
    ...AGGREGATE_COLUMNS.map(
      (name) =>
        `${aggregated ? `s.${sqlIdentifier(name)}` : "toUInt64(0)"} AS ${sqlIdentifier(name)}`,
    ),
  ].join(",");
}
/** How many children a session header lists. */
const CHILDREN_PER_SESSION = 10;
/**
 * The control children of a batch of sessions, as candidates: the bounded view that reads
 * them decides which the caller sees. Control answers this from one keyed PostgreSQL read
 * in the fenced transaction, where the views would read the organization's control rows.
 */
async function childCandidates(
  control: Prisma.TransactionClient,
  caller: CallerContext,
  ids: readonly string[],
): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await control.$queryRaw<{ id: string }[]>`
    SELECT s.id FROM public.trace_session_control s
    WHERE s.organization_id=${caller.organizationId} AND s.published_revision>0
      AND s.parent_session_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`;
  return rows.map((row) => row.id);
}
/**
 * The relatives of a batch of sessions: the `sessions` rows of `self` (a get reads its
 * header and its visibility answer in the same scan), the parent rows and up to ten
 * children per session. One query of the bounded view reads all three, so the batch pays
 * the caller's visibility lookup once (ADR 0112) and costs what the batch holds, not what
 * the organization does (ADR 0111).
 */
async function sessionRelatives(
  client: TraceReadClient,
  caller: CallerContext,
  scope: {
    self: readonly string[];
    parents: readonly string[];
    ids: readonly string[];
  },
) {
  const candidates = await childCandidates(client.control, caller, scope.ids);
  const self = new Map<string, Record<string, unknown>>();
  const parents = new Map<unknown, Record<string, unknown>>();
  const children = new Map<unknown, Record<string, unknown>[]>();
  const sessionIds = [
    ...new Set([...scope.self, ...scope.parents, ...candidates]),
  ];
  if (!sessionIds.length) return { self, parents, children };
  // Only a `self` row shows its read aggregates, so a batch without one reads the
  // narrower relation. The order is the children's: first started, ten per parent.
  const result = await client.query(
    `SELECT ${relativeSelect(scope.self.length > 0)} FROM api_ro.${scope.self.length ? "sessions_by_id" : "session_details_by_id"}(session_ids={session_ids:Array(UUID)}) s ORDER BY s.started_at,s.session_id`,
    { session_ids: sessionIds },
  );
  const selfIds = new Set(scope.self);
  const parentIds = new Set(scope.parents);
  const ids = new Set(scope.ids);
  for (const row of result.rows) {
    const id = String(row.session_id);
    if (selfIds.has(id)) self.set(id, row);
    if (parentIds.has(id)) parents.set(row.session_id, row);
    if (
      typeof row.parent_session_id === "string" &&
      ids.has(row.parent_session_id) &&
      row.purged_at === null
    ) {
      const siblings = children.get(row.parent_session_id) ?? [];
      if (siblings.length < CHILDREN_PER_SESSION) siblings.push(row);
      children.set(row.parent_session_id, siblings);
    }
  }
  return { self, parents, children };
}
type Relatives = Awaited<ReturnType<typeof sessionRelatives>>;
function sessionRef(value: Record<string, unknown>) {
  return {
    session_id: value.session_id,
    title: value.title,
    parent_relation: value.parent_relation,
    parent_tool_use_id: value.parent_tool_use_id,
    agent_type: value.agent_type,
  };
}
function assembleHeader(
  row: Record<string, unknown>,
  relatives: Relatives,
  links: ReadonlyMap<string, SessionLinks>,
  caller: CallerContext,
): SessionHeader {
  const header: Record<string, unknown> = pickSchema(
    wireRow(row),
    sessionHeaderSchema,
  );
  // Cross-user reuse label (ADR 0090): a session another member of the organization authored
  // is a teammate result. `user_id` is a caller-visible column; false when the author is the
  // caller or the author id is empty. `by_teammate` is not a `sessions` column, so it is not
  // picked from the row above and is set here.
  const author = row.user_id;
  header.by_teammate =
    typeof author === "string" && author !== "" && author !== caller.userId;
  for (const key of [
    "file_count",
    "observed_commit_count",
    "observed_branch_count",
    ...AGGREGATE_COLUMNS,
    "child_count",
  ])
    header[key] = Number(row[key]);
  const parent = relatives.parents.get(row.parent_session_id);
  const children = (relatives.children.get(row.session_id) ?? []).slice(0, 10);
  header.parent = parent ? sessionRef(parent) : null;
  header.children = children.map(sessionRef);
  header.root_session_id =
    links.get(String(row.session_id))?.root_session_id ?? row.session_id;
  header.children_truncated = Number(row.child_count) > children.length;
  header.truncated_fields = [];
  return boundedHeader(sessionHeaderSchema.parse(header));
}
/**
 * The header of one session by id: its `sessions` row, parent and children in one
 * ClickHouse query (404 when the row is not caller-visible), with its links from control.
 */
export async function sessionHeaderById(
  client: TraceReadClient,
  caller: CallerContext,
  sessionId: string,
): Promise<SessionHeader> {
  const links = await sessionLinks(client.control, caller, [sessionId]);
  const parent = links.get(sessionId)?.parent_session_id ?? null;
  const relatives = await sessionRelatives(client, caller, {
    self: [sessionId],
    parents: parent === null ? [] : [parent],
    ids: [sessionId],
  });
  const row = relatives.self.get(sessionId);
  if (!row) throw sessionNotFound();
  return assembleHeader(row, relatives, links, caller);
}
/**
 * The `sessions` rows and headers of a page of sessions by id, in the order given: the
 * rows, their parents and their children in one ClickHouse query, with the links from
 * control. A session the caller cannot see has no entry.
 */
export async function sessionPageById(
  client: TraceReadClient,
  caller: CallerContext,
  ids: readonly string[],
): Promise<{ row: Record<string, unknown>; header: SessionHeader }[]> {
  if (!ids.length) return [];
  const links = await sessionLinks(client.control, caller, ids);
  const relatives = await sessionRelatives(client, caller, {
    self: ids,
    parents: [...links.values()].flatMap((link) =>
      link.parent_session_id === null ? [] : [link.parent_session_id],
    ),
    ids,
  });
  return ids.flatMap((id) => {
    const row = relatives.self.get(id);
    return row
      ? [{ row, header: assembleHeader(row, relatives, links, caller) }]
      : [];
  });
}
/**
 * Headers for `sessions` rows already read: one ClickHouse query for every parent and
 * child reference of the batch and one control query for the links, run together.
 */
export async function sessionHeaders(
  client: TraceReadClient,
  caller: CallerContext,
  rows: Record<string, unknown>[],
): Promise<SessionHeader[]> {
  if (!rows.length) return [];
  const ids = rows.map((row) => String(row.session_id));
  const parents = rows.flatMap((row) =>
    typeof row.parent_session_id === "string" ? [row.parent_session_id] : [],
  );
  const [relatives, links] = await Promise.all([
    sessionRelatives(client, caller, { self: [], parents, ids }),
    sessionLinks(client.control, caller, ids),
  ]);
  return rows.map((row) => assembleHeader(row, relatives, links, caller));
}

function boundedHeader(original: SessionHeader): SessionHeader {
  const fields = [
    "title",
    "harness_version",
    "entrypoint",
    "model",
    "repo_name",
    "repo_url",
    "branch",
    "cwd_relative",
    "start_commit",
    "end_commit",
    "end_reason",
    "agent_type",
  ] as const;
  for (let maximum = 256; maximum >= 8; maximum /= 2) {
    const fieldsTruncated = new Set<string>();
    const bound = (value: string | null, field: string): string | null => {
      if (value === null) return null;
      const bounded = truncateUtf8(value, maximum);
      if (bounded !== value) fieldsTruncated.add(field);
      return bounded;
    };
    const result = { ...original };
    for (const field of fields) result[field] = bound(original[field], field);
    result.installation_hostname =
      bound(original.installation_hostname, "installation_hostname") ?? "";
    for (const field of [
      "models_used",
      "tools_used",
      "observed_branches",
    ] as const) {
      result[field] = original[field]
        .slice(0, 16)
        .map((value) => bound(value, field) ?? "");
      if (result[field].length < original[field].length)
        fieldsTruncated.add(field);
    }
    const ref = (value: SessionHeader["children"][number], field: string) => ({
      ...value,
      title: bound(value.title, field),
      agent_type: bound(value.agent_type, field),
    });
    result.children = original.children.map((value) => ref(value, "children"));
    result.parent = original.parent ? ref(original.parent, "parent") : null;
    result.truncated_fields = [...fieldsTruncated].sort();
    if (Buffer.byteLength(JSON.stringify(result)) <= 12 * 1024) return result;
  }
  throw new ServiceError(
    413,
    "SESSION_IDENTITY_TOO_LARGE",
    "The session identity exceeds the response limit.",
  );
}

export async function rawRecords(
  client: TraceQueryClient,
  sessionId: string,
  after: {
    pos: string;
    sourceVersion: number;
    id: string;
    offset: number;
  } | null,
  limit: number,
) {
  const params = new Parameters();
  const id = params.add(sessionId, "UUID");
  const checkpoint = after
    ? `(pos,source_version,raw_record_id) ${after.offset > 0 ? ">=" : ">"} (${params.add(after.pos, "Int64")},${params.add(after.sourceVersion, "UInt32")},${params.add(after.id, "UUID")})`
    : "true";
  const result = await client.query(
    `SELECT * FROM api_ro.raw_records WHERE session_id=${id} AND ${checkpoint} ORDER BY pos,source_version,raw_record_id LIMIT ${params.add(limit + 1)}`,
    params.values,
  );
  return result.rows.map((row) => ({
    id: String(row.raw_record_id),
    sessionId: String(row.session_id),
    organizationId: String(row.organization_id),
    pos: BigInt(String(row.pos)),
    sourceVersion: Number(row.source_version),
    key: row.key,
    recordType: String(row.record_type),
    payload: traceJson(row.payload),
    ingestBatchId: String(row.ingest_batch_id),
    receivedAt: new Date(String(row.received_at)),
  }));
}

/**
 * Graph traversal uses only compact control; visible presentation comes from ClickHouse.
 * The requested session rides along in the one `session_details` scan, so its visibility
 * answer (404) needs no scan of its own.
 */
export async function sessionTreePage(
  client: TraceReadClient,
  caller: CallerContext,
  sessionId: string,
  after: { time: string; id: string } | null,
  limit: number,
) {
  const visible = visibleControlSql(caller);
  const graph = await client.control.$queryRaw<
    { session_id: string; parent_session_id: string | null; gap: boolean }[]
  >`
    WITH RECURSIVE ancestors AS (
      SELECT id,parent_session_id,ARRAY[id] path FROM public.trace_session_control
      WHERE organization_id=${caller.organizationId} AND id=${sessionId}::uuid
      UNION ALL SELECT s.id,s.parent_session_id,a.path||s.id FROM public.trace_session_control s JOIN ancestors a ON s.id=a.parent_session_id
      WHERE s.organization_id=${caller.organizationId} AND NOT s.id=ANY(a.path)
    ), root AS (SELECT id FROM ancestors ORDER BY cardinality(path) DESC LIMIT 1), descendants AS (
      SELECT s.id,ARRAY[s.id] path,NULL::uuid visible_parent_id,false gap,${visible} visible
      FROM public.trace_session_control s JOIN root r ON s.id=r.id WHERE s.organization_id=${caller.organizationId}
      UNION ALL SELECT s.id,d.path||s.id,CASE WHEN d.visible THEN d.id ELSE d.visible_parent_id END,NOT d.visible,${visible} visible
      FROM public.trace_session_control s JOIN descendants d ON s.parent_session_id=d.id WHERE s.organization_id=${caller.organizationId} AND NOT s.id=ANY(d.path)
    ) SELECT s.id session_id,d.visible_parent_id parent_session_id,d.gap FROM descendants d
    JOIN public.trace_session_control s ON s.id=d.id AND s.organization_id=${caller.organizationId}
    WHERE d.visible AND (${after?.time ?? null}::timestamptz IS NULL OR (s.started_at,s.id)>(${after?.time ?? null}::timestamptz,${after?.id ?? null}::uuid))
    ORDER BY s.started_at,s.id LIMIT ${limit + 1}`;
  const result = await client.query(
    `SELECT session_id,title,harness,agent_type,parent_relation,parent_tool_use_id,user_email,started_at,status,message_count FROM api_ro.session_details_by_id(session_ids={ids:Array(UUID)})`,
    { ids: [...new Set([sessionId, ...graph.map((row) => row.session_id)])] },
  );
  const byId = new Map(result.rows.map((row) => [String(row.session_id), row]));
  if (!byId.has(sessionId)) throw sessionNotFound();
  // PostgreSQL and ClickHouse order UUIDs differently. Keep the graph's keyset order.
  return graph.flatMap((node) => {
    const row = byId.get(node.session_id);
    return row ? [{ ...row, ...node }] : [];
  });
}

/**
 * A recursive `descendants(id,visible,below)` over control: the sessions `roots` picks from
 * alias `s` and, with `below`, every session under one of them that `children` admits,
 * hidden ones included so that they do not hide what is below them. `UNION` drops a row it
 * already has, so a session under several roots is walked once and a cycle ends.
 */
export function descendantsSql(
  caller: CallerContext,
  { roots, children }: { roots: Prisma.Sql; children: Prisma.Sql },
): Prisma.Sql {
  const visible = visibleControlSql(caller);
  return Prisma.sql`descendants AS (
        SELECT s.id,${visible} visible,false below FROM public.trace_session_control s
        WHERE s.organization_id=${caller.organizationId} AND ${roots}
        UNION SELECT s.id,${visible},true FROM public.trace_session_control s JOIN descendants d ON s.parent_session_id=d.id
        WHERE s.organization_id=${caller.organizationId} AND ${children}
      )`;
}
/** One control page of a subtree walk; larger than a subtree is deep, small enough to bound one query. */
const DESCENDANT_PAGE = 500;
/**
 * The ids of every other caller-visible session below any of `rootIds`, each once, in
 * `(started_at,id)` order. Graph traversal reads only compact control, so a hidden middle
 * node does not hide its visible children (the same gap handling the tree endpoint uses). The read is paged with a keyset so one control query never scans an
 * unbounded subtree; the CSV export walks these ids under its own fence per session.
 */
export async function sessionDescendants(
  client: TraceReadClient,
  caller: CallerContext,
  rootIds: readonly string[],
): Promise<string[]> {
  const ids: string[] = [];
  let after: { time: string; id: string } | null = null;
  for (;;) {
    // The keyset values are pinned to explicit types so referencing the mutated `after`
    // in the template does not fold the query's result type into its own inference.
    const afterTime: string | null = after ? after.time : null;
    const afterId: string | null = after ? after.id : null;
    const rows: { session_id: string; started_at: string }[] = await client
      .control.$queryRaw`
      WITH RECURSIVE ${descendantsSql(caller, {
        roots: Prisma.sql`s.id=ANY(${[...rootIds]}::uuid[])`,
        children: Prisma.sql`true`,
      })} SELECT s.id session_id,s.started_at::text started_at FROM public.trace_session_control s
      WHERE s.organization_id=${caller.organizationId}
      AND s.id IN (SELECT d.id FROM descendants d WHERE d.visible AND d.below AND NOT d.id=ANY(${[...rootIds]}::uuid[])) AND (${afterTime}::timestamptz IS NULL OR (s.started_at,s.id)>(${afterTime}::timestamptz,${afterId}::uuid))
      ORDER BY s.started_at,s.id LIMIT ${DESCENDANT_PAGE + 1}`;
    for (const row of rows.slice(0, DESCENDANT_PAGE)) ids.push(row.session_id);
    const last = rows[DESCENDANT_PAGE - 1];
    if (rows.length <= DESCENDANT_PAGE || !last) break;
    after = { time: last.started_at, id: last.session_id };
  }
  return ids;
}

/** The edge columns one peer row carries besides its two titles. */
const reuseEdgeColumns =
  "e.source_session_id,e.target_session_id,e.reader_user_id,e.reader_email,e.reader_harness,e.audit_id,e.read_at";
/**
 * Titles for both ends of every edge in the CTE named peers from one pass over
 * `session_details`: each edge unfolds into its two ends, joins the titles once and folds
 * back; an edge keeps only when both ends are caller-visible, as the former two inner joins
 * required.
 */
const reuseTitlesSql = `SELECT session_id,title FROM api_ro.session_details WHERE session_id IN (SELECT arrayJoin([source_session_id,target_session_id]) FROM peers)`;
const reuseEdgeSelectSql = `SELECT ${reuseEdgeColumns},anyIf(t.title,e.side='source') AS source_title,anyIf(t.title,e.side='target') AS target_title
  FROM (SELECT e.*,arrayJoin([('source',e.source_session_id),('target',e.target_session_id)]) AS pair,pair.1 AS side,pair.2 AS side_session_id FROM peers e) e
  JOIN titles t ON t.session_id=e.side_session_id
  GROUP BY ${reuseEdgeColumns} HAVING count()=2`;
function reuseEdge(row: Record<string, unknown>) {
  return reuseEdgeSchema.parse(
    compactMetadata(wireRow(row), [
      "source_title",
      "target_title",
      "reader_email",
    ]),
  );
}

/**
 * Latest edge per visible peer pair, with a bounded, deletion-safe keyset. The snapshot
 * time `asOf` bounds the edges; a first page passes null and reads the database clock
 * back with its rows (`asOf` of each row) for the cursor, so no separate clock query runs.
 */
export async function reuseEdgePage(
  client: TraceQueryClient,
  options: {
    scope:
      | { sessionId: string; direction: "by" | "from" }
      | { home: "reused" | "inbound" | "outbound"; userId: string };
    asOf: string | null;
    sort: ReuseSort;
    order: "asc" | "desc";
    readerUserId?: string | undefined;
    after: ReusePagePosition | null;
    limit: number;
  },
) {
  const params = new Parameters();
  const asOf =
    options.asOf === null
      ? "now64(6,'UTC')"
      : params.add(options.asOf, "DateTime64(6, 'UTC')");
  const predicates = [`e.read_at<=${asOf}`];
  if ("sessionId" in options.scope) {
    const column = { by: "target_session_id", from: "source_session_id" }[
      options.scope.direction
    ];
    predicates.push(
      `e.${column}=${params.add(options.scope.sessionId, "UUID")}`,
    );
  } else {
    const owner = { reused: null, inbound: "target", outbound: "source" }[
      options.scope.home
    ];
    if (owner)
      predicates.push(
        `e.${owner}_session_id IN (SELECT session_id FROM api_ro.session_details WHERE user_id=${params.add(options.scope.userId)})`,
      );
    if (options.scope.home === "reused")
      predicates.push(`e.read_at>=toStartOfWeek(${asOf},1,'UTC')`);
  }
  if (options.readerUserId !== undefined)
    predicates.push(`e.reader_user_id=${params.add(options.readerUserId)}`);
  const sortExpression =
    options.sort === "read_at"
      ? "read_at"
      : `substringUTF8(${options.sort},1,256)`;
  const after = options.after;
  let checkpoint = "true";
  if (after) {
    const ties = `(source_session_id,target_session_id)>(${params.add(after.source_session_id, "UUID")},${params.add(after.target_session_id, "UUID")})`;
    if (after.value === null) checkpoint = `sort_value IS NULL AND ${ties}`;
    else {
      const value = params.add(
        after.value,
        options.sort === "read_at" ? "DateTime64(6, 'UTC')" : "String",
      );
      checkpoint = `(sort_value IS NULL OR sort_value${options.order === "asc" ? ">" : "<"}${value} OR (sort_value=${value} AND ${ties}))`;
    }
  }
  const result = await client.query(
    `WITH peers AS (
      SELECT e.*
      FROM api_ro.reuse_edges e
      WHERE ${predicates.join(" AND ")}
      ORDER BY e.read_at DESC,e.audit_id DESC LIMIT 1 BY e.source_session_id,e.target_session_id
    ), titles AS (${reuseTitlesSql}), selected AS (${reuseEdgeSelectSql}), sorted AS (SELECT selected.*,${sortExpression} AS sort_value,${asOf} AS as_of FROM selected)
    SELECT * FROM sorted WHERE ${checkpoint}
    ORDER BY sort_value ${options.order} NULLS LAST,source_session_id,target_session_id LIMIT ${params.add(options.limit)}`,
    params.values,
  );
  return result.rows.map(({ sort_value, as_of, ...row }) => ({
    item: reuseEdge(row),
    position: reusePagePositionSchema.parse({
      value: options.sort === "read_at" ? row.read_at : sort_value,
      source_session_id: row.source_session_id,
      target_session_id: row.target_session_id,
    }),
    asOf: String(as_of),
  }));
}
