import { setTimeout as delay } from "node:timers/promises";
import { v7 as uuidv7 } from "uuid";
import { lockTraceSessionControl, type PrismaClient } from "@agentcommons/db";
import type { TraceRepository } from "@agentcommons/traces";
import {
  PROJECTION_VERSION,
  type TraceProjectionService,
} from "./trace-projection.js";

/** Ledger entry written once no published session is behind the current rules (ADR 0114). */
export const PROJECTION_BACKFILL = `session_projection_v${String(PROJECTION_VERSION)}`;
/** Sessions read from control per query. */
const REBUILD_PAGE = 100;
/**
 * One job stops here, inside the maintenance interval that starts the next one, so at most
 * one rebuild runs in a process and none outlives its successor.
 */
const REBUILD_BUDGET_MS = 9 * 60_000;
/** Longest pause after one session, whatever it took. */
const REBUILD_PAUSE_MAX_MS = 5_000;

interface SessionKey {
  organizationId: string;
  sessionId: string;
}
/**
 * The one-time rebuild of stored sessions whose published projection predates the current
 * rules (ADR 0114). It publishes each session again from its own raw records, through the
 * same outbox, lease and fence as an upload, so readers see the old rows until the new ones
 * are complete. The control row's `projection_version` is the checkpoint: a crash loses at
 * most the session in hand, whose outbox row the publication recovery finishes, and a
 * session an upload published meanwhile needs no rebuild.
 */
export class TraceRebuildService {
  constructor(
    private readonly dependencies: {
      prisma: PrismaClient;
      traces: Pick<TraceProjectionService, "process">;
      ledger: Pick<TraceRepository, "backfillCompleted" | "completeBackfill">;
      onError: (error: Error) => void;
    },
  ) {}

  completed(): Promise<boolean> {
    return this.dependencies.ledger.backfillCompleted(PROJECTION_BACKFILL);
  }

  /**
   * Rebuilds stale sessions one at a time, the most recently active first, until none is
   * left, the budget ends or `signal` aborts. It rests after each session for as long as
   * that session took, so it uses at most half of one worker. A session that fails is
   * reported, left for a later run and does not stop the others; the ledger entry waits
   * for it.
   */
  async run(signal: AbortSignal, budgetMs = REBUILD_BUDGET_MS): Promise<void> {
    const deadline = Date.now() + budgetMs;
    const attempted: string[] = [];
    for (;;) {
      const page = await this.stale(attempted);
      if (!page.length) {
        if (!(await this.stale([])).length)
          await this.dependencies.ledger.completeBackfill(PROJECTION_BACKFILL);
        return;
      }
      for (const session of page) {
        if (signal.aborted || Date.now() >= deadline) return;
        attempted.push(session.sessionId);
        const started = Date.now();
        try {
          if (await this.claim(session))
            await this.dependencies.traces.process(
              session.organizationId,
              session.sessionId,
            );
        } catch (error) {
          this.dependencies.onError(
            new Error(
              `The rebuild of session ${session.sessionId} failed; a later run retries it.`,
              { cause: error },
            ),
          );
        }
        await rest(Date.now() - started, signal);
      }
    }
  }

  /** Published sessions the current rules have not projected, without those in `except`. */
  private stale(except: readonly string[]): Promise<SessionKey[]> {
    return this.dependencies.prisma.$queryRaw<SessionKey[]>`
      SELECT organization_id AS "organizationId",id AS "sessionId" FROM trace_session_control
      WHERE projection_version<${PROJECTION_VERSION} AND published_revision>0 AND purged_at IS NULL
        AND NOT id=ANY(${[...except]}::uuid[])
      ORDER BY last_activity_at DESC,id LIMIT ${REBUILD_PAGE}`;
  }

  /**
   * Queues the rebuild behind whatever the session already accepted. A session with a
   * pending revision needs none: publishing that revision projects every record anyway.
   * False when the session was purged or brought up to date since the page was read.
   */
  private claim({ organizationId, sessionId }: SessionKey): Promise<boolean> {
    return this.dependencies.prisma.$transaction(async (tx) => {
      // Uploads assign revisions under the organization row, so a revision taken here must be too.
      await tx.$queryRaw`SELECT id FROM organization WHERE id=${organizationId} FOR NO KEY UPDATE`;
      if (!(await lockTraceSessionControl(tx, organizationId, sessionId)))
        return false;
      const where = { organizationId_id: { organizationId, id: sessionId } };
      const control = await tx.traceSessionControl.findUniqueOrThrow({ where });
      if (control.purgedAt || control.projectionVersion >= PROJECTION_VERSION)
        return false;
      if (control.acceptedRevision > control.publishedRevision) return true;
      const revision = control.acceptedRevision + 1n;
      await tx.traceOutbox.create({
        data: {
          id: uuidv7(),
          organizationId,
          sessionId,
          revision,
          kind: "reproject",
          payload: {},
        },
      });
      await tx.traceSessionControl.update({
        where,
        data: { acceptedRevision: revision, projectionState: "queued" },
      });
      return true;
    });
  }
}
/** Pauses for `elapsedMs`, bounded, returning at once when the job is told to stop. */
async function rest(elapsedMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await delay(Math.min(elapsedMs, REBUILD_PAUSE_MAX_MS), undefined, {
    signal,
  }).catch((error: unknown) => {
    if (!signal.aborted) throw error;
  });
}
