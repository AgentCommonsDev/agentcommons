import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ClickHouseError,
  createTraceClient,
  type TraceReaders,
} from "@agentcommons/traces";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { TraceFixtures } from "../../../packages/traces/test/fixtures.js";
import { MetricsFixtures, metricsAt } from "./metrics-fixtures.js";
import { provisionOrganization, releaser } from "./support.js";
import { drainTraceAudit } from "./trace-services.js";
import { TraceAuditProjectionService } from "../src/services/trace-audit-projection.js";
import { requireCaller } from "../src/services/context.js";

const { defer, release } = releaser();
let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let org: Awaited<ReturnType<typeof provisionOrganization>>;
let writer: ReturnType<typeof createTraceClient>;
let installationId: string;
const start = metricsAt(7, 9);

beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  org = await provisionOrganization(db, "attribution-limits");
  writer = createTraceClient(db.traceConfig);
  defer(() => writer.close());
  const fixtures = new TraceFixtures(db);
  defer(() => fixtures.close());
  const session = await new MetricsFixtures(db, fixtures).session(org.context, {
    start,
    end: metricsAt(7, 12),
  });
  installationId = session.installationId;
  await queue(start, "mcp.tools.list");
  await drainTraceAudit(projectionWith(db.traceReaders));
});
afterAll(release);
afterEach(() => vi.restoreAllMocks());

/** An audit row of a successful MCP call from the session's installation, queued for projection. */
async function queue(
  ts: Date,
  action: "search" | "mcp.tools.list" | "ingest" = "search",
): Promise<string> {
  const caller = requireCaller(org.context);
  const id = randomUUID();
  await db.prisma.auditEvent.create({
    data: {
      organizationId: caller.organizationId,
      id,
      ts,
      requestId: randomUUID(),
      userId: caller.userId,
      apiKeyId: caller.apiKeyId,
      installationId,
      authMethod: "key",
      ip: "fixture",
      transport: "mcp",
      action,
      statusCode: 200,
      durationMs: 1,
      detail: { input: {}, result: { hits: 0 } },
    },
  });
  await db.prisma.traceAuditOutbox.create({ data: { auditId: id } });
  return id;
}
async function queueReads(count: number): Promise<string[]> {
  const ids = [];
  for (let index = 0; index < count; index += 1)
    ids.push(await queue(new Date(start.getTime() + 60_000 + index * 1000)));
  return ids;
}

const limitError = (code: "159" | "241") =>
  new ClickHouseError({ message: "limit exceeded", code, type: "LIMIT" });

/** The real readers, except that `fail` may answer a query by the audit ids it names. */
function failingReaders(
  fail: (auditIds: readonly string[] | null) => void,
): Pick<TraceReaders, "read"> {
  return {
    read: (caller, operation) =>
      db.traceReaders.read(caller, (client) =>
        operation({
          ...client,
          query: (sql, parameters) => {
            const ids = parameters?.ids;
            fail(Array.isArray(ids) ? ids.map(String) : null);
            return client.query(sql, parameters);
          },
        }),
      ),
  };
}
function projectionWith(
  readers: Pick<TraceReaders, "read">,
  onError: (error: Error) => void = () => {
    throw new Error("No read was expected to stay unattributed.");
  },
) {
  return new TraceAuditProjectionService({
    prisma: db.prisma,
    audit: db.audit,
    traces: db.traces,
    readers,
    onError,
  });
}
async function idsIn(
  table: "audit_events" | "session_reads",
  ids: readonly string[],
): Promise<Set<string>> {
  const response = await writer.query({
    query: `SELECT audit_id FROM ${table} FINAL WHERE audit_id IN {ids:Array(UUID)}`,
    query_params: { ids },
    format: "JSONEachRow",
  });
  return new Set(
    (await response.json<{ audit_id: string }>()).map((row) => row.audit_id),
  );
}
const queued = () => db.prisma.traceAuditOutbox.count();
async function lastProjection() {
  const row = await db.prisma.auditEvent.findFirstOrThrow({
    where: { action: "audit.projection", statusCode: 200 },
    orderBy: { id: "desc" },
  });
  return row.detail;
}

// @req R-AUD-07
it("splits a batch that hits a reader limit and leaves only the read that fails alone unattributed", async () => {
  const ids = await queueReads(150);
  const poison = ids[70] ?? "";
  const sizes: number[] = [];
  const errors: string[] = [];
  const projection = projectionWith(
    failingReaders((batch) => {
      if (!batch) return;
      sizes.push(batch.length);
      if (batch.includes(poison)) throw limitError("241");
    }),
    (error) => errors.push(error.message),
  );
  expect(await projection.flush()).toBe(150);
  expect(await queued()).toBe(0);
  expect(await idsIn("audit_events", ids)).toEqual(new Set(ids));
  expect(await idsIn("session_reads", ids)).toEqual(
    new Set(ids.filter((id) => id !== poison)),
  );
  // One page of 100 became ten of 10, and the one that failed again ten single reads.
  expect(sizes.sort((a, b) => b - a)).toEqual([
    100,
    50,
    ...Array<number>(10).fill(10),
    ...Array<number>(10).fill(1),
  ]);
  expect(await lastProjection()).toEqual({
    projected: 150,
    attributed: 149,
    unattributed: { READ_MEMORY_LIMIT: [poison] },
  });
  expect(errors).toEqual([
    `The audit projection left 1 read(s) unattributed (READ_MEMORY_LIMIT): ${poison}.`,
  ]);
});

// @req R-AUD-07
it("retries the whole batch when the database fails for a reason other than a limit, or no longer answers", async () => {
  const ids = await queueReads(3);
  const down = projectionWith(
    failingReaders(() => {
      throw new Error("socket hang up");
    }),
  );
  await expect(down.flush()).rejects.toMatchObject({ audited: true });
  // Every read runs out of time, the trivial one included: nothing is judged.
  const silent = projectionWith(
    failingReaders(() => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }),
  );
  await expect(silent.flush()).rejects.toMatchObject({ audited: true });
  expect(await queued()).toBe(3);
  expect(await idsIn("session_reads", ids)).toEqual(new Set());
  expect(await projectionWith(db.traceReaders).flush()).toBe(3);
  expect(await idsIn("session_reads", ids)).toEqual(new Set(ids));
});

// @req R-AUD-07
it("settles some reads in every flush and drains the outbox when every attribution runs out of time", async () => {
  const other = await queue(start, "ingest");
  const ids = await queueReads(40);
  // Each attribution query costs the reader's five seconds.
  let elapsed = 0;
  const now = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => now() + elapsed);
  const unattributed: string[] = [];
  const projection = projectionWith(
    failingReaders((batch) => {
      if (!batch) return;
      elapsed += 5_000;
      throw limitError("159");
    }),
    (error) => unattributed.push(error.message),
  );
  // Forty reads, then four, then one: the third query is judged and the budget is spent.
  expect(await projection.flush()).toBe(2);
  expect(await queued()).toBe(39);
  expect(await idsIn("audit_events", [other])).toEqual(new Set([other]));
  await projection.drain(Infinity);
  expect(await queued()).toBe(0);
  expect(await idsIn("audit_events", ids)).toEqual(new Set(ids));
  expect(await idsIn("session_reads", ids)).toEqual(new Set());
  for (const id of ids)
    expect(unattributed.filter((message) => message.includes(id))).toHaveLength(
      1,
    );
});

// @req R-AUD-07
it("settles a read in a flush whose queries alone outlast its time budget", async () => {
  const ids = await queueReads(100);
  let elapsed = 0;
  const now = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => now() + elapsed);
  const projection = projectionWith(
    failingReaders((batch) => {
      // The publication fence and the query together: the budget ends before a single read.
      elapsed += 8_000;
      if (batch && batch.length > 1) throw limitError("159");
    }),
  );
  expect(await projection.flush()).toBe(1);
  expect(await queued()).toBe(99);
  await drainTraceAudit(projectionWith(db.traceReaders));
  expect(await idsIn("session_reads", ids)).toEqual(new Set(ids));
});

// @req R-AUD-07
it("stores no attribution of a flush that fails on a later page", async () => {
  const ids = await queueReads(150);
  let attributions = 0;
  const projection = projectionWith(
    failingReaders((batch) => {
      if (batch && ++attributions === 2) throw new Error("socket hang up");
    }),
  );
  await expect(projection.flush()).rejects.toMatchObject({ audited: true });
  expect(attributions).toBe(2);
  expect(await idsIn("session_reads", ids)).toEqual(new Set());
  await drainTraceAudit(projectionWith(db.traceReaders));
  expect(await idsIn("session_reads", ids)).toEqual(new Set(ids));
});

const namedSchema = z.object({
  unattributed: z.object({ READ_MEMORY_LIMIT: z.array(z.uuid()) }),
});
/** The reads each audit row of `action` written since `since` names as unattributed. */
async function named(action: string, since: Date): Promise<string[][]> {
  const rows = await db.prisma.auditEvent.findMany({
    where: { action, ts: { gte: since } },
    orderBy: { id: "asc" },
  });
  return rows.flatMap((row) => {
    const detail = namedSchema.safeParse(row.detail);
    return detail.success ? [detail.data.unattributed.READ_MEMORY_LIMIT] : [];
  });
}

// @req R-AUD-07
it("names every unattributed read in audit rows that hold them all, in a flush and in the backfill", async () => {
  const since = new Date();
  const ids = await queueReads(230);
  const errors: string[] = [];
  const projection = projectionWith(
    failingReaders((batch) => {
      if (batch) throw limitError("241");
    }),
    (error) => errors.push(error.message),
  );
  await projection.drain(Infinity);
  expect(await queued()).toBe(0);
  const flushed = await named("audit.projection", since);
  expect(flushed.map((page) => page.length)).toEqual([100, 100, 30]);
  expect(new Set(flushed.flat())).toEqual(new Set(ids));
  expect(errors).toHaveLength(3);

  await projection.backfill();
  const history = await named("audit.projection.backfill", since);
  expect(Math.max(...history.map((page) => page.length))).toBe(100);
  const failed = new Set(history.flat());
  for (const id of ids) expect(failed).toContain(id);
  const last = await db.prisma.auditEvent.findFirstOrThrow({
    where: { action: "audit.projection.backfill" },
    orderBy: { id: "desc" },
  });
  expect(last.detail).toEqual({
    organizations: expect.any(Number) as number,
    attributed: 0,
    unattributed_reads: failed.size,
  });
});
