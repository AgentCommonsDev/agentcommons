import { randomUUID } from "node:crypto";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IngestEnvelope, IngestRecord } from "@agentcommons/core";
import {
  createTraceClient,
  fingerprint,
  migrateTraces,
} from "@agentcommons/traces";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { TraceFixtures } from "../../../packages/traces/test/fixtures.js";
import { sessionLinks } from "../src/repositories/read-model.js";
import { requireCaller, type ServiceContext } from "../src/services/context.js";
import { CursorCodec } from "../src/services/cursor.js";
import { QueryService } from "../src/services/query.js";
import { SessionService } from "../src/services/session.js";
import { TraceRebuildService } from "../src/services/trace-rebuild.js";
import { sourceRecord, testEnvelope } from "./envelopes.js";
import {
  provisionOrganization,
  releaser,
  syntheticContext,
  syntheticOrganization,
} from "./support.js";
import { traceServices } from "./trace-services.js";

/**
 * Stored labels (ADR 0114): who wrote each message, a session's name, pull requests, copy
 * key and root, for new uploads and, through the one-time rebuild, for sessions stored
 * before the labels existed.
 */
const { defer, release } = releaser();
let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let native: ReturnType<typeof traceServices>;
let sessions: SessionService;
let query: QueryService;
let owner: ServiceContext;
const installationId = randomUUID();
const running = () => new AbortController().signal;

beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  owner = (await provisionOrganization(db, "session-labels")).context;
  native = traceServices(db);
  defer(() => native.close());
  const dependencies = {
    prisma: db.prisma,
    readers: db.traceReaders,
    audit: db.audit,
    cursors: new CursorCodec("session-labels-cursor-secret-with-entropy"),
  };
  sessions = new SessionService(dependencies);
  query = new QueryService(dependencies);
});
afterAll(release);

const rowsOf = async (context: ServiceContext, sql: string) =>
  (await query.execute(context, { sql })).result.rows;
const labels = async (sessionId: string) =>
  (
    await rowsOf(
      owner,
      `SELECT author FROM messages WHERE session_id='${sessionId}' ORDER BY seq`,
    )
  ).map((row) => row[0]);
const control = (id: string) =>
  db.prisma.traceSessionControl.findFirstOrThrow({ where: { id } });
const copyKeys = (ids: readonly string[]) =>
  db.traceReaders.read(requireCaller(owner), async (client) => {
    const { rows } = await client.query(
      "SELECT session_id,copy_key FROM api_ro.session_authors WHERE session_id IN {ids:Array(UUID)}",
      { ids: [...ids] },
    );
    const keys = new Map(rows.map((row) => [row.session_id, row.copy_key]));
    return ids.map((id) => z.string().nullable().parse(keys.get(id)));
  });

const human = { origin: { kind: "human" } };
const start = Date.UTC(2026, 10, 1, 9);
/** A synthetic Claude Code transcript: record `n` is written `n` seconds after the start. */
function transcript(
  payloads: Record<string, unknown>[],
  offset = 0,
): IngestRecord[] {
  return payloads.map((payload, index) =>
    sourceRecord(offset + index, {
      uuid: `record-${String(offset + index)}`,
      timestamp: new Date(start + (offset + index) * 1000).toISOString(),
      ...payload,
    }),
  );
}
const user = (content: string, fields: Record<string, unknown> = {}) => ({
  type: "user",
  message: { role: "user", content },
  ...fields,
});
const reply = {
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
};
const labelled = () =>
  transcript([
    user("<system-reminder>Context</system-reminder>", { isMeta: true }),
    user("Fix the flaky retry test", human),
    reply,
    { type: "custom-title", customTitle: "Retry test" },
    { type: "ai-title", aiTitle: "Generated name" },
    {
      type: "pr-link",
      prNumber: 7,
      prUrl: "https://github.com/acme/api/pull/7",
      prRepository: "acme/api",
    },
    user("A task ended", { origin: { kind: "task-notification" } }),
  ]);
const upload = async (
  records: IngestRecord[],
  overrides: Partial<Pick<IngestEnvelope, "harness" | "harnessSessionId">> = {},
) =>
  (
    await native.publish(
      owner,
      testEnvelope({ installationId, records, ...overrides }),
    )
  ).result.sessionId;

describe("labels of a new upload", () => {
  // @req R-ING-22 @req R-ING-23
  it("stores the author of each message, the saved title and the pull requests, on the search corpus too", async () => {
    const id = await upload(labelled());
    expect(await labels(id)).toEqual(["HARNESS", "PERSON", null, "HARNESS"]);
    expect(
      await rowsOf(
        owner,
        `SELECT title,pull_requests,root_session_id FROM sessions WHERE session_id='${id}'`,
      ),
    ).toEqual([["Retry test", ["acme/api#7"], id]]);
    expect(
      await rowsOf(
        owner,
        `SELECT author FROM search_messages(q='flaky retry') WHERE session_id='${id}'`,
      ),
    ).toEqual([["PERSON"]]);
    expect(
      await rowsOf(
        owner,
        `SELECT seq FROM messages WHERE session_id='${id}' AND author='PERSON'`,
      ),
    ).toEqual([[1]]);
    // The copy key is a server input, like the automation inputs.
    await expect(
      query.execute(owner, { sql: "SELECT copy_key FROM sessions LIMIT 1" }),
    ).rejects.toMatchObject({ statusCode: 400 });
    const [item] = (
      await sessions.list(owner, { recall: true, limit: 100 })
    ).result.items.filter((entry) => entry.session_id === id);
    expect(item).toMatchObject({
      pull_requests: ["acme/api#7"],
      observed_branches: [],
    });
    const [plain] = (await sessions.list(owner, { limit: 100 })).result.items;
    expect(plain).not.toHaveProperty("pull_requests");
  });

  // @req R-ING-23
  it("stores a saved title only after redaction", async () => {
    const secret = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;
    const id = await upload(
      transcript([
        user("Hello", human),
        { type: "custom-title", customTitle: `Rotate ${secret} now` },
      ]),
    );
    const [[title] = []] = await rowsOf(
      owner,
      `SELECT title FROM sessions WHERE session_id='${id}'`,
    );
    expect(title).toMatch(/^Rotate .* now$/);
    expect(title).not.toContain(secret);
  });

  // @req R-ING-23
  it("gives copies of one session the same key, and none to a transcript that cannot tell", async () => {
    const longer = [...labelled(), ...transcript([user("More", human)], 7)];
    const other = transcript([user("Something else", human)], 30);
    const codexLine = (second: number) => ({
      timestamp: new Date(start + second * 1000).toISOString(),
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `Step ${String(second)}` }],
      },
    });
    const codex = (seconds: number[]) =>
      upload(
        seconds.map((second, index) => sourceRecord(index, codexLine(second))),
        { harness: "CODEX" },
      );
    const [first, copy, another, a, b, c, short] = await copyKeys([
      await upload(labelled()),
      await upload(longer),
      await upload(other),
      await codex([1, 2, 3]),
      await codex([1, 2, 3, 9]),
      await codex([1, 2, 4]),
      await codex([1, 2]),
    ]);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(copy).toBe(first);
    expect(another).not.toBe(first);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(short).toBeNull();
  });
});

describe("the rebuild of stored sessions", () => {
  /** Runs statements only the migration principal may, each to completion. */
  async function administer(statements: readonly string[]) {
    const admin = createTraceClient({
      url: db.traceMigration.url,
      username: db.traceMigration.username,
      password: db.traceMigration.password,
    });
    try {
      for (const statement of statements)
        await admin.command({
          query: `${statement} SETTINGS mutations_sync=1`,
        });
    } finally {
      await admin.close();
    }
  }
  /** Gives these sessions' messages the digests a release without the author wrote. */
  async function unlabelledDigests(ids: readonly string[]): Promise<string> {
    const { organizationId } = requireCaller(owner);
    const digests: [string, string][] = [];
    for (const id of ids)
      for (const message of await native.messages(organizationId, id))
        digests.push([
          message.id,
          fingerprint(
            Object.fromEntries(
              Object.entries(message).filter(([name]) => name !== "author"),
            ),
          ),
        ]);
    const column = (index: number) =>
      digests.map((digest) => `'${String(digest[index])}'`).join(",");
    return `ALTER TABLE ac_trace.messages UPDATE fingerprint=transform(toString(message_id),[${column(0)}],[${column(1)}],toString(fingerprint)) WHERE 1`;
  }
  /** Authors of the corpus rows a search in this session finds. */
  const searched = async (id: string, q: string) =>
    (
      await rowsOf(
        owner,
        `SELECT author FROM search_messages(q='${q}') WHERE session_id='${id}'`,
      )
    ).map((row) => row[0]);
  /**
   * Puts the stores back to what the release before the labels left behind: no label
   * columns, the title rule of that release and message digests that name no author.
   */
  async function beforeLabels(ids: readonly string[]) {
    await administer([
      "ALTER TABLE ac_trace.sessions DROP COLUMN pull_requests, DROP COLUMN copy_key",
      "ALTER TABLE ac_trace.sessions UPDATE title='Generated name' WHERE title='Retry test'",
      await unlabelledDigests(ids),
      "ALTER TABLE ac_trace.messages DROP COLUMN author",
      "ALTER TABLE ac_trace.messages_current DROP COLUMN author",
    ]);
    await db.prisma
      .$executeRaw`UPDATE trace_session_control SET projection_version=1,projected_revision=published_revision`;
    await db.prisma.traceSessionControl.updateMany({
      where: { id: { in: [...ids] } },
      data: { projectionVersion: 0, projectedRevision: 0n },
    });
    await migrateTraces(db.traceMigration);
  }
  const service = (process: (org: string, id: string) => Promise<void>) => {
    const errors: Error[] = [];
    return {
      errors,
      rebuild: new TraceRebuildService({
        prisma: db.prisma,
        traces: { process },
        onError: (error) => errors.push(error),
      }),
    };
  };

  // @req R-ING-24
  it("fills the labels of an existing database, resumes after a crash and runs once", async () => {
    const ids = [];
    for (let index = 0; index < 4; index += 1)
      ids.push(await upload(labelled()));
    const [crashed = "", waiting = "", live = "", purged = ""] = ids;
    await beforeLabels(ids);
    // Migrated, not rebuilt: every stored row reads as unlabelled and is still served.
    expect(await labels(crashed)).toEqual([null, null, null, null]);
    expect(
      await rowsOf(
        owner,
        `SELECT title,pull_requests FROM sessions WHERE session_id='${crashed}'`,
      ),
    ).toEqual([["Generated name", []]]);
    expect(await native.rebuild.pending()).toBe(true);
    const runs = await db.prisma.redactionRun.count();
    // The session's own activity orders the rebuild; the newest goes first.
    await db.prisma.traceSessionControl.update({
      where: {
        organizationId_id: {
          organizationId: requireCaller(owner).organizationId,
          id: crashed,
        },
      },
      data: { lastActivityAt: new Date(Date.now() + 60_000) },
    });
    await db.prisma.traceSessionControl.updateMany({
      where: { id: purged },
      data: { purgedAt: new Date(), purgeCompletedAt: new Date() },
    });

    // The process dies after the first session was queued and before it was published.
    const stop = new AbortController();
    const seen: string[] = [];
    const first = service((_organization, id) => {
      seen.push(id);
      stop.abort();
      return Promise.reject(new Error("process killed"));
    });
    await first.rebuild.run(stop.signal);
    expect(seen).toEqual([crashed]);
    expect(first.errors).toHaveLength(1);
    expect(await control(crashed)).toMatchObject({ projectionVersion: 0 });
    expect(
      await db.prisma.traceOutbox.count({ where: { sessionId: crashed } }),
    ).toBe(1);
    expect(await native.rebuild.pending()).toBe(true);

    // An upload is published while the rebuild is unfinished, and labels its session itself.
    await native.publish(
      owner,
      testEnvelope({
        installationId,
        harnessSessionId: (await control(live)).harnessSessionId,
        records: transcript([user("And the docs", human)], 7),
      }),
    );
    expect(await labels(live)).toEqual([
      "HARNESS",
      "PERSON",
      null,
      "HARNESS",
      "PERSON",
    ]);

    // The next run finishes the queued session without queueing it again, then the rest.
    const processed: string[] = [];
    const second = service((organizationId, id) => {
      processed.push(id);
      return native.projection.process(organizationId, id);
    });
    await second.rebuild.run(running());
    expect(second.errors).toEqual([]);
    expect(processed).toEqual([crashed, waiting]);
    for (const id of [crashed, waiting]) {
      expect(await labels(id)).toEqual(["HARNESS", "PERSON", null, "HARNESS"]);
      expect(
        await rowsOf(
          owner,
          `SELECT title,pull_requests FROM sessions WHERE session_id='${id}'`,
        ),
      ).toEqual([["Retry test", ["acme/api#7"]]]);
      expect(
        await rowsOf(
          owner,
          `SELECT author FROM search_messages(q='flaky retry') WHERE session_id='${id}'`,
        ),
      ).toEqual([["PERSON"]]);
      expect(await control(id)).toMatchObject({
        projectionVersion: 1,
        projectionState: "published",
      });
      expect(
        await db.prisma.traceOutbox.count({ where: { sessionId: id } }),
      ).toBe(0);
    }
    const [copyA, copyB] = await copyKeys([crashed, waiting]);
    expect(copyA).toMatch(/^[0-9a-f]{64}$/);
    expect(copyB).toBe(copyA);
    // Nobody sees a redaction run, and nothing is left for a later one.
    expect(await db.prisma.redactionRun.count()).toBe(runs);
    expect(await second.rebuild.pending()).toBe(false);
    const revision = (await control(waiting)).publishedRevision;
    await second.rebuild.run(running());
    expect(processed).toHaveLength(2);
    expect((await control(waiting)).publishedRevision).toBe(revision);
  });

  // @req R-ING-24
  it("rewrites only labelled messages and keeps vectors while no text changed", async () => {
    const id = await upload(labelled());
    await beforeLabels([id]);
    const before = await control(id);
    await db.prisma.traceSessionControl.updateMany({
      where: { id },
      data: {
        embeddingRevision: 5n,
        embeddingSourceRevision: before.publishedRevision,
      },
    });
    const admin = createTraceClient(db.traceConfig);
    try {
      await native.rebuild.run(running());
      const after = await control(id);
      expect(after.publishedRevision).toBe(before.publishedRevision + 1n);
      expect(after).toMatchObject({
        projectionVersion: 1,
        embeddingRevision: 5n,
        embeddingSourceRevision: after.publishedRevision,
      });
      const written = await admin.query({
        query: `SELECT author,count() AS n FROM messages WHERE session_id={id:UUID} AND revision={revision:Int64} GROUP BY author ORDER BY author`,
        query_params: { id, revision: String(after.publishedRevision) },
        format: "JSONEachRow",
      });
      // The model's reply has no author, so its row was left as it is.
      expect(await written.json()).toEqual([
        { author: "HARNESS", n: 2 },
        { author: "PERSON", n: 1 },
      ]);
    } finally {
      await admin.close();
    }
  });

  // @req R-ING-24
  it("moves past a session that fails and keeps it for the next run", async () => {
    const bad = await upload(labelled());
    const good = await upload(labelled());
    await beforeLabels([bad, good]);
    const partial = service((organizationId, id) =>
      id === bad
        ? Promise.reject(new Error("unreadable"))
        : native.projection.process(organizationId, id),
    );
    await partial.rebuild.run(running());
    expect(partial.errors).toHaveLength(1);
    expect(await labels(good)).toContain("PERSON");
    expect(await partial.rebuild.pending()).toBe(true);
    await native.rebuild.run(running());
    expect(await labels(bad)).toContain("PERSON");
    expect(await native.rebuild.pending()).toBe(false);
  });

  // @req R-ING-24
  it("finds a session an older server published after its rebuild", async () => {
    const id = await upload(labelled());
    expect(await native.rebuild.pending()).toBe(false);
    const { harnessSessionId, publishedRevision } = await control(id);
    await native.publish(
      owner,
      testEnvelope({
        installationId,
        harnessSessionId,
        records: transcript([user("And the zebra docs", human)], 7),
      }),
    );
    // The older server knows neither the labels nor the control columns, so it leaves the
    // columns where they were and its rows, on the corpus too, without an author.
    const digests = await unlabelledDigests([id]);
    const written = `session_id='${id}' AND revision=${String(publishedRevision + 1n)}`;
    await administer([
      digests,
      `ALTER TABLE ac_trace.messages UPDATE author=NULL WHERE ${written}`,
      `ALTER TABLE ac_trace.messages_current UPDATE author=NULL WHERE ${written}`,
    ]);
    await db.prisma.traceSessionControl.updateMany({
      where: { id },
      data: { projectedRevision: publishedRevision },
    });
    expect((await labels(id)).at(-1)).toBeNull();
    expect(await native.rebuild.pending()).toBe(true);
    await native.rebuild.run(running());
    expect((await labels(id)).at(-1)).toBe("PERSON");
    expect(await searched(id, "zebra")).toEqual(["PERSON"]);
    expect(await native.rebuild.pending()).toBe(false);
  });

  // @req R-ING-24
  it("repairs a rebuilt session whose search corpus copy failed", async () => {
    const id = await upload(labelled());
    await beforeLabels([id]);
    const copy = vi
      .spyOn(db.traces, "syncCurrentMessages")
      .mockRejectedValueOnce(new Error("store went away"));
    try {
      await native.rebuild.run(running());
      expect(await labels(id)).toContain("PERSON");
      expect(await searched(id, "flaky retry")).toEqual([null]);
      expect(await native.rebuild.pending()).toBe(true);
      await native.rebuild.run(running());
    } finally {
      copy.mockRestore();
    }
    expect(await searched(id, "flaky retry")).toEqual(["PERSON"]);
    expect(await native.rebuild.pending()).toBe(false);
  });

  // @req R-ING-24
  it("reaches the other sessions first when some failed the run before", async () => {
    const ids = [];
    for (let index = 0; index < 4; index += 1)
      ids.push(await upload(labelled()));
    await beforeLabels(ids);
    // The newest two fail and take the whole run.
    const [failedB = "", failedA = "", older = "", oldest = ""] = ids.reverse();
    const stop = new AbortController();
    const process = vi
      .spyOn(db.traces, "writeProjection")
      .mockRejectedValue(new Error("unreadable"));
    const tried: string[] = [];
    const first = service((organizationId, id) => {
      tried.push(id);
      if (tried.length === 2) stop.abort();
      return native.projection.process(organizationId, id);
    });
    await first.rebuild.run(stop.signal);
    process.mockRestore();
    expect(tried).toEqual([failedB, failedA]);
    const next = service((organizationId, id) => {
      tried.push(id);
      return native.projection.process(organizationId, id);
    });
    await next.rebuild.run(running());
    expect(tried.slice(2)).toEqual([older, oldest, failedB, failedA]);
    expect(await next.rebuild.pending()).toBe(false);
  });

  // @req R-ING-24
  it("leaves a pi session alone until the branch it names has arrived", async () => {
    const harnessSessionId = randomUUID();
    const entry = (pos: number, id: string, text: string) =>
      sourceRecord(pos, {
        type: "message",
        id,
        parentId: null,
        message: { role: "user", content: text },
      });
    const send = (records: IngestRecord[]) =>
      native.publishQueued(
        owner,
        testEnvelope({
          harness: "PI",
          harnessSessionId,
          installationId,
          records,
          context: { activeLeafId: "leaf-b" },
        }),
      );
    const id = (
      await send([
        sourceRecord(0, { type: "session", id: harnessSessionId, version: 3 }),
        entry(1, "leaf-a", "The other branch"),
      ])
    ).result.sessionId;
    expect(await control(id)).toMatchObject({
      projectionState: "waiting_source",
      projectionVersion: 0,
    });
    expect(await native.rebuild.pending()).toBe(false);
    await send([entry(2, "leaf-b", "The branch it names")]);
    expect(
      await rowsOf(
        owner,
        `SELECT content,author FROM messages WHERE session_id='${id}'`,
      ),
    ).toEqual([["The branch it names", "PERSON"]]);
    expect(await native.rebuild.pending()).toBe(false);
  });

  // @req R-ING-24
  it("starts with the worker and needs no operator", async () => {
    const id = await upload(labelled());
    await beforeLabels([id]);
    const worker = traceServices(db);
    try {
      await worker.jobs.start();
      await expect
        .poll(() => worker.rebuild.pending(), { timeout: 30_000 })
        .toBe(false);
      expect(await labels(id)).toContain("PERSON");
      expect(worker.errors).toEqual([]);
    } finally {
      await worker.close();
    }
  });

  // @req R-ING-24
  it("clears a queued rebuild an older server published past, which recovery ignores", async () => {
    const id = await upload(labelled());
    await beforeLabels([id]);
    const queued = await control(id);
    const outbox = () =>
      db.prisma.traceOutbox.findMany({ where: { sessionId: id } });
    await service(() =>
      Promise.reject(new Error("process killed")),
    ).rebuild.run(running());
    const [reproject] = await outbox();
    if (!reproject) throw new Error("The rebuild was queued.");
    await native.publish(
      owner,
      testEnvelope({
        installationId,
        harnessSessionId: queued.harnessSessionId,
        records: transcript([user("And the docs", human)], 7),
      }),
    );
    // An older server selects only the kinds it knows, so it publishes the upload, leaves
    // the rebuild's row behind and does not move the projection columns.
    await db.prisma.traceOutbox.create({
      data: { ...reproject, payload: {} },
    });
    await db.prisma.traceSessionControl.updateMany({
      where: { id },
      data: { projectionVersion: 0, projectedRevision: 0n },
    });
    expect((await control(id)).publishedRevision).toBe(reproject.revision + 1n);
    const worker = traceServices(db);
    const send = vi.spyOn(worker.jobs.boss, "send");
    try {
      await worker.jobs.start();
      expect(
        send.mock.calls.filter((call) =>
          JSON.stringify(call).includes(reproject.id),
        ),
      ).toEqual([]);
      await worker.rebuild.run(running());
      expect(await outbox()).toEqual([]);
      expect(await worker.rebuild.pending()).toBe(false);
    } finally {
      await worker.close();
    }
  });
});

describe("sessions.root_session_id", () => {
  const org = "labels-root";
  const keyId = "labels-root-key";
  const machine = randomUUID();
  let fixtures: TraceFixtures;
  const member = () => syntheticContext(org, { userId: "labels-reader" });
  const admin = () => syntheticContext(org, { admin: true });
  const ids = {
    top: randomUUID(),
    hidden: randomUUID(),
    below: randomUUID(),
    leaf: randomUUID(),
    late: randomUUID(),
    purged: randomUUID(),
    orphan: randomUUID(),
  };
  const update = (id: string, data: Record<string, unknown>) =>
    db.prisma.traceSessionControl.update({
      where: { organizationId_id: { organizationId: org, id } },
      data,
    });
  const roots = async (context: ServiceContext) =>
    Object.fromEntries(
      (
        await rowsOf(context, "SELECT session_id,root_session_id FROM sessions")
      ).map(([id, root]) => [z.string().parse(id), root]),
    );
  /** The same answer the tree and the headers read from control. */
  const linked = (context: ServiceContext) =>
    db.traceReaders.read(requireCaller(context), async (client) => {
      const links = await sessionLinks(
        client.control,
        requireCaller(context),
        Object.values(ids),
      );
      return Object.fromEntries(
        [...links].map(([id, link]) => [id, link.root_session_id]),
      );
    });

  beforeAll(async () => {
    fixtures = new TraceFixtures(db);
    defer(() => fixtures.close());
    await syntheticOrganization(db, {
      organizationId: org,
      keyId,
      installationId: machine,
    });
    const seed = (
      id: string,
      parent?: string,
      visibility: "PUBLIC" | "PRIVATE" = "PUBLIC",
    ) =>
      fixtures.session({
        id,
        organizationId: org,
        userId: "owner",
        keyId,
        installationId: machine,
        visibility,
        ...(parent ? { parent } : {}),
      });
    await seed(ids.top);
    await seed(ids.hidden, ids.top, "PRIVATE");
    await seed(ids.below, ids.hidden);
    await seed(ids.leaf, ids.below);
    await seed(ids.late);
    await seed(ids.purged, ids.top);
    await seed(ids.orphan, ids.purged);
    await update(ids.purged, { purgedAt: new Date() });
  });

  // @req R-LNK-09
  it("ends at the top of the chain the caller sees and never names a hidden session", async () => {
    const seen = await roots(member());
    expect(seen).toEqual({
      [ids.top]: ids.top,
      [ids.below]: ids.below,
      [ids.leaf]: ids.below,
      [ids.late]: ids.late,
      [ids.orphan]: ids.orphan,
    });
    expect(seen).toEqual(await linked(member()));
    expect(Object.values(seen)).not.toContain(ids.hidden);
    const all = await roots(admin());
    expect(all).toEqual({
      [ids.top]: ids.top,
      [ids.hidden]: ids.top,
      [ids.below]: ids.top,
      [ids.leaf]: ids.top,
      [ids.late]: ids.late,
      // Purged for an admin is a skeleton of its own; what hung below it starts a chain.
      [ids.purged]: ids.purged,
      [ids.orphan]: ids.orphan,
    });
    expect(all).toMatchObject(await linked(admin()));
  });

  // @req R-LNK-09
  it("follows a parent linked, hidden or purged after the child was published", async () => {
    await update(ids.late, {
      parentSessionId: ids.leaf,
      parentRelation: "SPAWNED",
    });
    expect((await roots(member()))[ids.late]).toBe(ids.below);
    expect((await roots(admin()))[ids.late]).toBe(ids.top);
    await update(ids.below, { visibility: "PRIVATE" });
    expect((await roots(member()))[ids.late]).toBe(ids.leaf);
    expect(await roots(member())).toEqual(await linked(member()));
    await update(ids.below, { visibility: "PUBLIC" });
    await update(ids.leaf, { publishedRevision: 0n });
    expect((await roots(admin()))[ids.late]).toBe(ids.late);
    expect(await roots(admin())).toMatchObject(await linked(admin()));
  });
});
