import { z } from "zod";
import {
  callerContextSchema,
  canonicalIdentity,
  maskToolResults,
  NORMALIZERS,
  normalizerContextSchema,
  redactNormalizerContext,
  redactObservedCommits,
  redactSourceRecord,
  redactionContextSchema,
  redactionRescanInputSchema,
  sanitizeSourceRecord,
  type RedactionCount,
  type RedactionResult,
  type Redactor,
} from "@agentcommons/core";
import type {
  Prisma,
  PrismaClient,
  TraceSessionControl,
} from "@agentcommons/db";
import { fingerprint } from "@agentcommons/traces";
import type { TraceRawRecord, TraceSession } from "@agentcommons/traces";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";

export const traceRescanPayloadSchema = z.strictObject({
  organizationId: z.string().min(1),
  runId: z.uuid(),
  caller: callerContextSchema,
  requestId: z.string(),
  input: redactionRescanInputSchema,
});

/**
 * Targets one rescan job publishes at a time (ADR 0066): at most three, and one fewer
 * than the cores this process may run on, so a two-core host keeps a core for the API,
 * the databases and the dashboard it shares the machine with. Their ClickHouse reads and
 * inserts overlap; only the claim step is serialized on the organization row, and each
 * target still commits its own rewrite, counters, audit and checkpoint.
 */
export const RESCAN_CONCURRENCY = Math.max(
  1,
  Math.min(3, os.availableParallelism() - 1),
);
/** A job hands over to its successor after this long, well inside pg-boss's 180 s job expiry. */
export const RESCAN_JOB_BUDGET_MS = 60_000;

/**
 * Waits for claimed targets whose checkpoint another publisher is about to commit (the
 * projection worker races the rescan job for the same outbox row) and returns the session
 * ids still unprocessed once no projection lease is outstanding or the timeout passes.
 */
export async function awaitRescanCheckpoints(
  prisma: PrismaClient,
  organizationId: string,
  runId: string,
  sessionIds: readonly string[],
  timeoutMs = 15_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let pending = [...sessionIds];
  for (;;) {
    const processed = await prisma.redactionRunSession.findMany({
      where: {
        organizationId,
        runId,
        sessionId: { in: pending },
        processedAt: { not: null },
      },
      select: { sessionId: true },
    });
    const done = new Set(processed.map((row) => row.sessionId));
    pending = pending.filter((sessionId) => !done.has(sessionId));
    if (!pending.length) return pending;
    const leased = await prisma.traceSessionControl.count({
      where: {
        organizationId,
        id: { in: pending },
        projectionLeaseUntil: { gt: new Date() },
      },
    });
    if (!leased || Date.now() >= deadline) return pending;
    await delay(100);
  }
}

/**
 * Marks one session of a redaction run processed and advances the run, which completes
 * once its last session is counted. The publisher and the skipped-session path share it.
 */
export async function completeRunSession(
  tx: Prisma.TransactionClient,
  organizationId: string,
  runId: string,
  sessionId: string,
  redactionCount: number,
): Promise<void> {
  const where = { organizationId_id: { organizationId, id: runId } };
  await tx.redactionRunSession.update({
    where: {
      organizationId_runId_sessionId: { organizationId, runId, sessionId },
    },
    data: { processedAt: new Date(), redactionCount },
  });
  const run = await tx.redactionRun.update({
    where,
    data: {
      processedSessions: { increment: 1 },
      redactionCount: { increment: redactionCount },
      error: null,
    },
  });
  await tx.redactionRun.update({
    where,
    data: {
      state:
        run.processedSessions === run.totalSessions ? "completed" : "running",
    },
  });
}

/** The fields of a raw record a rescan can rewrite, in one comparable form. */
function redactedFields(record: TraceRawRecord) {
  return {
    key: record.key,
    payload: record.payload,
    redactionContext: redactionContextSchema.parse(
      record.redactionContext ?? {},
    ),
  };
}

/**
 * True when re-redaction left the published generation as it is: no policy hit, every
 * record's redacted fields, the header and the control row's native text hash to what
 * is already stored. Such a target is checkpointed without a rebuild (ADR 0066).
 */
export function snapshotUnchanged(
  source: readonly TraceRawRecord[],
  header: TraceSession,
  control: TraceSessionControl,
  rewritten: Awaited<ReturnType<typeof redactTraceSnapshot>>,
): boolean {
  if (
    rewritten.metadataCounts.length ||
    [...rewritten.counts.values()].some((hits) => hits.length) ||
    rewritten.records.length !== source.length
  )
    return false;
  const stored = new Map(
    source.map((record) => [record.id, fingerprint(redactedFields(record))]),
  );
  for (const record of rewritten.records)
    if (stored.get(record.id) !== fingerprint(redactedFields(record)))
      return false;
  if (fingerprint(rewritten.header) !== fingerprint(header)) return false;
  const context = (value: unknown) =>
    JSON.stringify(normalizerContextSchema.parse(value));
  return (
    context(control.normalizerContext) ===
      context(rewritten.control.normalizerContext) &&
    context(control.projectedContext) ===
      context(rewritten.control.projectedContext) &&
    control.harnessSessionId === rewritten.control.harnessSessionId &&
    control.parentNativeRef === rewritten.control.parentNativeRef
  );
}

/**
 * Identifying metadata for one representative matched value, derived at redaction and stored
 * in place of the secret (§5.3, ADR 0076). Null on a capture-time metadata remainder hit.
 */
interface RedactionHitSample {
  preview: string | null;
  fingerprint: string | null;
  length: number | null;
}
/** One policy's hits on one stored record, or on session metadata when `recordId` is null. */
export interface RecordedRedaction extends RedactionHitSample {
  recordId: string | null;
  ingestBatchId: string;
  policyId: string;
  count: number;
  redactedAt: Date;
}
/** A `redaction_hit` row before it is written: the message position is resolved. */
export interface RedactionHitInput extends RedactionHitSample {
  ingestBatchId: string;
  policyId: string;
  seq: number | null;
  count: number;
  redactedAt: Date;
}
/**
 * Folds per-record hits into the per-message ledger (§5.3): a record's hits land on the
 * first message projected from it (`/app/sessions/:id#<seq>`); hits on metadata, and on a
 * record that projects no message, keep a null position. Rows of one receipt, policy and
 * position merge.
 */
export function attributeRedactionHits(
  recorded: readonly RecordedRedaction[],
  messages: readonly { raw_record_id: string | null; seq: number }[],
): RedactionHitInput[] {
  const firstSeq = new Map<string, number>();
  for (const message of messages) {
    if (message.raw_record_id === null) continue;
    const current = firstSeq.get(message.raw_record_id);
    if (current === undefined || message.seq < current)
      firstSeq.set(message.raw_record_id, message.seq);
  }
  const merged = new Map<string, RedactionHitInput>();
  for (const hit of recorded) {
    const seq =
      hit.recordId === null ? null : (firstSeq.get(hit.recordId) ?? null);
    const key = `${hit.ingestBatchId}\0${hit.policyId}\0${String(seq)}`;
    const current = merged.get(key);
    if (current) {
      current.count += hit.count;
      // Keep the more identifying sample when hits fold together: the longer matched value.
      if ((hit.length ?? -1) > (current.length ?? -1)) {
        current.preview = hit.preview;
        current.fingerprint = hit.fingerprint;
        current.length = hit.length;
      }
    } else
      merged.set(key, {
        ingestBatchId: hit.ingestBatchId,
        policyId: hit.policyId,
        seq,
        count: hit.count,
        redactedAt: hit.redactedAt,
        preview: hit.preview,
        fingerprint: hit.fingerprint,
        length: hit.length,
      });
  }
  return [...merged.values()];
}

/** Reuses native record classification and schema-aware redaction for each storage generation. */
export async function redactTraceSnapshot(
  redactor: Redactor,
  control: TraceSessionControl,
  session: TraceSession,
  source: readonly TraceRawRecord[],
) {
  const counts = new Map<string, RedactionCount[]>();
  const metadataCounts: RedactionCount[] = [];
  /** Every record hit with the record and receipt it landed on; `counts` holds the same hits by receipt. */
  const hits: Omit<RecordedRedaction, "redactedAt">[] = [];
  const collect = <T>(result: RedactionResult<T>): T => {
    metadataCounts.push(...result.counts);
    return result.value;
  };
  const text = async (value: string | null) =>
    value === null ? null : collect(await redactor.text(value));
  const identity = async (value: string | null) =>
    value === null ? null : collect(await canonicalIdentity(value, redactor));
  const context = async (value: unknown) =>
    collect(
      await redactNormalizerContext(
        normalizerContextSchema.parse(value),
        redactor,
      ),
    );
  const originals = new Map(source.map((record) => [record.id, record]));
  const records: TraceRawRecord[] = [];
  const normalizer = NORMALIZERS[control.harness];
  for (const record of maskToolResults(normalizer, source)) {
    const original = originals.get(record.id);
    if (!original) throw new Error("Rescan record provenance is missing.");
    const redacted = await redactSourceRecord(normalizer, record, redactor);
    const key =
      record.key === null
        ? null
        : await canonicalIdentity(record.key, redactor);
    records.push({
      ...original,
      ...sanitizeSourceRecord({ ...redacted.value, key: key?.value ?? null }),
    });
    const receiptHits = counts.get(original.ingestBatchId) ?? [];
    receiptHits.push(...redacted.counts, ...(key?.counts ?? []));
    counts.set(original.ingestBatchId, receiptHits);
    for (const hit of [...redacted.counts, ...(key?.counts ?? [])])
      hits.push({
        recordId: original.id,
        ingestBatchId: original.ingestBatchId,
        policyId: hit.policyId,
        count: hit.count,
        preview: hit.sample?.preview ?? null,
        fingerprint: hit.sample?.fingerprint ?? null,
        length: hit.sample?.length ?? null,
      });
  }
  const normalizerContext = await context(control.normalizerContext);
  const projectedContext = await context(control.projectedContext);
  const harnessSessionId = (await identity(control.harnessSessionId)) ?? "";
  const parentNativeRef = await identity(control.parentNativeRef);
  const header: TraceSession = {
    ...session,
    harness_session_id: harnessSessionId,
    parent_native_ref: parentNativeRef,
    cwd: (await text(session.cwd)) ?? "",
    repo_root: await text(session.repo_root),
    cwd_relative: await text(session.cwd_relative),
    repo_url: await text(session.repo_url),
    repo_name: await text(session.repo_name),
    branch: await text(session.branch),
    start_commit: await text(session.start_commit),
    end_commit: await text(session.end_commit),
    end_reason: await text(session.end_reason),
    harness_version: await text(session.harness_version),
    entrypoint: await text(session.entrypoint),
    agent_type: await text(session.agent_type),
    title: await text(session.title),
    first_prompt: await text(session.first_prompt),
    model: await text(session.model),
    models_used: await Promise.all(
      session.models_used.map(async (value) => (await text(value)) ?? ""),
    ),
    tools_used: await Promise.all(
      session.tools_used.map(async (value) => (await text(value)) ?? ""),
    ),
    pull_requests: await Promise.all(
      session.pull_requests.map(async (value) => (await text(value)) ?? ""),
    ),
    observed_commits:
      session.observed_commits === null
        ? null
        : collect(
            await redactObservedCommits(session.observed_commits, redactor),
          ),
    observed_diff_stat:
      session.observed_diff_stat === null
        ? null
        : collect(await redactor.json(session.observed_diff_stat)),
  };
  return {
    records,
    header,
    counts,
    metadataCounts,
    hits,
    control: {
      normalizerContext,
      projectedContext,
      harnessSessionId,
      parentNativeRef,
    },
  };
}
