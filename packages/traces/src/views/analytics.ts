import { sqlIdentifier, sqlString } from "../client.js";
import { controlTableSql } from "../control.js";
import {
  attributedReadRule,
  attributedReadSql,
  handshakeSql,
  NO_TARGET_SESSION_ID,
  searchReadActions,
  SESSION_READS_TABLE,
} from "../reads.js";
import { sessionReadAggregateColumns } from "@agentcommons/core/sql";
import {
  receiptColumns,
  sessionColumns,
  sessionReadColumns,
} from "../schema.js";
import {
  latestRowsSql,
  liveProjectionSql,
  sessionDetailColumns,
  sessionDetailsSql,
  sessionIdsBound,
  type SessionBound,
  sessionRelationSql,
  traceScopeSql,
  traceView,
  type TraceViewDefinition,
  type TraceViewGrant,
} from "./base.js";

/** Existing product metrics over the same native caller-visible trace relations. */
export function analyticsViews(database: string): TraceViewDefinition[] {
  const db = sqlIdentifier(database);
  const admin = traceScopeSql.admin;
  // The live caller-visible sessions. Views that read only projection columns take the
  // policy-filtered projection rows (no control join; the policy scalar is shared across the
  // query context); the two that need control-owned lifecycle columns take the full relation.
  const projection = `(${liveProjectionSql(database)})`;
  const control = `(${sessionRelationSql(database)})`;
  // Root rollup for the reuse and search-adoption relations (R-DASH-47): a subagent's reads
  // land on its own child session, so a roots-only tile would drop them. `rootmap` credits
  // every session to the topmost ancestor reachable by its raw `parent_session_id` inside
  // the caller-visible projection (a visible root, as `session_details` and `sessionLinks`
  // compute it); the reuse/search aggregates group the stored reads by that root, so a
  // root's flags and call count include its whole subtree and each child row falls to zero.
  // Kept inline, not a second `api_ro` view: the one-query-context rule shares the policy
  // scalar, and `proj` is the single projection text the scan-count guard holds to one pass.
  // `proj` is materialized once (lean columns keep the FINAL merge cheap) and walked up with
  // a bounded ladder of self-joins, not a recursive CTE (which cannot materialize its base
  // and re-runs the projection per level under load); an unmatched parent joins to the zero
  // UUID, so `nullIf` skips it. Real subagent/fork/spawn chains are far shallower than the
  // ladder; a session deeper than it attributes to its highest reachable ancestor.
  const rollupColumns =
    "session_id,parent_session_id,organization_id,started_at,repo_name,user_id,installation_id,harness,purged_at";
  const zeroUuid = `toUUID(${sqlString("00000000-0000-0000-0000-000000000000")})`;
  const rootDepth = 8;
  const rootJoins = Array.from(
    { length: rootDepth },
    (_unused, index) =>
      `LEFT JOIN proj p${String(index + 1)} ON p${String(index + 1)}.session_id=p${String(index)}.parent_session_id`,
  ).join(" ");
  const rootChain = [
    ...Array.from(
      { length: rootDepth },
      (_unused, index) =>
        `nullIf(p${String(rootDepth - index)}.session_id,${zeroUuid})`,
    ),
    "p0.session_id",
  ].join(",");
  // The `proj`/`rootmap` rollup, optionally carrying extra projection columns so a view can
  // sum them per root. The reuse and search relations pass nothing (proj stays lean, keeping
  // the FINAL merge cheap); `metrics_reuse_outcomes` widens proj with the effort/lifecycle
  // columns it rolls up. The self-join ladder and root chain are unchanged, so the existing
  // views' text is byte-identical.
  const rollupCte = (extraColumns = "") =>
    `WITH proj AS MATERIALIZED (SELECT ${rollupColumns}${extraColumns} FROM ${projection}), rootmap AS (SELECT p0.session_id AS session_id,coalesce(${rootChain}) AS root_session_id FROM proj p0 ${rootJoins})`;
  const rollup = rollupCte();
  const definitions: TraceViewDefinition[] = [];
  const add = (name: string, query: string, grant?: TraceViewGrant) => {
    definitions.push(traceView(name, query, grant));
  };
  add("receipt_base", latestRowsSql(database, "ingest_receipts"), "internal");
  add(
    "receipt_redaction_base",
    latestRowsSql(database, "receipt_redactions"),
    "internal",
  );
  add("audit_base", `SELECT * FROM ${db}.audit_events FINAL`, "internal");
  // The active windows of the sessions of a relation `sessions` (session_id,
  // installation_id, harness, started_at) on their installations. A window opens at a
  // session's start, or at a hook receipt sent while the latest transition was a start. It
  // closes at the first transition after it in source order, or after the rule's window
  // length. `bound` narrows the receipts to a session-id set and to those a condition on
  // `r` keeps; the transitions of the named sessions are always read, since the one in
  // force at a receipt and the one that closes its window can lie any distance from it.
  // The receipts are read once and each finds both transitions through a running aggregate
  // over its session, so the cost is a sort, never receipts times transitions (ADR 0115).
  const activeWindowsSql = (
    sessions: string,
    bound?: { sessions: string; receipts: string },
  ) => {
    const lifecycle = "behavior IN ('start','end')";
    const receipts = latestRowsSql(database, "ingest_receipts", {
      columns: {
        session_id: receiptColumns.session_id,
        receipt_id: receiptColumns.receipt_id,
        source_pos: receiptColumns.source_pos,
        sent_at: receiptColumns.sent_at,
        behavior: receiptColumns.behavior,
        lifecycle_applied: receiptColumns.lifecycle_applied,
      },
      sessions: bound?.sessions,
      unchanging: bound ? `r.${lifecycle} OR ${bound.receipts}` : undefined,
    });
    const longest = `INTERVAL ${String(attributedReadRule.windowHours)} HOUR`;
    // An aggregate over no transition yields the zero time, which stands for none.
    const sentAt = (transition: string) =>
      `nullIf(tupleElement(${transition},2),toDateTime64(0,6,'UTC'))`;
    return `SELECT session_id,installation_id,harness,active_from,least(active_from+${longest},coalesce(closed_at,active_from+${longest})) AS active_to FROM (
 SELECT s.session_id AS session_id,s.installation_id AS installation_id,s.harness AS harness,tupleElement(opening,1) AS active_from,tupleElement(opening,2) AS closed_at
 FROM (${sessions}) s LEFT ANY JOIN (
  SELECT session_id,groupArrayIf(tuple(sent_at,${sentAt("next")}),opens) AS receipt_openings,${sentAt("minIf(tuple(source_pos,sent_at),transition)")} AS first_transition FROM (
   SELECT session_id,source_pos,sent_at,transition,opens,minIf(tuple(source_pos,sent_at),transition) OVER (PARTITION BY session_id ORDER BY source_pos DESC,sent_at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS next FROM (
    SELECT session_id,source_pos,sent_at,max(is_transition) AS transition,max(if(is_transition,behavior,in_force)!='end') AS opens FROM (
     SELECT session_id,source_pos,sent_at,behavior,is_transition,tupleElement(maxIf(tuple(source_pos,sent_at,receipt_id,behavior),is_transition) OVER (PARTITION BY session_id ORDER BY sent_at),4) AS in_force FROM (
      SELECT session_id,receipt_id,source_pos,sent_at,behavior,${lifecycle} AS is_transition FROM (${receipts}) WHERE NOT is_transition OR lifecycle_applied))
    GROUP BY session_id,source_pos,sent_at))
  GROUP BY session_id) t ON t.session_id=s.session_id
 ARRAY JOIN arrayPushFront(t.receipt_openings,tuple(s.started_at,t.first_transition)) AS opening)`;
  };
  add(
    "metrics_active_windows",
    `SELECT session_id,installation_id,active_from,active_to FROM (${activeWindowsSql(`SELECT session_id,installation_id,harness,started_at FROM ${projection} WHERE purged_at IS NULL`)})`,
  );
  // The audit row's actor and request columns as every audit-derived view projects them.
  const auditColumns = `a.audit_id AS id,a.ts AS ts,a.user_id AS user_id,a.user_email AS user_email,a.installation_id AS installation_id,a.transport AS transport,a.auth_method AS auth_method,a.action AS action`;
  // The session an audit row is about: its first resource id, else the named result field.
  const auditTarget = (field: string) =>
    `toUUIDOrZero(coalesce(nullIf(arrayElement(a.resource_ids,1),''),JSONExtractString(a.detail,'result',${sqlString(field)})))`;
  const resultIds = `if(notEmpty(a.resource_ids),arrayMap(x->toUUIDOrZero(x),a.resource_ids),arrayMap(x->toUUIDOrZero(JSONExtractString(x)),JSONExtractArrayRaw(a.detail,'result','session_ids')))`;
  add(
    "metrics_reads",
    `WITH visible_sessions AS MATERIALIZED (SELECT session_id,user_id,repo_name,purged_at FROM ${projection}) SELECT ${auditColumns},
 target.session_id AS target_session_id,target.user_id AS target_user_id,target.repo_name AS repo_name,
 arrayFilter(x->x IN (SELECT session_id FROM ${projection} WHERE purged_at IS NULL),${resultIds}) AS result_session_ids,
 top_result.session_id AS top_session_id,top_result.user_id AS top_user_id,
 if(JSONType(a.detail,'result','hits') IN ('Int64','UInt64','Double'),toDecimal256OrNull(JSONExtractRaw(a.detail,'result','hits'),0),NULL) AS hits
 FROM api_ro.audit_base a
 LEFT ANY JOIN visible_sessions target ON a.action='get' AND target.session_id=${auditTarget("session_id")} AND target.purged_at IS NULL
 LEFT ANY JOIN visible_sessions top_result ON top_result.session_id=${auditTarget("top_session_id")} AND top_result.purged_at IS NULL
 WHERE a.status_code BETWEEN 200 AND 299 AND a.action IN ('search','get','sql') AND (a.action!='get' OR target.session_id IS NOT NULL) AND (${admin} OR a.action='get')`,
  );
  // An audit read credited to one session (ADR 0060, amended 2026-09-12): among the
  // sessions on the calling installation active at the read or observed within ten minutes
  // after it, the one whose hook observation (`metrics_active_windows.active_from`: its
  // start, a lifecycle or a sync receipt) is nearest to the read, and only once the same
  // key has completed the MCP handshake on that installation, so a raw tools/call posted by
  // curl is not agent reuse. One row per audit id. This is the one definition of an
  // attribution: the audit projection worker reads it for the rows it just projected,
  // parameterized by their ids (`audit_ids`), and copies them into `session_reads`; every
  // caller-facing reuse relation aggregates that table instead of re-deriving the graph.
  //
  // Everything is derived for those reads alone (ADR 0099, ADR 0115). Only sessions on a
  // read's installation can be credited, and a window that admits a read opened within the
  // rule's window length before it or its observation allowance after it. Such a session was
  // active (its control `last_activity_at` advanced with the receipt that opened the window)
  // after the earliest read's horizon and started before the latest read's; a day either
  // side absorbs client clock skew. Of its receipts only those sent in an hour some read
  // could be admitted from open windows here, and a read meets only the windows that opened
  // in its own hours, however long the sessions and however far apart the reads. Equally near
  // sessions are decided by their id, so a retried flush credits the same one.
  //
  // The batch's reads and the sessions they can be credited to are scalars, which a query
  // evaluates once however often it names them; a CTE of a view is read again per mention.
  const noTarget = `toUUID(${sqlString(NO_TARGET_SESSION_ID)})`;
  const { windowHours, observationAfterSeconds } = attributedReadRule;
  const admittingHours =
    Math.ceil(windowHours + observationAfterSeconds / 3600) + 1;
  const readField = {
    audit: "tupleElement(read,1)",
    installation: "tupleElement(read,2)",
    key: "tupleElement(read,3)",
    ts: "tupleElement(read,4)",
    action: "tupleElement(read,5)",
    target: "tupleElement(read,6)",
    user: "tupleElement(read,7)",
    email: "tupleElement(read,8)",
  };
  // An audit row never changes, so a retried append is dropped by its id rather than by a
  // FINAL merge, which would read every column of every part's key range.
  const batch = `SELECT tuple(a.audit_id,assumeNotNull(a.installation_id),a.api_key_id,a.ts,a.action,if(a.action='get',${auditTarget("session_id")},${noTarget}),a.user_id,a.user_email) AS read FROM ${db}.audit_events a PREWHERE a.audit_id IN {audit_ids:Array(UUID)} WHERE a.organization_id=${traceScopeSql.organization} AND ${attributedReadSql("a")} LIMIT 1 BY a.audit_id`;
  const readInstallations = `(SELECT ${readField.installation} FROM (SELECT arrayJoin(reads) AS read))`;
  const readTimes = `arrayMap(read->${readField.ts},reads)`;
  const latestSessions = latestRowsSql(database, "sessions", {
    columns: {
      session_id: sessionColumns.session_id,
      installation_id: sessionColumns.installation_id,
      harness: sessionColumns.harness,
      started_at: sessionColumns.started_at,
      last_activity_at: sessionColumns.last_activity_at,
    },
  });
  const candidatesScalar = `(SELECT groupArray(tuple(session_id,installation_id,harness,started_at)) FROM (${latestSessions})
  WHERE installation_id IN ${readInstallations} AND last_activity_at>=arrayMin(${readTimes})-INTERVAL ${String(windowHours + 24)} HOUR AND started_at<=arrayMax(${readTimes})+INTERVAL ${String(observationAfterSeconds)} SECOND+INTERVAL 24 HOUR)`;
  const readHours = `SELECT read,arrayJoin(arrayMap(n->toStartOfHour(${readField.ts}-INTERVAL ${String(windowHours)} HOUR)+toIntervalHour(n),range(${String(admittingHours)}))) AS hour FROM (SELECT arrayJoin(reads) AS read)`;
  const candidateWindows = activeWindowsSql(
    "SELECT tupleElement(c,1) AS session_id,tupleElement(c,2) AS installation_id,tupleElement(c,3) AS harness,tupleElement(c,4) AS started_at FROM (SELECT arrayJoin(candidates) AS c)",
    {
      sessions: "(SELECT tupleElement(arrayJoin(candidates),1) AS session_id)",
      receipts: `toStartOfHour(r.sent_at) IN (SELECT hour FROM (${readHours}))`,
    },
  );
  const nearest = `tuple(abs(dateDiff('second',w.active_from,${readField.ts})),w.session_id)`;
  add(
    "attributed_reads",
    `WITH (SELECT groupArray(read) FROM (${batch})) AS reads,${candidatesScalar} AS candidates
 SELECT ${readField.audit} AS audit_id,argMin(w.session_id,${nearest}) AS session_id,${readField.ts} AS read_at,${readField.action} AS action,${readField.target} AS target_session_id,${readField.user} AS reader_user_id,${readField.email} AS reader_email,argMin(w.harness,${nearest}) AS reader_harness
 FROM (${readHours}) r
 JOIN (SELECT h.installation_id AS installation_id,h.api_key_id AS api_key_id,min(h.ts) AS first_ts FROM ${db}.audit_events h WHERE h.organization_id=${traceScopeSql.organization} AND ${handshakeSql("h")} AND h.installation_id IN ${readInstallations} GROUP BY h.installation_id,h.api_key_id) k ON k.installation_id=${readField.installation} AND k.api_key_id=${readField.key}
 JOIN (${candidateWindows}) w ON w.installation_id=${readField.installation} AND toStartOfHour(w.active_from)=r.hour AND ${readField.ts}>=w.active_from-INTERVAL ${String(observationAfterSeconds)} SECOND AND ${readField.ts}<w.active_to
 WHERE ${readField.ts}>=k.first_ts
 GROUP BY read`,
  );
  // Native row policies fence organization, retention and source/target visibility; the
  // organization predicate only narrows the scan to the caller's primary-key range.
  const reads = `SELECT ${Object.keys(sessionReadColumns).map(sqlIdentifier).join(",")} FROM ${db}.${sqlIdentifier(SESSION_READS_TABLE)} FINAL WHERE organization_id=${traceScopeSql.organization}`;
  // The target's owner comes from its latest projection row, two columns wide, under the same
  // policy scalar as every other read of this query; only the cross-user aggregates ask for it.
  const owners = latestRowsSql(database, "sessions", {
    columns: {
      organization_id: sessionColumns.organization_id,
      session_id: sessionColumns.session_id,
      user_id: sessionColumns.user_id,
    },
  });
  const edgeCondition = (alias: string) =>
    `${alias}.action='get' AND ${alias}.target_session_id!=${alias}.session_id AND ${alias}.target_session_id!=${noTarget}`;
  const edgeRows = (owner: boolean) =>
    `SELECT r.session_id AS source_session_id,r.target_session_id AS target_session_id,r.read_at AS read_at,r.reader_user_id AS reader_user_id,r.reader_email AS reader_email,r.reader_harness AS reader_harness,r.audit_id AS audit_id${owner ? ",coalesce(t.user_id,'') AS target_user_id" : ""} FROM (${reads}) r${owner ? ` LEFT ANY JOIN (${owners}) t ON t.session_id=r.target_session_id` : ""} WHERE ${edgeCondition("r")}`;
  add(
    "reuse_edges",
    `SELECT source_session_id,target_session_id,read_at,reader_user_id,reader_email,reader_harness,audit_id FROM (${edgeRows(false)})`,
  );
  // The aggregate behind `session_reuse`: distinct reading sessions per target plus the
  // reader columns, which cost the target-owner lookup (`sessions` counts without it).
  const reuseByTarget = `SELECT target_session_id AS session_id,uniqExact(source_session_id) AS reuse_count,uniqExact(reader_user_id) AS unique_readers,uniqExactIf(source_session_id,reader_user_id!=target_user_id) AS cross_user_reuse_count,max(read_at) AS last_reused_at FROM (${edgeRows(true)}) GROUP BY target_session_id`;
  add(
    "session_reuse",
    `SELECT s.session_id AS session_id,coalesce(r.reuse_count,toUInt64(0)) AS reuse_count,coalesce(r.unique_readers,toUInt64(0)) AS unique_readers,coalesce(r.cross_user_reuse_count,toUInt64(0)) AS cross_user_reuse_count,r.last_reused_at AS last_reused_at FROM ${projection} s LEFT ANY JOIN (${reuseByTarget}) r ON r.session_id=s.session_id WHERE s.purged_at IS NULL`,
  );
  // One pass over the edges: each edge is credited to its target as incoming and to its
  // source as outgoing, then aggregated per member.
  add(
    "member_impact",
    `SELECT s.user_id AS user_id,uniqExactIf(s.session_id,e.side='in') AS sessions_reused_by_others,uniqExactIf(e.reader_user_id,e.side='in') AS distinct_readers,uniqExactIf(tuple(e.source_session_id,e.target_session_id),e.side='out') AS reuses_made
 FROM ${projection} s LEFT JOIN (SELECT source_session_id,target_session_id,reader_user_id,tupleElement(credit,1) AS side,tupleElement(credit,2) AS session_id FROM (${edgeRows(false)}) ARRAY JOIN [('in',target_session_id),('out',source_session_id)] AS credit) e ON e.session_id=s.session_id WHERE s.purged_at IS NULL GROUP BY s.user_id`,
  );
  // One pass over the stored reads, rolled up to root: any edge in a root's subtree marks it
  // reused, an edge to another member's session marks it cross-user, any stored read is a
  // qualifying call (the policy already drops gets of hidden targets). Reads are grouped by
  // the reading session's root (`rootmap`), so a root's flags include its subagents' reads
  // and each child row is zero; `parent_session_id` stays the projection's raw parent, null
  // only for a true root (R-DASH-47). Roots-only readers select each root once, with its
  // whole subtree.
  add(
    "metrics_reuse_sessions",
    `${rollup} SELECT s.session_id AS session_id,s.organization_id AS organization_id,s.started_at AS started_at,s.repo_name AS repo_name,s.user_id AS user_id,s.installation_id AS installation_id,s.parent_session_id AS parent_session_id,toUInt8(coalesce(f.reused,0)) AS reused,toUInt8(coalesce(f.cross_user_reused,0)) AS cross_user_reused,if(${admin},toUInt8(coalesce(f.memory_assisted,0)),NULL) AS memory_assisted FROM proj s LEFT ANY JOIN (SELECT ro.root_session_id AS session_id,max(${edgeCondition("r")}) AS reused,maxIf(coalesce(t.user_id,'')!=r.reader_user_id,${edgeCondition("r")}) AS cross_user_reused,toUInt8(1) AS memory_assisted FROM (${reads}) r JOIN rootmap ro ON ro.session_id=r.session_id LEFT ANY JOIN (${owners}) t ON t.session_id=r.target_session_id GROUP BY ro.root_session_id) f ON f.session_id=s.session_id WHERE s.purged_at IS NULL`,
  );
  // Root sessions only, like the dashboard's reuse-rate tile: a subagent run and its reads
  // count inside the root that spawned it (rolled up in metrics_reuse_sessions above).
  add(
    "metrics_reuse_weekly",
    `SELECT toDate(toStartOfWeek(started_at,1,'UTC')) AS week,count() AS sessions,countIf(reused) AS reuse_sessions,countIf(cross_user_reused) AS cross_user_reuse_sessions,toFloat64(countIf(reused))/nullIf(count(),0) AS reuse_rate,toFloat64(countIf(cross_user_reused))/nullIf(count(),0) AS cross_user_reuse_rate FROM api_ro.metrics_reuse_sessions WHERE parent_session_id IS NULL GROUP BY week`,
  );
  add(
    "metrics_health",
    `SELECT s.session_id AS session_id,s.started_at AS started_at,s.last_activity_at AS last_activity_at,s.repo_name AS repo_name,s.harness AS harness,s.user_id AS user_id,s.installation_id AS installation_id,toBool(h.authorization_blocked) AS authorization_blocked FROM ${control} s JOIN ${controlTableSql(database, "metrics_health")} h ON h.organization_id=s.organization_id AND h.session_id=s.session_id WHERE ${admin} AND s.purged_at IS NULL`,
  );
  add(
    "metrics_capture",
    `SELECT DISTINCT m.raw_record_id AS raw_record_id,s.session_id AS session_id,s.started_at AS started_at,s.repo_name AS repo_name,m.timestamp AS timestamp,m.received_at AS received_at,dateDiff('microsecond',m.timestamp,m.received_at)/1000000.0 AS latency_seconds FROM api_ro.message_metadata m JOIN ${projection} s ON s.session_id=m.session_id WHERE ${admin} AND s.purged_at IS NULL AND m.raw_record_id IS NOT NULL AND m.timestamp IS NOT NULL`,
  );
  add(
    "metrics_activity",
    `SELECT b.session_id AS session_id,b.installation_id AS installation_id,b.received_at AS received_at,s.repo_name AS repo_name FROM api_ro.receipt_base b JOIN ${projection} s ON s.session_id=b.session_id WHERE ${admin} AND s.purged_at IS NULL`,
  );
  add(
    "metrics_redaction",
    `SELECT e.policy_id AS policy_id,e.count AS count,b.received_at AS created_at,s.repo_name AS repo_name FROM api_ro.receipt_redaction_base e JOIN ${projection} s ON s.session_id=e.session_id JOIN api_ro.receipt_base b ON b.organization_id=e.organization_id AND b.receipt_id=e.receipt_id WHERE ${admin}`,
  );
  add(
    "metrics_members",
    `SELECT member_count FROM ${controlTableSql(database, "metrics_members")} WHERE organization_id=${traceScopeSql.organization} AND ${admin}`,
  );
  add(
    "audit_sources",
    `SELECT a.audit_id AS audit_id,tupleElement(argMin(tuple(s.repo_name),tuple(-toUnixTimestamp64Micro(w.active_from),s.session_id)),1) AS repo_name
 FROM api_ro.audit_base a JOIN api_ro.metrics_active_windows w ON w.installation_id=a.installation_id AND a.ts>=w.active_from AND a.ts<w.active_to JOIN ${projection} s ON s.session_id=w.session_id GROUP BY a.audit_id`,
    "internal",
  );
  add(
    "metrics_usage",
    `WITH reads AS MATERIALIZED (SELECT * FROM api_ro.metrics_reads), followthrough AS (SELECT a.id AS id,count(g.id)>0 AS followed_through FROM reads a LEFT JOIN reads g ON g.action='get' AND g.user_id=a.user_id AND isNotDistinctFrom(g.installation_id,a.installation_id) AND g.ts>a.ts AND g.ts<=a.ts+INTERVAL 10 MINUTE AND has(a.result_session_ids,g.target_session_id) GROUP BY a.id) SELECT a.id AS id,a.ts AS ts,a.user_id AS user_id,a.installation_id AS installation_id,a.transport AS transport,a.auth_method AS auth_method,a.action AS action,coalesce(source.repo_name,a.repo_name,top_result.repo_name) AS repo_name,a.hits AS hits,
 (a.top_user_id IS NOT NULL AND a.top_user_id!=a.user_id) AS cross_user_hit,
 coalesce(f.followed_through,false) AS followed_through
 FROM reads a LEFT JOIN followthrough f ON f.id=a.id LEFT JOIN api_ro.audit_sources source ON source.audit_id=a.id LEFT ANY JOIN ${projection} top_result ON top_result.session_id=a.top_session_id WHERE ${admin}`,
  );
  add(
    "metrics_mcp_calls",
    `SELECT a.audit_id AS id,a.ts AS ts,multiIf(a.action='sessions.visibility','set_visibility',a.action='sessions.purge','purge',a.action='audit.list','audit',a.action='mcp.call',JSONExtractString(a.detail,'input','name'),a.action) AS action,source.repo_name AS repo_name FROM api_ro.audit_base a LEFT JOIN api_ro.audit_sources source ON source.audit_id=a.audit_id
 WHERE ${admin} AND a.transport='mcp' AND (a.action IN ('search','get','sql','sessions.visibility','sessions.purge','audit.list','status') OR (a.action='mcp.call' AND JSONExtractString(a.detail,'input','name') IN ('search','get','sql','set_visibility','purge','audit','status')))`,
  );
  add(
    "metrics_dashboard",
    `SELECT a.audit_id AS id,a.ts AS ts,a.user_id AS user_id,a.action AS action,coalesce(target.repo_name,source.repo_name) AS repo_name FROM api_ro.audit_base a LEFT ANY JOIN ${projection} target ON target.session_id=toUUIDOrZero(coalesce(nullIf(arrayElement(a.resource_ids,1),''),nullIf(JSONExtractString(a.detail,'result','session_id'),''),JSONExtractString(a.detail,'result','top_session_id'))) AND target.purged_at IS NULL LEFT JOIN api_ro.audit_sources source ON source.audit_id=a.audit_id WHERE ${admin} AND a.auth_method='cookie' AND a.transport IN ('rest','web') AND a.status_code BETWEEN 200 AND 299`,
  );
  add(
    "metrics_own_zero_results",
    `SELECT audit_id AS search_id,ts AS searched_at,JSONExtractString(detail,'input','query') AS query FROM api_ro.audit_base WHERE user_id=${traceScopeSql.user} AND action='search' AND status_code=200 AND JSONExtractRaw(detail,'result','hits')='0' AND JSONType(detail,'input','query')='String'`,
  );
  // Pairs of visible sessions by different members on one repository within thirty days.
  const pairJoin = `FROM ${projection} s JOIN ${projection} other ON other.purged_at IS NULL AND other.session_id!=s.session_id AND other.repo_name=s.repo_name AND other.user_id!=s.user_id AND abs(dateDiff('second',other.started_at,s.started_at))<=2592000`;
  add(
    "outcome_duplicates",
    `SELECT DISTINCT session_id FROM (SELECT s.session_id AS session_id ${pairJoin} WHERE s.purged_at IS NULL AND s.first_prompt IS NOT NULL AND other.first_prompt IS NOT NULL AND 1-ngramDistanceUTF8(s.first_prompt,other.first_prompt)>0.6 UNION ALL SELECT s.session_id AS session_id ${pairJoin} JOIN api_ro.session_embeddings a ON a.session_id=s.session_id JOIN api_ro.session_embeddings b ON b.session_id=other.session_id WHERE s.purged_at IS NULL AND 1-cosineDistance(a.embedding,b.embedding)>0.6)`,
    "internal",
  );
  const command = `coalesce(nullIf(JSONExtractString(call.tool_input,'command'),''),JSONExtractString(call.tool_input,'cmd'))`;
  const messages = `(${latestRowsSql(database, "messages")})`;
  add(
    "outcome_reruns",
    `SELECT DISTINCT session_id FROM (SELECT session_id,command FROM (SELECT call.session_id AS session_id,call.message_id AS message_id,${command} AS command,tupleElement(argMin(tuple(result.content),tuple(result.seq,result.message_id)),1) AS result_content FROM ${messages} call LEFT JOIN ${messages} result ON result.session_id=call.session_id AND result.tool_use_id=call.tool_use_id AND result.kind='TOOL_RESULT' AND result.seq>call.seq WHERE call.kind='TOOL_USE' GROUP BY call.session_id,call.message_id,command) WHERE match(command,'(?i)(^|[[:space:];&|])(test|build|pytest|vitest|jest|tsc|make)([[:space:];&|]|$)') AND match(coalesce(result_content,''),'(?i)(^|[^a-z])(failed|failure|error|exit code[ :]+[1-9][0-9]*)([^a-z]|$)') GROUP BY session_id,command HAVING uniqExact(message_id)>=2)`,
    "internal",
  );
  add(
    "metrics_outcomes",
    `SELECT s.session_id AS session_id,s.started_at AS started_at,s.repo_name AS repo_name,i.tools_enabled AS tools_enabled,s.tool_call_count AS tool_call_count,toDecimal256(s.input_tokens,0)+toDecimal256(s.output_tokens,0) AS tokens,greatest(0,dateDiff('microsecond',s.started_at,coalesce(s.ended_at,s.last_activity_at))/1000000.0) AS duration_seconds,(s.ended_at IS NOT NULL AND JSONLength(s.observed_commits)>0) AS observed_commit,d.session_id IS NOT NULL AS near_duplicate,r.session_id IS NOT NULL AS rerun_loop FROM ${control} s JOIN api_ro.installations i ON i.installation_id=s.installation_id LEFT JOIN api_ro.outcome_duplicates d ON d.session_id=s.session_id LEFT JOIN api_ro.outcome_reruns r ON r.session_id=s.session_id WHERE ${admin} AND s.purged_at IS NULL`,
  );
  // Reuse against outcomes (R-DASH-48): per visible session, the root-rolled reuse flags
  // (`reused`, `cross_user_reused`, as `metrics_reuse_sessions` computes them) beside the
  // session's outcome proxies, so a caller can split "reused vs not" cohorts and compare.
  // One row per session; `parent_session_id` is the projection's raw parent (NULL for a true
  // root), so a roots-only reader (`parent_session_id IS NULL`) compares whole task trees.
  // Effort proxies (`tokens`, `tool_call_count`, `message_count`) are summed over the root's
  // subtree, the same "sums stay totals" convention the dashboard uses; `duration_seconds` is
  // the root's own start-to-end span; `completed` is the reliable clean-finish proxy
  // (`ended_at IS NOT NULL`), since `end_reason` is open harness free-text, not a category.
  // `rerun_loop` is admin-only (`if(admin,…,NULL)`, like `memory_assisted`): rolled up from
  // the internal `outcome_reruns` view, its subquery guarded by the admin scalar so a member
  // never scans the corpus for it, and column pruning drops it when a caller does not select
  // it. This is an observational comparison, not a controlled test: reusers may differ
  // systematically, so the field text frames the delta as association, not causation.
  const outcomeColumns =
    ",tool_call_count,message_count,input_tokens,output_tokens,ended_at,last_activity_at";
  add(
    "metrics_reuse_outcomes",
    `${rollupCte(outcomeColumns)}, sums AS (SELECT ro.root_session_id AS session_id,sum(p.tool_call_count) AS tool_call_count,sum(p.message_count) AS message_count,sum(toInt64(p.input_tokens)+toInt64(p.output_tokens)) AS tokens FROM proj p JOIN rootmap ro ON ro.session_id=p.session_id GROUP BY ro.root_session_id), reruns AS (SELECT ro.root_session_id AS session_id,max(toUInt8(rr.session_id IS NOT NULL)) AS rerun_loop FROM rootmap ro JOIN api_ro.outcome_reruns rr ON rr.session_id=ro.session_id WHERE ${admin} GROUP BY ro.root_session_id) SELECT s.session_id AS session_id,s.organization_id AS organization_id,s.started_at AS started_at,s.repo_name AS repo_name,s.user_id AS user_id,s.harness AS harness,s.parent_session_id AS parent_session_id,toUInt8(coalesce(f.reused,0)) AS reused,toUInt8(coalesce(f.cross_user_reused,0)) AS cross_user_reused,greatest(0,dateDiff('microsecond',s.started_at,coalesce(s.ended_at,s.last_activity_at))/1000000.0) AS duration_seconds,coalesce(g.tokens,toInt64(0)) AS tokens,coalesce(g.tool_call_count,toUInt64(0)) AS tool_call_count,coalesce(g.message_count,toUInt64(0)) AS message_count,toUInt8(s.ended_at IS NOT NULL) AS completed,if(${admin},toUInt8(coalesce(rl.rerun_loop,0)),NULL) AS rerun_loop FROM proj s LEFT ANY JOIN (SELECT ro.root_session_id AS session_id,max(${edgeCondition("r")}) AS reused,maxIf(coalesce(t.user_id,'')!=r.reader_user_id,${edgeCondition("r")}) AS cross_user_reused FROM (${reads}) r JOIN rootmap ro ON ro.session_id=r.session_id LEFT ANY JOIN (${owners}) t ON t.session_id=r.target_session_id GROUP BY ro.root_session_id) f ON f.session_id=s.session_id LEFT ANY JOIN sums g ON g.session_id=s.session_id LEFT ANY JOIN reruns rl ON rl.session_id=s.session_id WHERE s.purged_at IS NULL`,
  );
  // Search adoption (ADR 0067): the `search` and `sql` reads credited to a session while it
  // was active, from the same attributed reads as reuse, rolled up to root (R-DASH-47) so a
  // root's call count sums its subagents' reads and each child row is zero. Transcript tool
  // names play no part, so the count does not depend on how a user aliased the MCP server.
  // `parent_session_id` stays the projection's raw parent, null only for a true root.
  add(
    "metrics_search_sessions",
    `${rollup} SELECT s.session_id AS session_id,s.started_at AS started_at,s.repo_name AS repo_name,s.harness AS harness,s.user_id AS user_id,s.parent_session_id AS parent_session_id,coalesce(t.calls,toUInt64(0)) AS agentcommons_search_calls,greatest(toInt64(coalesce(t.calls,0))-1,0) AS repeat_agentcommons_search_calls FROM proj s LEFT ANY JOIN (SELECT ro.root_session_id AS session_id,count() AS calls FROM (${reads}) r JOIN rootmap ro ON ro.session_id=r.session_id WHERE r.action IN (${searchReadActions.map(sqlString).join(",")}) GROUP BY ro.root_session_id) t ON t.session_id=s.session_id WHERE s.purged_at IS NULL`,
  );
  // One pass over the stored reads for the `sessions` columns they feed: every read is
  // credited to the session that made it ('out': its search/sql calls and the distinct
  // sessions it read) and every edge also to the session it read ('in': `reuse_count`),
  // then aggregated per session. Column order follows `sessionReadAggregateColumns`.
  const side = `tupleElement(credit,1)`;
  // `sessions` bounds the stored reads to those a named session made or received; a read
  // between a named and an unnamed session also yields the unnamed side's group, which no
  // bounded details row joins.
  const readsBySession = (sessions?: SessionBound) =>
    `SELECT tupleElement(credit,2) AS session_id,uniqExactIf(r.session_id,${side}='in') AS reuse_count,countIf(${side}='out' AND r.action IN (${searchReadActions.map(sqlString).join(",")})) AS agentcommons_search_calls,uniqExactIf(r.target_session_id,${side}='out' AND ${edgeCondition("r")}) AS reuses_made FROM (${reads}${sessions ? ` AND (session_id IN ${sessions.set} OR target_session_id IN ${sessions.set})` : ""}) r ARRAY JOIN [('in',r.target_session_id),('out',r.session_id)] AS credit WHERE ${side}='out' OR ${edgeCondition("r")} GROUP BY session_id`;
  const sessionsSql = (sessions?: SessionBound) =>
    `SELECT ${sessionDetailColumns.map((name) => `d.${sqlIdentifier(name)} AS ${sqlIdentifier(name)}`).join(",")},${sessionReadAggregateColumns.map((name) => `coalesce(r.${name},toUInt64(0)) AS ${name}`).join(",")} FROM (${sessionDetailsSql(database, sessions)}) d LEFT ANY JOIN (${readsBySession(sessions)}) r ON r.session_id=d.session_id`;
  // One query context: session details, the file and child aggregates and the read
  // aggregate all read the caller's control once through the shared policy scalar.
  add("sessions", sessionsSql());
  // `sessions` for the sessions a read names (ADR 0111): every scan bounded to them.
  add("sessions_by_id", sessionsSql(sessionIdsBound("session_ids")));
  return definitions;
}
