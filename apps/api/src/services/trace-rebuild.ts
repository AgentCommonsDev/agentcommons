import { setTimeout as delay } from "node:timers/promises";
import {
  lockTraceSessionControl,
  Prisma,
  type PrismaClient,
} from "@agentcommons/db";
import { queueRevision } from "./trace-outbox.js";
import {
  PROJECTION_VERSION,
  type TraceProjectionService,
} from "./trace-projection.js";

/**
 * A published session the current rules have not written completely (ADR 0114): older rules
 * wrote it, a server without them published it since, or its search corpus copy did not finish.
 * A session that names a branch and has never displayed one still waits for the upload that
 * brings it: it has no rows to label, and that upload labels them.
 */
const STALE = Prisma.sql`published_revision>0 AND purged_at IS NULL
  AND (projection_version<${PROJECTION_VERSION} OR projected_revision<>published_revision)
  AND (normalizer_context->'activeLeafId' IS NULL OR projected_context->'activeLeafId' IS NOT NULL)`;
/**
 * A stale session these rules may have tried already: its publication failed, or it was
 * published and is stale all the same.
 */
const TRIED = Prisma.sql`(projection_state='failed' OR projection_version>=${PROJECTION_VERSION})`;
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
 * The rebuild of stored sessions the current rules have not written (ADR 0114). It publishes each session again from its own raw records, through the
 * same outbox, lease and fence as an upload, so readers see the old rows until the new ones
 * are complete. The control row is the checkpoint: a crash loses at
 * most the session in hand, whose outbox row the publication recovery finishes, and a
 * session an upload published meanwhile needs no rebuild.
 */
export class TraceRebuildService {
  constructor(
    private readonly dependencies: {
      prisma: PrismaClient;
      traces: Pick<TraceProjectionService, "process">;
      onError: (error: Error) => void;
    },
  ) {}

  /** Whether any session needs a rebuild; maintenance asks on every tick. */
  async pending(): Promise<boolean> {
    return (await this.stale([], 1)).length > 0;
  }

  /**
   * Rebuilds stale sessions one at a time until none is left, the budget ends or `signal`
   * aborts. It rests after each session for as long as
   * that session took, so it uses at most half of one worker. A session that fails is
   * reported, left for a later run and does not stop the others.
   */
  async run(signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + REBUILD_BUDGET_MS;
    const attempted: string[] = [];
    for (;;) {
      const page = await this.stale(attempted, REBUILD_PAGE);
      if (!page.length) return;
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

  /**
   * Stale sessions without those in `except`: the most recently active first, then those
   * tried before, the longest ago first, so sessions that keep failing cannot use up every
   * run before the others are reached.
   */
  private stale(
    except: readonly string[],
    limit: number,
  ): Promise<SessionKey[]> {
    return this.dependencies.prisma.$queryRaw<SessionKey[]>`
      SELECT organization_id AS "organizationId",id AS "sessionId" FROM trace_session_control
      WHERE ${STALE} AND NOT id=ANY(${[...except]}::uuid[])
      ORDER BY ${TRIED},CASE WHEN ${TRIED} THEN projection_attempt_at END NULLS FIRST,
        last_activity_at DESC,id LIMIT ${limit}`;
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
      const [control] = await tx.$queryRaw<
        { acceptedRevision: bigint; publishedRevision: bigint }[]
      >`
        SELECT accepted_revision AS "acceptedRevision",published_revision AS "publishedRevision"
        FROM trace_session_control
        WHERE organization_id=${organizationId} AND id=${sessionId}::uuid AND ${STALE}`;
      if (!control) return false;
      if (control.acceptedRevision === control.publishedRevision)
        await queueRevision(
          tx,
          {
            organizationId,
            id: sessionId,
            acceptedRevision: control.acceptedRevision,
          },
          "reproject",
          {},
        );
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
