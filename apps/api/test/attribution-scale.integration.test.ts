import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTraceClient } from "@agentcommons/traces";
import {
  emptyTraceRow,
  validateTraceRow,
} from "../../../packages/traces/src/rows.js";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { TraceFixtures } from "../../../packages/traces/test/fixtures.js";
import { MetricsFixtures, metricsAt } from "./metrics-fixtures.js";
import { provisionOrganization, releaser } from "./support.js";
import { drainTraceAudit } from "./trace-services.js";
import { TraceAuditProjectionService } from "../src/services/trace-audit-projection.js";
import { requireCaller } from "../src/services/context.js";

// The hosted audit projection stopped on 2026-10-19: attributing one batch of reads derived
// the active windows of every session in the organization from all of its receipts, which
// outgrew the 256 MiB reader limit, and the failed batch held back every later one (ADR 0099).
// This installation has 2,000 sessions of 300 sync receipts each, one every fifteen minutes.
const SESSIONS = 2_000;
const RECEIPTS = 300;
const START = metricsAt(1);
const SESSION_SECONDS = 900;
const { defer, release } = releaser();
let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let org: Awaited<ReturnType<typeof provisionOrganization>>;
let projection: TraceAuditProjectionService;
let writer: ReturnType<typeof createTraceClient>;
let sessions: string[];
let installationId: string;

beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  org = await provisionOrganization(db, "attribution-scale");
  writer = createTraceClient(db.traceConfig);
  defer(() => writer.close());
  const fixtures = new TraceFixtures(db);
  defer(() => fixtures.close());
  const metrics = new MetricsFixtures(db, fixtures);
  projection = new TraceAuditProjectionService({
    prisma: db.prisma,
    audit: db.audit,
    traces: db.traces,
    readers: db.traceReaders,
  });
  installationId = randomUUID();
  sessions = [];
  for (let index = 0; index < SESSIONS; index += 1) {
    const start = new Date(START.getTime() + index * SESSION_SECONDS * 1000);
    sessions.push(
      (
        await metrics.session(org.context, {
          installationId,
          start,
          end: new Date(start.getTime() + RECEIPTS * 2000),
        })
      ).id,
    );
  }
  const caller = requireCaller(org.context);
  // Session i sends a sync receipt every two seconds from its start, as the hook does.
  await writer.command({
    query: `INSERT INTO ingest_receipts (organization_id,session_id,receipt_id,installation_id,api_key_id,user_id,source_pos,sent_at,received_at,behavior,native_event,start_resume,lifecycle_applied,accepted_count,duplicate_count,record_count,byte_count,redaction_count,duration_ms,revision,generation,deleted,fingerprint)
      SELECT {organization:String},arrayElement({sessions:Array(UUID)},toUInt32(intDiv(number,{receipts:UInt64}))+1),generateUUIDv4(),{installation:UUID},{key:String},{user:String},
        toInt64(number % {receipts:UInt64}),
        {start:DateTime64(6,'UTC')}+toIntervalSecond(intDiv(number,{receipts:UInt64})*{session:UInt64}+(number % {receipts:UInt64})*2) AS sent,
        sent,'sync','sync',false,false,1,0,1,100,0,1,1,0,0,repeat('a',64)
      FROM numbers({total:UInt64})`,
    query_params: {
      organization: caller.organizationId,
      sessions,
      receipts: RECEIPTS,
      installation: installationId,
      key: caller.apiKeyId,
      user: caller.userId,
      start: START.toISOString().replace("T", " ").replace("Z", ""),
      session: SESSION_SECONDS,
      total: SESSIONS * RECEIPTS,
    },
    abort_signal: AbortSignal.timeout(120_000),
  });
}, 600_000);
afterAll(release);

/** A successful key-authenticated MCP call from the installation at `time`, queued for projection. */
async function read(
  time: Date,
  action: "get" | "mcp.tools.list",
  installation = installationId,
) {
  const caller = requireCaller(org.context);
  const target = sessions[0] ?? "";
  const row = await db.prisma.auditEvent.create({
    data: {
      organizationId: caller.organizationId,
      id: randomUUID(),
      ts: time,
      requestId: randomUUID(),
      userId: caller.userId,
      apiKeyId: caller.apiKeyId,
      installationId: installation,
      authMethod: "key",
      ip: "fixture",
      transport: "mcp",
      action,
      statusCode: 200,
      durationMs: 1,
      resourceIds: action === "get" ? [target] : [],
      detail: {
        input: {},
        result: action === "get" ? { session_id: target } : {},
      },
    },
  });
  await db.prisma.traceAuditOutbox.create({ data: { auditId: row.id } });
  return row;
}

// @req R-AUD-06
it("attributes a batch of reads from an installation with 600,000 receipts under the reader limits", async () => {
  // The newest session is active from `latest`; its reads come five minutes in, after the
  // key's handshake, and its receipt then is their nearest observation.
  const latest = new Date(
    START.getTime() + (SESSIONS - 1) * SESSION_SECONDS * 1000,
  );
  await read(new Date(latest.getTime() + 60_000), "mcp.tools.list");
  const reads = [];
  for (let index = 0; index < 50; index += 1)
    reads.push(
      await read(new Date(latest.getTime() + 300_000 + index * 1000), "get"),
    );
  await drainTraceAudit(projection);
  expect(await db.prisma.traceAuditOutbox.count()).toBe(0);
  const credited = await creditedSessions(reads.map((row) => row.id));
  expect(credited).toHaveLength(reads.length);
  expect(new Set(credited)).toEqual(new Set([sessions.at(-1)]));
}, 300_000);

/** The session each of the audit events `ids` that was credited is credited to. */
async function creditedSessions(ids: readonly string[]): Promise<string[]> {
  const response = await writer.query({
    query:
      "SELECT session_id FROM session_reads FINAL WHERE audit_id IN {ids:Array(UUID)}",
    query_params: { ids },
    format: "JSONEachRow",
  });
  return (await response.json<{ session_id: string }>()).map(
    (row) => row.session_id,
  );
}

/** Published sessions of one installation, `startEvery` seconds apart, written in bulk. */
async function bulkSessions(
  installation: string,
  options: { count: number; start: Date; startEvery: number; seconds: number },
): Promise<string[]> {
  const caller = requireCaller(org.context);
  const keyId = caller.apiKeyId;
  if (!keyId) throw new Error("Expected a key-authenticated caller.");
  await db.prisma.installation.createMany({
    data: [
      {
        organizationId: caller.organizationId,
        id: installation,
        hostname: "scale",
        osUser: "fixture",
        platform: "linux",
        arch: "x64",
      },
    ],
    skipDuplicates: true,
  });
  const rows = Array.from({ length: options.count }, (_unused, index) => {
    const startedAt = new Date(
      options.start.getTime() + index * options.startEvery * 1000,
    );
    return {
      id: randomUUID(),
      startedAt,
      lastActivityAt: new Date(startedAt.getTime() + options.seconds * 1000),
    };
  });
  await db.prisma.traceSessionControl.createMany({
    data: rows.map((row) => ({
      ...row,
      organizationId: caller.organizationId,
      harness: "CODEX" as const,
      nativeIdentity: row.id,
      harnessSessionId: row.id,
      userId: caller.userId,
      ingestApiKeyId: keyId,
      installationId: installation,
      acceptedRevision: 1n,
      publishedRevision: 1n,
      projectionState: "published",
    })),
  });
  await writer.insert({
    table: "sessions",
    format: "JSONEachRow",
    values: rows.map((row) =>
      validateTraceRow("sessions", {
        ...emptyTraceRow("sessions"),
        organization_id: caller.organizationId,
        session_id: row.id,
        harness: "CODEX",
        harness_session_id: row.id,
        user_id: caller.userId,
        ingest_api_key_id: keyId,
        installation_id: installation,
        cwd: "/fixture",
        started_at: row.startedAt,
        last_activity_at: row.lastActivityAt,
        status: "ACTIVE",
        observed_commits: "null",
        observed_diff_stat: "null",
        assistant_message_count: 1,
        revision: 1n,
        generation: 0n,
        deleted: 0,
        fingerprint: "a".repeat(64),
      }),
    ),
  });
  return rows.map((row) => row.id);
}

/**
 * `count` receipts for each of `ids`, `every` seconds apart from the session's start; every
 * `transitionEvery`-th is a lifecycle receipt, a start and an end in turn, the rest syncs.
 */
async function bulkReceipts(
  installation: string,
  ids: readonly string[],
  options: {
    start: Date;
    startEvery: number;
    count: number;
    every: number;
    transitionEvery: number;
  },
): Promise<void> {
  const caller = requireCaller(org.context);
  await writer.command({
    query: `INSERT INTO ingest_receipts (organization_id,session_id,receipt_id,installation_id,api_key_id,user_id,source_pos,sent_at,received_at,behavior,native_event,start_resume,lifecycle_applied,accepted_count,duplicate_count,record_count,byte_count,redaction_count,duration_ms,revision,generation,deleted,fingerprint)
      SELECT {organization:String},arrayElement({sessions:Array(UUID)},toUInt32(session)+1),generateUUIDv4(),{installation:UUID},{key:String},{user:String},
        toInt64(position),{start:DateTime64(6,'UTC')}+toIntervalSecond(session*{startEvery:UInt64}+position*{every:UInt64}) AS sent,sent,
        multiIf(position%{transitionEvery:UInt64}!=0,'sync',intDiv(position,{transitionEvery:UInt64})%2=0,'start','end') AS event,event,
        event='start' AND position>0,event!='sync',1,0,1,100,0,1,1,0,0,repeat('a',64)
      FROM (SELECT intDiv(number,{count:UInt64}) AS session,number%{count:UInt64} AS position FROM numbers({total:UInt64}))`,
    query_params: {
      organization: caller.organizationId,
      sessions: ids,
      installation,
      key: caller.apiKeyId,
      user: caller.userId,
      start: options.start.toISOString().replace("T", " ").replace("Z", ""),
      startEvery: options.startEvery,
      count: options.count,
      every: options.every,
      transitionEvery: options.transitionEvery,
      total: ids.length * options.count,
    },
    abort_signal: AbortSignal.timeout(120_000),
  });
}

// The hosted projection stopped again on 2026-12-15 (ADR 0115). One installation ran
// hundreds of short sessions beside a few that lasted days, each of those with thousands of
// receipts and many starts and ends, in an organization of about 20,000 sessions. Joining
// every receipt to every earlier transition of its session outgrew the reader limits.
// @req R-AUD-06
it("attributes reads among overlapping sessions that ran for days with thousands of receipts and hundreds of transitions", async () => {
  await bulkSessions(randomUUID(), {
    count: 20_000,
    start: metricsAt(1),
    startEvery: 30,
    seconds: 600,
  });
  const installation = randomUUID();
  // Session i sends a receipt every 90 seconds, 4i seconds after session 0 does, and starts
  // or ends 200 times.
  const long = {
    start: metricsAt(8),
    startEvery: 4,
    count: 10_000,
    every: 90,
    transitionEvery: 50,
  };
  const ids = await bulkSessions(installation, {
    count: 20,
    start: long.start,
    startEvery: long.startEvery,
    seconds: long.count * long.every,
  });
  await bulkReceipts(installation, ids, long);
  // 864 sessions of 47 receipts end within the day before the reads.
  const block = 5_000;
  const readsAt = new Date(long.start.getTime() + block * long.every * 1000);
  const short = {
    start: new Date(readsAt.getTime() - 26 * 3_600_000),
    startEvery: 100,
    count: 47,
    every: 30,
    transitionEvery: 46,
  };
  await bulkReceipts(
    installation,
    await bulkSessions(installation, {
      count: 864,
      start: short.start,
      startEvery: short.startEvery,
      seconds: short.count * short.every,
    }),
    short,
  );
  await read(
    new Date(readsAt.getTime() - 60_000),
    "mcp.tools.list",
    installation,
  );
  // Each read comes with a receipt of session 0, in a block of receipts after a start.
  const reads = [];
  for (let index = 1; index < long.transitionEvery; index += 1)
    reads.push(
      await read(
        new Date(readsAt.getTime() + index * long.every * 1000),
        "get",
        installation,
      ),
    );
  await drainTraceAudit(projection);
  const credited = await creditedSessions(reads.map((row) => row.id));
  expect(credited).toHaveLength(reads.length);
  expect(new Set(credited)).toEqual(new Set([ids[0]]));
}, 300_000);
