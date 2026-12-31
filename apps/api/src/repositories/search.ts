import { Prisma } from "@agentcommons/db";
import type { TraceParameters, TraceReadClient } from "@agentcommons/traces";
import type { CallerContext, SearchFilters } from "@agentcommons/core";
import { z } from "zod";
import { wireValue } from "../services/read-budget.js";
import { unjudgedTurnSchema, type UnjudgedTurn } from "./authors.js";
import type { Parameters } from "./read-model.js";
import {
  andSql,
  array,
  descendantsSql,
  payloadSql,
  visibleControlSql,
  type FilterPlan,
} from "./read-model.js";

/**
 * How much a teammate-authored session's rank is scaled before the page limit so cross-user
 * reuse surfaces (ADR 0090): a modest multiplier that lifts an equally- or slightly-less
 * relevant teammate session into the page without displacing a clearly better own-session
 * hit or regressing the golden top-3 hit rate. The member is per session, so the factor is
 * constant within a session and the best hit per session is unchanged.
 */
const TEAMMATE_RANK_BOOST = 1.15;
/**
 * What a match in text another agent wrote counts (ADR 0119): a prompt that starts a
 * subagent carries USER's role weight, yet nobody asked for the words in it.
 */
const AGENT_RANK_WEIGHT = 0.2;
/** The relations that make a session a run of its parent rather than work of its own. */
const RUN_RELATIONS = "('SUBAGENT','SPAWNED')";

/** Where a page ended, in the order its rows were ranked. */
const rankedPositionSchema = z.strictObject({
  strategy: z.enum(["lexical", "rrf"]),
  /** Whether the session-level matcher (ADR 0081) opened the page. */
  relaxed: z.boolean(),
  rank: z.number(),
  session_id: z.uuid(),
  seq: z.number().int(),
  as_of: z.string().nullable(),
});
const timedPositionSchema = z.strictObject({
  strategy: z.literal("time"),
  time: z.string(),
  session_id: z.uuid(),
  as_of: z.string().nullable(),
});
export const searchPositionSchema = z.union([
  rankedPositionSchema,
  timedPositionSchema,
]);
export type SearchPosition = z.infer<typeof searchPositionSchema>;

/**
 * What one row of a result stands for. `session`: a session, with up to `hits` matches.
 * `work`: a session, its subagents and its copies, with the best match of them all.
 */
export type SearchRows = { of: "session"; hits: number } | { of: "work" };
/** Which sessions a list of work shows: the work alone, its runs too, or all of a named set. */
export type ListScope = "work" | "work_and_runs" | "named";

interface SearchScan {
  filter: FilterPlan;
  /** The parameters `filter` names; each statement adds its own to a fork. */
  params: Parameters;
  /**
   * Only what a person wrote, beside messages with one of `roles`. `judged` are the turns
   * with no recorded author that were read, `guessed` those of them a person wrote.
   */
  person: {
    roles: readonly string[];
    judged: readonly string[];
    guessed: readonly string[];
  } | null;
  after: SearchPosition | null;
  limit: number;
  callerId: string;
}
export interface TextScan extends SearchScan {
  query: string;
  vector: number[] | null;
  relaxed: boolean;
  rows: SearchRows;
}
export interface ListScan extends SearchScan {
  scope: ListScope;
}
export interface Statement {
  sql: string;
  values: TraceParameters;
}

const count = z.coerce.number().int().nonnegative();
const foundRowSchema = z.object({
  session_id: z.uuid(),
  seq: count,
  rank: z.number().nullable(),
  time: z.string().nullable(),
  /** Matching messages of the row's session. */
  hits: count,
  /** The copies of the row's work that matched, the one shown among them. */
  copies: z.array(z.uuid()),
  /** First matching message of a listed session. */
  first: z.string().nullable(),
});
export type FoundRow = z.infer<typeof foundRowSchema>;
const totalsSchema = z.object({
  rows: count,
  hits: count,
  /** The newest message a first page read; later pages read no newer one. */
  as_of: z.string().nullable(),
  /** Matching user turns left out because they are not known to be a person's. */
  others: count,
  /** Those of them whose author is neither recorded nor guessed. */
  unjudged: count,
  runs: count,
  empty: count,
});
export interface Found {
  totals: z.infer<typeof totalsSchema>;
  rows: FoundRow[];
}

const USER_TURN = "(m.role='USER' AND m.kind='TEXT')";
/** Splits a PERSON filter into the messages it reads and those of them it keeps. */
function personSql(person: SearchScan["person"], params: Parameters) {
  if (!person) return { read: [], kept: "true", unjudged: "false" };
  const roles = `m.role IN ${params.add(person.roles, "Array(String)")}`;
  const guessed = `m.message_id IN ${params.add(person.guessed, "Array(UUID)")}`;
  return {
    read: [`${roles} OR ${USER_TURN}`],
    kept: `(${roles} OR ifNull(m.author='PERSON',false) OR ${guessed})`,
    unjudged: `(m.author IS NULL AND ${USER_TURN} AND m.message_id NOT IN ${params.add(person.judged, "Array(UUID)")})`,
  };
}
const time = (value: string, params: Parameters) =>
  params.add(value, "DateTime64(6, 'UTC')");

/**
 * The messages a scan reads, from the search corpus alone (ADR 0098), which carries every
 * message field a filter tests: the text index's matches of a query, or every live message
 * without one. `sessions` names the ids the scan covers, as an array parameter; without it
 * the session filters pick them. A payload condition (`content`, `tool_input`) joins the
 * same message in the payload-carrying view, bounded to `payloadSessions`.
 */
function corpusSql(
  scan: SearchScan,
  relation: string,
  extra: readonly string[],
  sessions: string | null,
  payloadSessions?: string,
): string {
  const scope = sessions
    ? [`m.session_id IN ${sessions}`]
    : scan.filter.session.length
      ? [
          `m.session_id IN (SELECT s.session_id FROM api_ro.session_details s WHERE ${andSql(scan.filter.session)})`,
        ]
      : [];
  return `${relation} m WHERE ${andSql([
    ...scan.filter.message,
    ...scope,
    ...payloadSql(scan.filter, sessions ?? payloadSessions),
    ...extra,
  ])}`;
}
/** A later page reads no message written after the first one was, so its rows keep their places. */
const snapshotSql = (after: SearchPosition | null, params: Parameters) =>
  after?.as_of
    ? [`m.message_time IS NULL OR m.message_time<=${time(after.as_of, params)}`]
    : [];

/** The text matcher over a query parameter; the relaxed one matches by session (ADR 0081). */
function matcherSql(scan: TextScan, query: string, params: Parameters): string {
  if (!scan.relaxed) return `api_ro.search_messages(q=${query})`;
  return scan.after?.as_of
    ? `api_ro.search_messages_session_as_of(q=${query},as_of=${time(scan.after.as_of, params)})`
    : `api_ro.search_messages_session(q=${query})`;
}
function textCandidatesSql(
  scan: TextScan,
  query: string,
  sessions: string | null,
  params: Parameters,
): string {
  const person = personSql(scan.person, params);
  const extra = [...person.read, ...snapshotSql(scan.after, params)];
  const matcher = matcherSql(scan, query, params);
  const fields = `m.message_id AS message_id,m.session_id AS session_id,m.seq AS seq,m.message_time AS time,if(ifNull(m.author='AGENT',false),${String(AGENT_RANK_WEIGHT)},1.0) AS weight,${person.kept} AS kept,${person.unjudged} AS unjudged`;
  const matches = `SELECT ${fields},m.rank AS lexical_rank FROM ${corpusSql(scan, matcher, extra, sessions, `(SELECT session_id FROM ${matcher})`)}`;
  if (!scan.vector)
    return `SELECT session_id,seq,time,kept,unjudged,lexical_rank*weight AS rank FROM (${matches})`;
  // Messages a PERSON filter leaves out, and those it cannot judge yet, are each ranked
  // apart, so they take no kept one's place and an unjudged one is always counted.
  return `WITH lexical_matches AS (${matches}), eligible AS MATERIALIZED (
      SELECT ${fields} FROM ${corpusSql(scan, "api_ro.search_corpus", ["m.searchable", ...extra], sessions)}
    ), lexical AS (
      SELECT message_id,row_number() OVER(ORDER BY lexical_rank DESC,session_id,seq) AS position FROM lexical_matches
    ), vector_candidates AS (
      SELECT c.message_id AS message_id,e.session_id AS session_id,e.kept AS kept,e.unjudged AS unjudged,min(cosineDistance(c.embedding,${params.add(scan.vector, "Array(Float32)")})) AS distance
      FROM api_ro.message_chunks c JOIN eligible e ON e.message_id=c.message_id GROUP BY c.message_id,e.session_id,e.kept,e.unjudged
    ), vector_sessions AS (
      SELECT *,row_number() OVER(PARTITION BY session_id,kept,unjudged ORDER BY distance,message_id) AS per_session FROM vector_candidates
    ), semantic AS (
      SELECT message_id,row_number() OVER(PARTITION BY kept,unjudged ORDER BY distance,message_id) AS position FROM vector_sessions WHERE per_session<=3 ORDER BY position LIMIT 500 BY kept,unjudged
    ), fused AS (
      SELECT message_id,sum(score) AS score FROM (
        SELECT message_id,1.0/(60+position) AS score FROM lexical
        UNION ALL SELECT message_id,1.0/(60+position) AS score FROM semantic
      ) GROUP BY message_id
    ) SELECT e.session_id AS session_id,e.seq AS seq,e.time AS time,e.kept AS kept,e.unjudged AS unjudged,f.score*e.weight AS rank FROM fused f JOIN eligible e USING(message_id)`;
}
/**
 * What places the sessions of `per_session` in their work: the root of each one's tree, and
 * the projection fields of the sessions and those roots. One read of each relation. The
 * places come from PostgreSQL, which reads the organization's control rows whatever set of
 * sessions the statement names, so a filter would only add its own cost.
 */
const PLACES = `places AS MATERIALIZED (
    SELECT session_id,root_session_id,ifNull(parent_relation IN ${RUN_RELATIONS},false) AS is_run FROM api_ro.session_places
  ), authors AS MATERIALIZED (
    SELECT session_id,user_id,copy_key,assistant_message_count FROM api_ro.session_authors WHERE session_id IN (SELECT session_id FROM per_session UNION ALL SELECT root_session_id FROM places WHERE session_id IN (SELECT session_id FROM per_session))
  )`;
/** The work a session belongs to: copies share the copy key of their root, which `r` names. */
const workSql = (root: string) => `coalesce(r.copy_key,toString(${root}))`;
const WORK = workSql("l.root_session_id");
/**
 * What the sessions of one row share: their work when rows are work, else the session
 * itself. A list with runs gives each run a row and the rest a row for their work.
 */
function rowKeySql(
  scan: TextScan | ListScan,
  s: { session: string; work: string; isRun: string },
): string {
  const own = `toString(${s.session})`;
  if ("query" in scan) return scan.rows.of === "work" ? s.work : own;
  if (scan.scope === "named") return own;
  return scan.scope === "work" ? s.work : `if(${s.isRun},${own},${s.work})`;
}
const PLACED = { session: "p.session_id", work: WORK, isRun: "l.is_run" };
/** The copy of the work a session belongs to: a run belongs to the session that started it. */
const COPY = "if(l.is_run,l.root_session_id,p.session_id)";
const PLACED_JOINS =
  "JOIN places l ON l.session_id=p.session_id LEFT JOIN authors a ON a.session_id=p.session_id LEFT JOIN authors r ON r.session_id=l.root_session_id";

/**
 * One statement that answers a page: its totals always, and beside them the rows after the
 * cursor. `placed` has one row per session with `work` (the key rows share), `copy`, `hits`,
 * `best` and `shown`; `order` ranks one row of it against another.
 */
function pageSql(page: {
  ctes: string;
  rows: string;
  order: string;
  continuation: string;
  limit: string;
}): string {
  return `WITH ${page.ctes}, totals AS (
      SELECT uniqExactIf(work,shown) AS total_rows,sumIf(hits,shown) AS total_hits,max(latest) AS as_of,sum(others) AS total_others,sum(unjudged) AS total_unjudged,countIf(hidden_run) AS total_runs,countIf(hidden_empty) AS total_empty FROM placed
    ), found AS (
      SELECT * FROM (${page.rows}) WHERE ${page.continuation} ORDER BY ${page.order} LIMIT ${page.limit}
    ) SELECT total_rows,total_hits,as_of,total_others,total_unjudged,total_runs,total_empty,f.* FROM totals LEFT JOIN found f ON true ORDER BY ${page.order}`;
}
const RANKED_ORDER = "rank DESC,toString(session_id),seq";
const TIMED_ORDER = "time DESC,toString(session_id)";

/** A page of the sessions, or the work, a query finds. */
export function textPageSql(
  scan: TextScan,
  sessions: readonly string[] | null,
): Statement {
  const params = scan.params.fork();
  const query = params.add(scan.query);
  const ids = sessions ? params.add(sessions, "Array(UUID)") : null;
  const candidates = textCandidatesSql(scan, query, ids, params);
  const work = scan.rows.of === "work";
  const best = scan.rows.of === "work" ? 1 : scan.rows.hits;
  const boost = `if(user_id!=${params.add(scan.callerId)} AND user_id!='',${String(TEAMMATE_RANK_BOOST)},1.0)`;
  const after = scan.after;
  const [copy, joins] = work
    ? [COPY, PLACED_JOINS]
    : [
        "p.session_id",
        "LEFT JOIN (SELECT session_id,user_id FROM api_ro.session_authors WHERE session_id IN (SELECT session_id FROM per_session)) a ON a.session_id=p.session_id",
      ];
  return {
    // Ranking holds memory per session however many messages match (ADR 0098): the totals
    // count every candidate before the cap, the cursor and the limit cut the page.
    sql: pageSql({
      ctes: `candidates AS (${candidates}), per_session AS MATERIALIZED (
          SELECT session_id,groupArraySortedIf(${String(best)})((-rank,seq,time),kept) AS best,countIf(kept) AS hits,countIf(NOT kept) AS others,countIf(unjudged) AS unjudged,max(time) AS latest FROM candidates GROUP BY session_id
        ), ${work ? `${PLACES}, ` : ""}placed AS MATERIALIZED (
          SELECT p.session_id AS session_id,p.best AS best,p.hits AS hits,p.others AS others,p.unjudged AS unjudged,p.latest AS latest,p.hits>0 AS shown,false AS hidden_run,false AS hidden_empty,ifNull(a.user_id,'') AS user_id,${rowKeySql(scan, PLACED)} AS work,${copy} AS copy FROM per_session p ${joins}
        )`,
      rows: `SELECT session_id,seq,rank,time,hits,copies,NULL AS first FROM (
          SELECT session_id,work,tupleElement(b,2) AS seq,-tupleElement(b,1)*${boost} AS rank,tupleElement(b,3) AS time,hits,copies FROM (
            SELECT *,groupUniqArray(copy) OVER (PARTITION BY work) AS copies FROM placed WHERE shown
          ) ARRAY JOIN best AS b ORDER BY ${RANKED_ORDER}${work ? " LIMIT 1 BY work" : ""})`,
      order: RANKED_ORDER,
      continuation:
        after && after.strategy !== "time"
          ? `rank<${params.add(after.rank, "Float64")} OR (rank=${params.add(after.rank, "Float64")} AND (toString(session_id),seq)>(${params.add(after.session_id)},${params.add(after.seq, "UInt32")}))`
          : "true",
      limit: params.add(scan.limit + 1, "UInt32"),
    }),
    values: params.values,
  };
}
const timedContinuation = (after: SearchPosition | null, params: Parameters) =>
  after?.strategy === "time"
    ? `time<${time(after.time, params)} OR (time=${time(after.time, params)} AND toString(session_id)>${params.add(after.session_id)})`
    : "true";
/**
 * The messages of a search without a query. One whose time the corpus reconcile has not
 * copied yet has no place in a time order, so it is left out until then (ADR 0098).
 */
function timedCandidatesSql(
  scan: SearchScan,
  sessions: string | null,
  extra: readonly string[],
  params: Parameters,
): string {
  const person = personSql(scan.person, params);
  return `SELECT m.session_id AS session_id,m.seq AS seq,assumeNotNull(m.message_time) AS time,${person.kept} AS kept,${person.unjudged} AS unjudged FROM ${corpusSql(
    scan,
    "api_ro.search_corpus",
    [
      "m.message_time IS NOT NULL",
      ...extra,
      ...person.read,
      ...snapshotSql(scan.after, params),
    ],
    sessions,
  )}`;
}
const TIMED_SESSIONS =
  "SELECT c.session_id AS session_id,argMaxIf(c.seq,(c.time,c.seq),c.kept) AS last_seq,maxIf(c.time,c.kept) AS time,minIf(c.time,c.kept) AS first,countIf(c.kept) AS hits,countIf(NOT c.kept) AS others,countIf(c.unjudged) AS unjudged,max(c.time) AS latest FROM candidates c GROUP BY c.session_id";

/** A page of sessions with a message the filters match, each at its latest one. */
export function browsePageSql(
  scan: SearchScan,
  sessions: readonly string[] | null,
): Statement {
  const params = scan.params.fork();
  const ids = sessions ? params.add(sessions, "Array(UUID)") : null;
  return {
    sql: pageSql({
      ctes: `candidates AS (${timedCandidatesSql(scan, ids, ["m.kind!='THINKING'"], params)}), placed AS MATERIALIZED (
          SELECT *,hits>0 AS shown,false AS hidden_run,false AS hidden_empty,toString(session_id) AS work FROM (${TIMED_SESSIONS})
        )`,
      rows: "SELECT session_id,last_seq AS seq,NULL AS rank,time,hits,[session_id] AS copies,first FROM placed WHERE shown",
      order: TIMED_ORDER,
      continuation: timedContinuation(scan.after, params),
      limit: params.add(scan.limit + 1, "UInt32"),
    }),
    values: params.values,
  };
}
/**
 * A page of work with messages the filters match, latest first (ADR 0119). Runs and
 * sessions the model never answered are counted instead of shown; a session projected
 * before replies were counted has no such count and is shown.
 */
export function listPageSql(
  scan: ListScan,
  sessions: readonly string[] | null,
): Statement {
  const params = scan.params.fork();
  const ids = sessions ? params.add(sessions, "Array(UUID)") : null;
  const named = scan.scope === "named";
  const run = scan.scope === "work" ? "l.is_run" : "false";
  const empty = named
    ? "false"
    : `(NOT ${run} AND ifNull(a.assistant_message_count=0,false))`;
  return {
    sql: pageSql({
      ctes: `candidates AS (${timedCandidatesSql(scan, ids, [], params)}), per_session AS MATERIALIZED (${TIMED_SESSIONS}), ${PLACES}, placed AS MATERIALIZED (
          SELECT p.session_id AS session_id,p.last_seq AS last_seq,p.time AS time,p.first AS first,p.hits AS hits,p.others AS others,p.unjudged AS unjudged,p.latest AS latest,p.hits>0 AND ${run} AS hidden_run,p.hits>0 AND ${empty} AS hidden_empty,p.hits>0 AND NOT ${run} AND NOT ${empty} AS shown,${rowKeySql(scan, PLACED)} AS work FROM per_session p ${PLACED_JOINS}
        )`,
      rows: `SELECT session_id,last_seq AS seq,NULL AS rank,time,hits,groupArray(session_id) OVER (PARTITION BY work) AS copies,first FROM placed WHERE shown ORDER BY ${TIMED_ORDER} LIMIT 1 BY work`,
      order: TIMED_ORDER,
      continuation: timedContinuation(scan.after, params),
      limit: params.add(scan.limit + 1, "UInt32"),
    }),
    values: params.values,
  };
}
export async function readPage(
  client: TraceReadClient,
  { sql, values }: Statement,
  timeoutMs: number,
): Promise<Found> {
  const { rows } = await client.query(sql, values, { timeoutMs });
  const [totals] = rows;
  if (!totals) throw new Error("The search returned no totals.");
  return {
    totals: totalsSchema.parse(
      wireValue({
        rows: totals.total_rows,
        hits: totals.total_hits,
        as_of: totals.as_of,
        others: totals.total_others,
        unjudged: totals.total_unjudged,
        runs: totals.total_runs,
        empty: totals.total_empty,
      }),
    ),
    rows: rows
      .filter((row) => row.session_id !== null)
      .map((row) => foundRowSchema.parse(wireValue(row))),
  };
}
/** Whether `a` comes before `b` in the order pages are read. */
export function compareFound(a: FoundRow, b: FoundRow): number {
  const text = (left: string, right: string) =>
    left < right ? -1 : left > right ? 1 : 0;
  return (
    (b.rank ?? 0) - (a.rank ?? 0) ||
    (a.rank === null ? text(b.time ?? "", a.time ?? "") : 0) ||
    text(a.session_id, b.session_id) ||
    a.seq - b.seq
  );
}

const inBounds = (
  values: SearchFilters["since"],
  sql: string,
  params: Parameters,
) =>
  values === undefined
    ? []
    : [`arrayExists(bound -> ${sql},${params.add(array(values))})`];
/** Most sessions one unfinished search puts in order for its batches. */
const PICKED_SESSIONS = 10_000;
/** How far a machine's clock may run from the server's before a date misplaces its sessions. */
const CLOCK_SLACK = "INTERVAL 1 DAY";
const pickedSchema = z.object({
  session_id: z.uuid(),
  /** What the sessions of one row share. */
  row_key: z.string(),
  last_activity_at: z.string(),
  sessions: count,
});
export type PickedSession = z.infer<typeof pickedSchema>;
/**
 * The sessions a search covers, newest first and those of one row together, for a search
 * that has to go through them in batches (§7.5). No message is newer than its session's last
 * activity, so `since` leaves the older sessions out. A session can hold messages from before
 * it started, copied or resumed from another, so `until` only puts those that started later
 * at the end. `sessions` counts all of them on every row.
 */
export async function pickSessions(
  client: TraceReadClient,
  scan: TextScan | ListScan,
  dates: Pick<SearchFilters, "since" | "until">,
  timeoutMs: number,
): Promise<PickedSession[]> {
  const params = scan.params.fork();
  const bound = "parseDateTime64BestEffort(bound,6,'UTC')";
  const [started = "true"] = inBounds(
    dates.until,
    `s.started_at<${bound}+${CLOCK_SLACK}`,
    params,
  );
  // Without a session filter, control alone says which sessions there are and when.
  const relation = scan.filter.session.length
    ? "session_details"
    : "session_places";
  const { rows } = await client.query(
    `WITH picked AS MATERIALIZED (
      SELECT s.session_id AS session_id,s.root_session_id AS root_session_id,s.last_activity_at AS last_activity_at,s.root_session_id!=s.session_id AND ifNull(s.parent_relation IN ${RUN_RELATIONS},false) AS is_run,${started} AS in_dates FROM api_ro.${relation} s WHERE ${andSql(
        [
          ...scan.filter.session,
          // An administrator's details keep the emptied header of a purged session.
          ...(relation === "session_details" ? ["s.purged_at IS NULL"] : []),
          ...inBounds(
            dates.since,
            `s.last_activity_at>=${bound}-${CLOCK_SLACK}`,
            params,
          ),
        ],
      )}
    ) SELECT p.session_id AS session_id,${rowKeySql(scan, { session: "p.session_id", work: workSql("p.root_session_id"), isRun: "p.is_run" })} AS row_key,p.last_activity_at AS last_activity_at,count() OVER () AS sessions
    FROM picked p LEFT JOIN (SELECT session_id,copy_key FROM api_ro.session_authors WHERE session_id IN (SELECT root_session_id FROM picked)) r ON r.session_id=p.root_session_id
    ORDER BY max(p.in_dates) OVER (PARTITION BY row_key) DESC,max(p.last_activity_at) OVER (PARTITION BY row_key) DESC,row_key,p.last_activity_at DESC,p.session_id LIMIT ${String(PICKED_SESSIONS)}`,
    params.values,
    { timeoutMs },
  );
  return rows.map((row) => pickedSchema.parse(wireValue(row)));
}

/** Most turns one search reads to say who wrote them, by words and by meaning each. */
const JUDGED_TURNS = 1000;
/** The user turns a scan matches whose author is not recorded, the best or latest of them. */
export async function unjudgedTurns(
  client: TraceReadClient,
  scan: TextScan | ListScan,
  sessions: readonly string[] | null,
  timeoutMs: number,
): Promise<UnjudgedTurn[]> {
  const params = scan.params.fork();
  const text = "query" in scan;
  const matcher = text
    ? matcherSql(scan, params.add(scan.query), params)
    : "api_ro.search_corpus";
  const ids = sessions ? params.add(sessions, "Array(UUID)") : null;
  const unjudged = [
    USER_TURN,
    "m.author IS NULL",
    ...snapshotSql(scan.after, params),
  ];
  const fields =
    "m.message_id AS message_id,m.session_id AS session_id,m.seq AS seq";
  const matches = `SELECT ${fields} FROM ${corpusSql(
    scan,
    matcher,
    unjudged,
    ids,
    text ? `(SELECT session_id FROM ${matcher})` : undefined,
  )} ORDER BY ${text ? "m.rank" : "m.message_time"} DESC,message_id LIMIT ${String(JUDGED_TURNS)}`;
  const nearest =
    text && scan.vector
      ? `SELECT e.message_id AS message_id,e.session_id AS session_id,e.seq AS seq FROM api_ro.message_chunks c JOIN (SELECT ${fields} FROM ${corpusSql(
          scan,
          "api_ro.search_corpus",
          ["m.searchable", ...unjudged],
          ids,
        )}) e ON e.message_id=c.message_id GROUP BY message_id,session_id,seq ORDER BY min(cosineDistance(c.embedding,${params.add(scan.vector, "Array(Float32)")})),message_id LIMIT ${String(JUDGED_TURNS)}`
      : null;
  const { rows } = await client.query(
    nearest
      ? `SELECT DISTINCT message_id,session_id,seq FROM ((${matches}) UNION ALL (${nearest}))`
      : matches,
    params.values,
    { timeoutMs },
  );
  return rows.map((row) => unjudgedTurnSchema.parse(wireValue(row)));
}
const memberSchema = z.object({ name: z.string(), email: z.string() });
type Member = z.infer<typeof memberSchema>;
/** The members who ran a session the caller can see, as `api_ro.users` lists them. */
export async function visibleMembers(
  control: Prisma.TransactionClient,
  caller: CallerContext,
): Promise<Member[]> {
  return z.array(memberSchema).parse(
    await control.$queryRaw`
      SELECT u.name,u.email FROM public."user" u
      WHERE EXISTS (SELECT 1 FROM public.trace_session_control s WHERE s.organization_id=${caller.organizationId} AND s.user_id=u.id AND ${visibleControlSql(caller)})
      ORDER BY u.name,u.email`,
  );
}
/**
 * The runs below sessions the caller can see, newest first and at most `limit` of them: what
 * an agent started, not the forks a person went on from. A hidden id adds none, so a list
 * cannot tell whether a hidden session had any.
 */
export async function sessionRuns(
  control: Prisma.TransactionClient,
  caller: CallerContext,
  ids: readonly string[],
  limit: number,
): Promise<string[]> {
  const visible = visibleControlSql(caller);
  const rows = await control.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE ${descendantsSql(caller, {
      roots: Prisma.sql`s.id=ANY(${[...ids]}::uuid[]) AND ${visible}`,
      children: Prisma.sql`s.parent_relation IN ${Prisma.raw(RUN_RELATIONS)}`,
    })}
    SELECT s.id FROM public.trace_session_control s
    WHERE s.organization_id=${caller.organizationId} AND s.id IN (SELECT d.id FROM descendants d WHERE d.visible AND d.below)
    ORDER BY s.started_at DESC,s.id LIMIT ${limit}`;
  return rows.map((row) => row.id);
}
/** The latest active work of one installation, newest first; a run belongs to its parent's. */
export async function activeSessions(
  control: Prisma.TransactionClient,
  caller: CallerContext,
  installationId: string,
  limit: number,
): Promise<string[]> {
  const rows = await control.$queryRaw<{ id: string }[]>`
    SELECT s.id FROM public.trace_session_control s
    WHERE s.organization_id=${caller.organizationId} AND s.installation_id=${installationId}::uuid
      AND s.status='ACTIVE' AND (s.parent_relation IS NULL OR s.parent_relation='FORK') AND ${visibleControlSql(caller)}
    ORDER BY s.last_activity_at DESC,s.id LIMIT ${limit}`;
  return rows.map((row) => row.id);
}
