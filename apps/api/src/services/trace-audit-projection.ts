import type { PrismaClient } from "@agentcommons/db";
import {
  attributedReadRule,
  isAttributableRead,
  SESSION_READS_BACKFILL,
  type TraceAudit,
  type TraceReaders,
  type TraceRepository,
  type TraceSessionRead,
} from "@agentcommons/traces";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { operatorContext, workerCaller } from "../auth/bootstrap.js";
import { traceReadFailure } from "../repositories/read-failure.js";
import { auditedOperation, type AuditService } from "./audit.js";
import { createPolicyCache } from "./policy-cache.js";
import { jsonValueSchema } from "@agentcommons/core";

/** Audit rows one flush projects. */
const AUDIT_PROJECTION_BATCH = 1000;
/** Reads one attribution query credits; a query that hits a reader limit is split. */
const ATTRIBUTION_PAGE = 100;
/** Parts a query that hit a limit is split into: 100 reads, then 10, then one. */
const ATTRIBUTION_SPLIT = 10;
/** Reads one audit row can name as unattributed within the size of its detail. */
const UNATTRIBUTED_PER_AUDIT = ATTRIBUTION_PAGE;
/**
 * How long one flush keeps starting attribution queries. It goes on past this until one read
 * is settled, so every flush makes progress however slow its queries are.
 */
const ATTRIBUTION_BUDGET_MS = 15_000;
/** The longest one `TraceReaders.read` runs: its publication fence, then its queries. */
const SLOWEST_READ_MS = 12_000;
/**
 * A flush's transaction outlives its slowest course, with time left for the appends and the
 * checkpoint: a page, a tenth of it and a single read each fail as slowly as a read can, and
 * so does the trivial read that confirms the last. A query started within the budget, with
 * its confirmation, ends sooner.
 */
const FLUSH_TIMEOUT_MS = 4 * SLOWEST_READ_MS + 6_000;
/** The reader limits a smaller query can stay under, by the code `traceReadFailure` gives. */
const splittableLimits = new Set([
  "READ_TIME_LIMIT",
  "READ_MEMORY_LIMIT",
  "READ_RESULT_LIMIT",
]);
/** Organizations one backfill page enumerates. */
const BACKFILL_PAGE = 100;
/** `api_ro.attributed_reads` as the worker copies it into `session_reads` (ADR 0060). */
const attributedReadSchema = z.object({
  audit_id: z.uuid(),
  session_id: z.uuid(),
  read_at: z.coerce.date(),
  action: z.string().min(1),
  target_session_id: z.uuid(),
  reader_user_id: z.string().nullable(),
  reader_email: z.string().nullable(),
  reader_harness: z.string().min(1),
});
/** The attributions of the audit rows `ids` names; the view derives windows for them alone (ADR 0099). */
const ATTRIBUTED_READS_SQL =
  "SELECT audit_id,session_id,read_at,action,target_session_id,reader_user_id,reader_email,reader_harness FROM api_ro.attributed_reads(audit_ids={ids:Array(UUID)})";

/** What became of the reads offered for attribution so far. */
interface Attribution {
  /** Reads judged so far, credited to a session or not. */
  settled: number;
  /** The credits, not stored yet. */
  credits: TraceSessionRead[];
  /** Reads that alone still hit a reader limit, by that limit; they stay unattributed. */
  unattributed: Record<string, string[]>;
  /** Reads left for a later flush. */
  pending: string[];
}
const noAttribution = (): Attribution => ({
  settled: 0,
  credits: [],
  unattributed: {},
  pending: [],
});
const unattributedCount = ({ unattributed }: Attribution): number =>
  Object.values(unattributed).reduce((sum, ids) => sum + ids.length, 0);
function pagesOf<T>(items: readonly T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let start = 0; start < items.length; start += size)
    pages.push(items.slice(start, start + size));
  return pages;
}

/** PostgreSQL owns audit history; this outbox maintains its bounded analytics projection. */
export class TraceAuditProjectionService {
  constructor(
    private readonly dependencies: {
      prisma: PrismaClient;
      audit: AuditService;
      traces: Pick<
        TraceRepository,
        | "appendAudit"
        | "appendSessionReads"
        | "backfillCompleted"
        | "clearSessionReads"
        | "completeBackfill"
      >;
      readers: Pick<TraceReaders, "read">;
      /** Told of reads left unattributed; the projection's audit row names them either way. */
      onError?: (error: Error) => void;
    },
  ) {}

  /** Projects one batch and returns how many audit rows left the outbox. */
  async flush(limit = AUDIT_PROJECTION_BATCH): Promise<number> {
    return (await this.project(limit)).projected;
  }

  /** Projects batches until the outbox holds less than one, or `budgetMs` has passed. */
  async drain(budgetMs: number): Promise<void> {
    const until = Date.now() + budgetMs;
    while (
      (await this.project(AUDIT_PROJECTION_BATCH)).more &&
      Date.now() < until
    )
      await setImmediate();
  }

  private async project(
    limit: number,
  ): Promise<{ projected: number; more: boolean }> {
    const context = operatorContext();
    const { unattributed, ...result } = await auditedOperation(
      this.dependencies.audit,
      context,
      { action: "audit.projection" },
      () =>
        this.dependencies.prisma.$transaction(
          async (tx) => {
            // Locks keep concurrent publishers and retention from deleting an in-flight source.
            // A lost ClickHouse acknowledgement rolls back this checkpoint; identical audit IDs retry.
            const selected = await tx.$queryRaw<{ audit_id: string }[]>`
          SELECT audit_id FROM public.trace_audit_outbox
          ORDER BY created_at,audit_id
          LIMIT ${limit} FOR UPDATE SKIP LOCKED`;
            if (!selected.length)
              return { projected: 0, more: false, unattributed: {} };
            const ids = selected.map((row) => row.audit_id);
            const rows = await tx.auditEvent.findMany({
              where: { id: { in: ids } },
            });
            const users = await tx.user.findMany({
              where: {
                id: {
                  in: [
                    ...new Set(
                      rows.flatMap((row) => (row.userId ? [row.userId] : [])),
                    ),
                  ],
                },
              },
              select: { id: true, email: true },
            });
            const emails = new Map(users.map((user) => [user.id, user.email]));
            const policies = createPolicyCache(tx);
            const audits: TraceAudit[] = await Promise.all(
              rows.map(async (row) => {
                if (!row.organizationId)
                  throw new Error(
                    "An audit projection requires an organization.",
                  );
                const email = row.userId ? emails.get(row.userId) : undefined;
                const redactor = await policies.get(row.organizationId);
                return {
                  id: row.id,
                  organization_id: row.organizationId,
                  ts: row.ts,
                  user_id: row.userId,
                  user_email: email ? (await redactor.text(email)).value : null,
                  api_key_id: row.apiKeyId,
                  installation_id: row.installationId,
                  auth_method: row.authMethod,
                  transport: row.transport,
                  action: row.action,
                  resource_ids: row.resourceIds,
                  status_code: row.statusCode,
                  duration_ms: row.durationMs,
                  detail: jsonValueSchema.parse(row.detail),
                };
              }),
            );
            await this.dependencies.traces.appendAudit(audits);
            // Attribution reads the rows just appended, so it follows the append and precedes
            // the checkpoint: a database that fails it retries the whole batch, while reads
            // left for lack of time stay queued alone.
            const attribution = await this.attribute(audits);
            // Stored together once every query has answered: a flush that fails before this
            // stored no credit its retry could give to another session.
            await this.dependencies.traces.appendSessionReads(
              attribution.credits,
            );
            const pending = new Set(attribution.pending);
            const settled = ids.filter((id) => !pending.has(id));
            await tx.traceAuditOutbox.deleteMany({
              where: { auditId: { in: settled } },
            });
            await this.dependencies.audit.write(
              context,
              {
                action: "audit.projection",
                detail: {
                  projected: settled.length,
                  attributed: attribution.credits.length,
                  ...(unattributedCount(attribution)
                    ? { unattributed: attribution.unattributed }
                    : {}),
                },
              },
              tx,
            );
            return {
              projected: settled.length,
              more: pending.size > 0 || selected.length === limit,
              unattributed: attribution.unattributed,
            };
          },
          { timeout: FLUSH_TIMEOUT_MS, maxWait: 10000 },
        ),
    );
    this.reportUnattributed(unattributed);
    return result;
  }

  /** Attributes the batch's qualifying reads, organization by organization. */
  private async attribute(audits: readonly TraceAudit[]): Promise<Attribution> {
    const candidates = new Map<string, string[]>();
    for (const audit of audits)
      if (isAttributableRead(audit)) {
        const ids = candidates.get(audit.organization_id) ?? [];
        ids.push(audit.id);
        candidates.set(audit.organization_id, ids);
      }
    const until = Date.now() + ATTRIBUTION_BUDGET_MS;
    const result = noAttribution();
    for (const [organizationId, ids] of candidates)
      await this.attributeReads(organizationId, ids, result, until);
    return result;
  }

  /**
   * Attributes one organization's audit events `auditIds` a page at a time and adds what
   * became of them to `result`. A page that hits a reader limit is split, so the reads
   * around one that cannot be attributed still are (ADR 0115). Reads are left pending after
   * `until`, once at least one is settled, and when one audit row can name no more
   * unattributed ones. Any other failure is the caller's.
   */
  private async attributeReads(
    organizationId: string,
    auditIds: readonly string[],
    result: Attribution,
    until = Infinity,
  ): Promise<void> {
    const pages = pagesOf(auditIds, ATTRIBUTION_PAGE);
    for (let page = pages.shift(); page; page = pages.shift()) {
      if (
        (result.settled > 0 && Date.now() >= until) ||
        unattributedCount(result) >= UNATTRIBUTED_PER_AUDIT
      ) {
        result.pending.push(...page);
        continue;
      }
      const outcome = await this.readAttributions(organizationId, page);
      if ("reads" in outcome) {
        result.credits.push(...outcome.reads);
        result.settled += page.length;
      } else if (page.length > 1)
        pages.unshift(
          ...pagesOf(page, Math.ceil(page.length / ATTRIBUTION_SPLIT)),
        );
      else {
        // A database that stopped answering looks like a time limit. Only one that still
        // answers a trivial read has judged this one; otherwise the batch is retried.
        await this.dependencies.readers.read(
          workerCaller(organizationId),
          (client) => client.query("SELECT 1"),
        );
        (result.unattributed[outcome.limit] ??= []).push(...page);
        result.settled += page.length;
      }
    }
  }

  /** One attribution query: its credits, or the reader limit it hit. */
  private async readAttributions(
    organizationId: string,
    auditIds: readonly string[],
  ): Promise<{ reads: TraceSessionRead[] } | { limit: string }> {
    try {
      const { rows } = await this.dependencies.readers.read(
        workerCaller(organizationId),
        (client) => client.query(ATTRIBUTED_READS_SQL, { ids: auditIds }),
      );
      return {
        reads: z
          .array(attributedReadSchema)
          .parse(rows)
          .map((read) => ({ organization_id: organizationId, ...read })),
      };
    } catch (error) {
      const limit = traceReadFailure(error)?.code;
      if (limit === undefined || !splittableLimits.has(limit)) throw error;
      return { limit };
    }
  }

  private reportUnattributed(unattributed: Attribution["unattributed"]): void {
    for (const [limit, ids] of Object.entries(unattributed))
      this.dependencies.onError?.(
        new Error(
          `The audit projection left ${String(ids.length)} read(s) unattributed (${limit}): ${ids.join(", ")}.`,
        ),
      );
  }

  /**
   * Derives `session_reads` once per attribution rule from the retained audit history
   * (ADR 0060): each organization's stored rows are cleared and written again under the
   * current `attributed_reads`, so a rule change corrects what an earlier rule credited;
   * flushes keep the table current afterwards. The history is attributed a page of
   * attributable audit events at a time, the same bounded read a flush makes (ADR 0099),
   * and a page with reads left unattributed has an audit row that names them.
   * Clearing and the rows are idempotent, so a run that fails part-way simply repeats at the
   * next maintenance tick.
   */
  async backfill(): Promise<void> {
    const { prisma, traces, audit } = this.dependencies;
    if (await traces.backfillCompleted(SESSION_READS_BACKFILL)) return;
    let organizations = 0;
    let attributed = 0;
    let unattributed = 0;
    let after: string | undefined;
    for (;;) {
      const page = await prisma.organization.findMany({
        where: after ? { id: { gt: after } } : {},
        orderBy: { id: "asc" },
        take: BACKFILL_PAGE,
        select: { id: true },
      });
      if (!page.length) break;
      for (const organization of page) {
        await traces.clearSessionReads(organization.id);
        let read: string | undefined;
        for (;;) {
          const events = await prisma.auditEvent.findMany({
            where: {
              organizationId: organization.id,
              installationId: { not: null },
              authMethod: attributedReadRule.authMethod,
              transport: { in: [...attributedReadRule.transports] },
              action: { in: [...attributedReadRule.actions] },
              statusCode: {
                gte: attributedReadRule.status.min,
                lte: attributedReadRule.status.max,
              },
              ...(read ? { id: { gt: read } } : {}),
            },
            orderBy: { id: "asc" },
            take: ATTRIBUTION_PAGE,
            select: { id: true },
          });
          if (!events.length) break;
          const result = noAttribution();
          await this.attributeReads(
            organization.id,
            events.map((event) => event.id),
            result,
          );
          await traces.appendSessionReads(result.credits);
          attributed += result.credits.length;
          const failed = unattributedCount(result);
          if (failed) {
            unattributed += failed;
            await audit.write(operatorContext(), {
              action: "audit.projection.backfill",
              detail: { unattributed: result.unattributed },
            });
            this.reportUnattributed(result.unattributed);
          }
          read = events.at(-1)?.id;
        }
        organizations += 1;
      }
      after = page.at(-1)?.id;
    }
    // A process booted against a database that holds no organization yet has nothing to
    // derive; leaving the marker unset keeps the backfill pending for the first real data.
    if (organizations === 0) return;
    await traces.completeBackfill(SESSION_READS_BACKFILL);
    await audit.write(operatorContext(), {
      action: "audit.projection.backfill",
      detail: { organizations, attributed, unattributed_reads: unattributed },
    });
  }
}
