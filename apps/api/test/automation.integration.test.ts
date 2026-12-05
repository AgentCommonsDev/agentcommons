import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ingestEnvelopeSchema,
  type IngestEnvelope,
  type IngestRecord,
} from "@agentcommons/core";
import { createTraceClient, migrateTraces } from "@agentcommons/traces";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { TraceFixtures } from "../../../packages/traces/test/fixtures.js";
import {
  emptyTraceRow,
  validateTraceRow,
} from "../../../packages/traces/src/rows.js";
import { CursorCodec } from "../src/services/cursor.js";
import { requireCaller, type ServiceContext } from "../src/services/context.js";
import { QueryService } from "../src/services/query.js";
import { SessionService } from "../src/services/session.js";
import { lineRecords, testEnvelope, textRecord } from "./envelopes.js";
import {
  provisionMember,
  provisionOrganization,
  releaser,
  syntheticContext,
  syntheticOrganization,
} from "./support.js";
import { traceServices } from "./trace-services.js";

/**
 * Automated sessions (ADR 0109): every session stays stored and readable, and the
 * `automation` column says why one counts as automated so a list can leave it out. The
 * read side is seeded row by row; the write side runs the real ingest and projection.
 */
const { defer, release } = releaser();
let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let fixtures: TraceFixtures;
let sessions: SessionService;
let query: QueryService;

const org = "automation-org";
const keyId = "automation-key";
const installationId = randomUUID();
const member = () => syntheticContext(org, { userId: "automation-reader" });
const admin = () => syntheticContext(org, { admin: true });

type Automation = "marked" | "spawned" | "no_turn" | null;
interface Seeded {
  id: string;
  automation: Automation;
  root: boolean;
  /** Hidden from members: a private session. */
  private: boolean;
  messages: number;
}
const seeded = new Map<string, Seeded>();
const LEGACY = [
  "legacyReplied",
  "legacyNoUsage",
  "legacySilent",
  "legacyEmpty",
] as const;
const idOf = (name: string): string => {
  const entry = seeded.get(name);
  if (!entry) throw new Error(`Unknown fixture session ${name}`);
  return entry.id;
};
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
/** What `automation` said about the uncounted rows before the migration counted them. */
let uncountedBefore: Record<string, unknown> = {};
/** `automation` of the named fixture sessions, as the admin reader. */
async function automationOfNamed(
  names: readonly string[],
): Promise<Record<string, unknown>> {
  const result = await query.execute(admin(), {
    sql: "SELECT session_id,automation FROM sessions WHERE repo_name='host/team/automation'",
  });
  const read = new Map(
    result.result.rows.map((row) => [z.string().parse(row[0]), row[1]]),
  );
  return Object.fromEntries(names.map((name) => [name, read.get(idOf(name))]));
}
/** The migration's own connection: it may delete from the ledger and read `system`. */
const migrationClient = () =>
  createTraceClient({
    url: db.traceMigration.url,
    username: db.traceMigration.username,
    password: db.traceMigration.password,
  });
const REPLY_COUNT_MUTATIONS =
  "SELECT count() AS n FROM system.mutations WHERE database='ac_trace' AND table='sessions' AND command LIKE '%assistant_message_count%'";
async function countOf(
  client: ReturnType<typeof createTraceClient>,
  sql: string,
): Promise<number> {
  const result = await client.query({ query: sql, format: "JSONEachRow" });
  const rows = await result.json<{ n: string | number }>();
  return Number(rows[0]?.n ?? 0);
}

/** One session: its projection fields, then the control columns the views read live. */
async function seed(
  name: string,
  expected: Automation,
  options: {
    replies: number | null;
    messages?: number;
    /** Message rows to store, by role; the migration's count reads these. */
    roles?: readonly ("USER" | "ASSISTANT")[];
    fields?: Record<string, unknown>;
    control?: Record<string, unknown>;
    parent?: string;
    visibility?: "PUBLIC" | "PRIVATE";
  },
): Promise<void> {
  const id = randomUUID();
  const messages = options.messages ?? 4;
  await fixtures.session({
    id,
    organizationId: org,
    userId: "owner",
    keyId,
    installationId,
    visibility: options.visibility ?? "PUBLIC",
    ...(options.parent ? { parent: idOf(options.parent) } : {}),
    fields: {
      title: name,
      repo_name: "host/team/automation",
      message_count: messages,
      assistant_message_count: options.replies,
      ...options.fields,
    },
  });
  for (const [seq, role] of (options.roles ?? []).entries())
    await fixtures.insert("messages", id, {
      message_id: randomUUID(),
      seq,
      role,
      kind: "TEXT",
      content: `${name} ${role} ${String(seq)}`,
      tool_input: "null",
      search_text: `${name} ${role} ${String(seq)}`,
      searchable: true,
      received_at: new Date(),
    });
  await db.prisma.traceSessionControl.update({
    where: { organizationId_id: { organizationId: org, id } },
    data: { status: "ENDED", ...options.control },
  });
  seeded.set(name, {
    id,
    automation: expected,
    root: options.parent === undefined,
    private: options.visibility === "PRIVATE",
    messages,
  });
}

beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  fixtures = new TraceFixtures(db);
  defer(() => fixtures.close());
  const dependencies = {
    prisma: db.prisma,
    readers: db.traceReaders,
    audit: db.audit,
    cursors: new CursorCodec("automation-cursor-secret-with-enough-entropy"),
  };
  sessions = new SessionService(dependencies);
  query = new QueryService(dependencies);
  await syntheticOrganization(db, {
    organizationId: org,
    keyId,
    installationId,
  });
  const replied = { output_tokens: "12", models_used: ["model-a"] };
  // A person's session: the model answered, nothing marked or launched it.
  await seed("person", null, { replies: 3, fields: replied });
  // No reply yet, but it started a moment ago: not classified until it ends or goes idle.
  await seed("started", null, {
    replies: 0,
    messages: 1,
    control: { status: "ACTIVE", lastActivityAt: new Date() },
  });
  await seed("idle", "no_turn", {
    replies: 0,
    messages: 1,
    control: { status: "ACTIVE", lastActivityAt: minutesAgo(11) },
  });
  await seed("empty", "no_turn", { replies: 0, messages: 0 });
  // A launcher's `/` probe: one prompt and harness metadata, never a model turn.
  await seed("probe", "no_turn", { replies: 0, messages: 7 });
  await seed("inactive", "no_turn", {
    replies: 0,
    messages: 2,
    control: { status: "INACTIVE" },
  });
  await seed("marked", "marked", {
    replies: 5,
    fields: replied,
    control: { automated: true },
  });
  // The mark outranks a launching session, which outranks the missing reply.
  await seed("markedSpawned", "marked", {
    replies: 0,
    control: {
      automated: true,
      parentRelation: "SPAWNED",
      parentNativeRef: "launcher-never-indexed",
    },
  });
  // The launcher named a parent that was never indexed: still launched by a session.
  await seed("unresolved", "spawned", {
    replies: 4,
    fields: replied,
    control: {
      parentRelation: "SPAWNED",
      parentNativeRef: "launcher-never-indexed",
    },
  });
  await seed("spawnedChild", "spawned", {
    replies: 0,
    parent: "person",
    control: { parentRelation: "SPAWNED" },
  });
  // A subagent is part of its parent, not an automated session of its own.
  await seed("subagent", null, {
    replies: 2,
    parent: "person",
    fields: replied,
  });
  // Rows projected before the reply count existed hold null. The migration counts them
  // from their messages, once: a session with no model message gets 0, the rest stay null.
  await seed("legacyReplied", null, {
    replies: null,
    fields: replied,
    roles: ["USER", "ASSISTANT"],
  });
  // A harness that reports no usage: zero tokens and no model beside real replies.
  await seed("legacyNoUsage", null, {
    replies: null,
    messages: 40,
    roles: ["USER", "ASSISTANT", "ASSISTANT"],
  });
  await seed("legacySilent", "no_turn", {
    replies: null,
    messages: 7,
    roles: ["USER"],
  });
  await seed("legacyEmpty", "no_turn", { replies: null, messages: 0 });
  await seed("hiddenParent", null, {
    replies: 2,
    fields: replied,
    visibility: "PRIVATE",
  });
  await seed("hiddenChild", "spawned", {
    replies: 3,
    fields: replied,
    parent: "hiddenParent",
    control: { parentRelation: "SPAWNED" },
  });
  // The database was migrated empty. Run the one-time count again over these rows, the
  // way an upgrade meets the sessions an older server wrote.
  uncountedBefore = await automationOfNamed(LEGACY);
  const native = migrationClient();
  try {
    await native.command({
      query:
        "ALTER TABLE ac_trace.backfills DELETE WHERE name='session_assistant_message_count_v1' SETTINGS mutations_sync=1",
    });
  } finally {
    await native.close();
  }
  await migrateTraces(db.traceMigration);
  // A row an older server writes after the count ran: nothing judges it until its next
  // projection.
  await seed("lateUncounted", null, { replies: null, messages: 3 });
}, 120_000);
afterAll(release);

const visible = (asAdmin: boolean) =>
  [...seeded.values()].filter((entry) => asAdmin || !entry.private);
const titled = (ids: readonly string[]) =>
  [...seeded.entries()]
    .filter(([, entry]) => ids.includes(entry.id))
    .map(([name]) => name)
    .sort();
const named = (entries: readonly Seeded[]) =>
  titled(entries.map((entry) => entry.id));

describe("the automation column", () => {
  // @req R-DASH-49
  it("classifies every session as marked, spawned, no_turn or NULL for sql, get and the list alike", async () => {
    for (const context of [member(), admin()]) {
      const asAdmin = context.caller?.permissions.admin !== undefined;
      const result = await query.execute(context, {
        sql: "SELECT session_id,automation FROM sessions WHERE repo_name='host/team/automation'",
      });
      const read = new Map(
        result.result.rows.map((row) => [z.string().parse(row[0]), row[1]]),
      );
      expect(
        Object.fromEntries(
          [...seeded.entries()]
            .filter(([, entry]) => read.has(entry.id))
            .map(([name, entry]) => [name, read.get(entry.id)]),
        ),
      ).toEqual(
        Object.fromEntries(
          [...seeded.entries()]
            .filter(([, entry]) => asAdmin || !entry.private)
            .map(([name, entry]) => [name, entry.automation]),
        ),
      );
      // The inputs stay internal: agents read the one derived column.
      await expect(
        query.execute(context, {
          sql: "SELECT assistant_message_count FROM sessions LIMIT 1",
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      const listed = await sessions.list(context, { limit: 100 });
      expect(
        Object.fromEntries(
          listed.result.items.map((item) => [item.title, item.automation]),
        ),
      ).toEqual(
        Object.fromEntries(
          [...seeded.entries()]
            .filter(([, entry]) => asAdmin || !entry.private)
            .map(([name, entry]) => [name, entry.automation]),
        ),
      );
    }
    for (const name of ["person", "marked", "unresolved", "probe"]) {
      const header = (await sessions.get(member(), { session_id: idOf(name) }))
        .result.header;
      expect(header?.automation).toBe(seeded.get(name)?.automation);
    }
    // `spawned` is a fact of the session's own row: a member who cannot see the launching
    // session reads no parent link, yet the session is still not one a person drove.
    const hidden = (
      await sessions.get(member(), { session_id: idOf("hiddenChild") })
    ).result.header;
    expect(hidden).toMatchObject({
      automation: "spawned",
      parent_session_id: null,
      parent_relation: null,
    });
    expect(
      (await sessions.get(admin(), { session_id: idOf("hiddenChild") })).result
        .header,
    ).toMatchObject({
      automation: "spawned",
      parent_session_id: idOf("hiddenParent"),
      parent_relation: "SPAWNED",
    });
  });

  // @req R-DASH-49
  it("counts the replies of rows older than the count from their messages, once", async () => {
    // Before the migration counted them, no uncounted row was judged.
    expect(uncountedBefore).toEqual({
      legacyReplied: null,
      legacyNoUsage: null,
      legacySilent: null,
      legacyEmpty: null,
    });
    // After it, the sessions the model never answered are no_turn. Zero tokens and no
    // model beside real replies decide nothing.
    expect(await automationOfNamed([...LEGACY, "lateUncounted"])).toEqual({
      legacyReplied: null,
      legacyNoUsage: null,
      legacySilent: "no_turn",
      legacyEmpty: "no_turn",
      lateUncounted: null,
    });
    const native = migrationClient();
    try {
      // Rows that already held a count kept it.
      expect(
        await countOf(
          native,
          `SELECT count() AS n FROM ac_trace.sessions WHERE session_id='${idOf("person")}' AND assistant_message_count=3`,
        ),
      ).toBe(1);
      const ran = await countOf(native, REPLY_COUNT_MUTATIONS);
      expect(ran).toBe(1);
      expect(
        await countOf(native, `${REPLY_COUNT_MUTATIONS} AND NOT is_done`),
      ).toBe(0);
      // The ledger names the finished count: another migration does not repeat it, so the
      // row written since stays unjudged.
      await migrateTraces(db.traceMigration);
      expect(await countOf(native, REPLY_COUNT_MUTATIONS)).toBe(ran);
    } finally {
      await native.close();
    }
    expect(await automationOfNamed(["lateUncounted"])).toEqual({
      lateUncounted: null,
    });
  });

  // @req R-DASH-49
  it("keeps a purged session out of no_turn: the skeleton has no content to judge", async () => {
    const id = randomUUID();
    await fixtures.session({
      id,
      organizationId: org,
      userId: "owner",
      keyId,
      installationId,
      fields: {
        title: "purged",
        repo_name: "host/team/automation-purged",
        message_count: 0,
        assistant_message_count: 0,
      },
    });
    const where = { organizationId_id: { organizationId: org, id } };
    await db.prisma.traceSessionControl.update({
      where,
      data: { status: "ENDED" },
    });
    const automation = async () =>
      (
        await query.execute(admin(), {
          sql: `SELECT automation FROM sessions WHERE session_id='${id}'`,
        })
      ).result.rows.map((row) => row[0]);
    expect(await automation()).toEqual(["no_turn"]);
    await db.prisma.traceSessionControl.update({
      where,
      data: { purgedAt: new Date("2026-09-10T00:00:00Z") },
    });
    expect(await automation()).toEqual([null]);
  });
});

describe("GET /sessions automated", () => {
  const filters = { repo_name: "host/team/automation" };
  const list = (input: Record<string, unknown>, context = member()) =>
    sessions.list(context, { filters, limit: 100, ...input });
  const ids = (page: Awaited<ReturnType<typeof list>>) =>
    titled(page.result.items.map((item) => item.session_id));

  // @req R-DASH-50
  it("includes every session by default, leaves automated ones out on exclude and lists only them on only, totals included", async () => {
    for (const context of [member(), admin()]) {
      const asAdmin = context.caller?.permissions.admin !== undefined;
      const all = visible(asAdmin);
      const people = all.filter((entry) => entry.automation === null);
      const automated = all.filter((entry) => entry.automation !== null);
      const totals = (entries: readonly Seeded[]) => ({
        sessions: entries.length,
        messages: entries.reduce((sum, entry) => sum + entry.messages, 0),
      });
      for (const [input, expected] of [
        [{}, all],
        [{ automated: "include" }, all],
        [{ automated: "exclude" }, people],
        [{ automated: "only" }, automated],
      ] as const) {
        const page = await list(input, context);
        expect(ids(page)).toEqual(named(expected));
        // The totals follow the same predicate, and a one-row window does not change them.
        expect(page.result.total).toEqual(totals(expected));
        expect(
          (await list({ ...input, limit: 1 }, context)).result.total,
        ).toEqual(totals(expected));
      }
      // The Sessions page: roots only, automated left out. A session launched by one the
      // caller cannot see lists as a root everywhere else, and is left out here.
      const roots = (entries: readonly Seeded[]) =>
        entries.filter(
          (entry) =>
            entry.root || (!asAdmin && entry.id === idOf("hiddenChild")),
        );
      expect(
        ids(await list({ roots_only: true, automated: "exclude" }, context)),
      ).toEqual(named(roots(people)));
      expect(
        ids(await list({ roots_only: true, automated: "only" }, context)),
      ).toEqual(named(roots(automated)));
    }
    expect(ids(await list({ roots_only: true, automated: "exclude" }))).toEqual(
      ["lateUncounted", "legacyNoUsage", "legacyReplied", "person", "started"],
    );
  });

  // @req R-DASH-50
  it("binds the cursor to the automated choice and rejects an unknown value", async () => {
    const first = await list({ automated: "exclude", limit: 1 });
    expect(first.result.cursor).not.toBeNull();
    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await list({ automated: "exclude", limit: 2, cursor });
      paged.push(...page.result.items.map((item) => item.session_id));
      cursor = page.result.cursor;
    } while (cursor !== null);
    expect(titled(paged)).toEqual(
      named(visible(false).filter((entry) => entry.automation === null)),
    );
    expect(new Set(paged).size).toBe(paged.length);
    await expect(
      list({ automated: "only", limit: 1, cursor: first.result.cursor }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
    await expect(
      list({ limit: 1, cursor: first.result.cursor }),
    ).rejects.toMatchObject({ code: "INVALID_CURSOR" });
    await expect(list({ automated: "hide" })).rejects.toThrow();
  });
});

describe("automated sessions through ingest", () => {
  let organization: Awaited<ReturnType<typeof provisionOrganization>>;
  let native: ReturnType<typeof traceServices>;
  let organizationId: string;
  const machine = uuidv7();
  const envelope = (
    nativeId: string,
    records: IngestRecord[] = [],
    context: Partial<IngestEnvelope["context"]> = {},
  ): IngestEnvelope =>
    testEnvelope({
      harnessSessionId: nativeId,
      batchId: uuidv7(),
      installationId: machine,
      records,
      cursor: String(records.length),
      context,
    });
  const control = (id: string) =>
    db.prisma.traceSessionControl.findFirstOrThrow({ where: { id } });
  const automationOf = async (id: string) =>
    (await sessions.get(organization.context, { session_id: id })).result.header
      ?.automation;
  const reply = (pos: number, text: string): IngestRecord => ({
    pos,
    key: `record-${String(pos)}`,
    sourceVersion: 0,
    line: JSON.stringify({
      type: "assistant",
      uuid: `record-${String(pos)}`,
      message: { content: [{ type: "text", text }], model: "captured-model" },
    }),
  });

  beforeAll(async () => {
    organization = await provisionOrganization(db, "automation-ingest");
    organizationId = requireCaller(organization.context).organizationId;
    native = traceServices(db);
    defer(() => native.close());
  }, 120_000);

  // @req R-ING-21
  it("records the launcher's mark once, from any batch, and never withdraws it", async () => {
    // Marked from its first batch, with a model reply: `marked`, not a person's session.
    const first = uuidv7();
    const created = await native.publish(
      organization.context,
      envelope(
        first,
        [textRecord(0, "run the nightly job"), reply(1, "Done.")],
        {
          automated: true,
        },
      ),
    );
    const id = created.result.sessionId;
    expect((await control(id)).automated).toBe(true);
    expect(await automationOf(id)).toBe("marked");
    // A later batch from an environment without the variable does not clear it.
    const later = envelope(first, [reply(2, "Still done.")]);
    later.sourcePos = 2;
    later.cursor = "3";
    await native.publish(organization.context, later);
    expect((await control(id)).automated).toBe(true);
    expect(await automationOf(id)).toBe("marked");
    expect(await native.header(organizationId, id)).toMatchObject({
      message_count: 3,
      assistant_message_count: 2,
    });

    // An unmarked session answers to its own evidence, and a batch with no records that
    // carries the mark sets it without a new revision.
    const second = uuidv7();
    const plain = await native.publish(
      organization.context,
      envelope(second, [textRecord(0, "explain this"), reply(1, "Sure.")]),
    );
    const plainId = plain.result.sessionId;
    expect(await control(plainId)).toMatchObject({ automated: false });
    expect(await automationOf(plainId)).toBeNull();
    const before = (await control(plainId)).acceptedRevision;
    const emptySync = envelope(second, [], { automated: true });
    emptySync.sourcePos = 1;
    emptySync.cursor = "2";
    await native.ingest.execute(organization.context, emptySync);
    expect(await control(plainId)).toMatchObject({
      automated: true,
      acceptedRevision: before,
    });
    expect(await automationOf(plainId)).toBe("marked");

    // The mark is true or absent on the wire; false is not a way to unmark.
    expect(
      ingestEnvelopeSchema.safeParse({
        ...envelope(uuidv7()),
        context: { ...envelope(uuidv7()).context, automated: false },
      }).success,
    ).toBe(false);
  });

  // @req R-DASH-49 @req R-ING-21
  it("counts the model's own messages at projection, so a prompt without a reply is no_turn once it ends", async () => {
    const nativeId = uuidv7();
    const start = envelope(nativeId, [
      textRecord(0, "/"),
      {
        pos: 1,
        key: "record-1",
        sourceVersion: 0,
        line: JSON.stringify({
          type: "system",
          uuid: "record-1",
          content: "local command metadata",
        }),
      },
    ]);
    const accepted = await native.publish(organization.context, start);
    const id = accepted.result.sessionId;
    expect(await native.header(organizationId, id)).toMatchObject({
      message_count: 2,
      assistant_message_count: 0,
    });
    // Still active a moment after it started: not classified yet.
    expect(await automationOf(id)).toBeNull();
    const end = envelope(nativeId);
    end.behavior = "end";
    end.nativeEvent = "SessionEnd";
    end.sourcePos = 1;
    end.cursor = "2";
    end.sentAt = new Date(Date.parse(start.sentAt) + 1000).toISOString();
    end.end = {
      reason: "other",
      head: null,
      observedCommits: [],
      observedDiffStat: null,
      dirtyFileCount: null,
    };
    await native.publish(organization.context, end);
    expect(await control(id)).toMatchObject({ status: "ENDED" });
    expect(await automationOf(id)).toBe("no_turn");
    // Still stored and readable: get returns its messages, metadata included on request.
    const read = await sessions.get(organization.context, {
      session_id: id,
      kinds: ["TEXT", "META"],
    });
    expect(read.result.messages.map((message) => message.role)).toEqual([
      "USER",
      "SYSTEM",
    ]);
  });

  // @req R-LNK-08
  it("links a Claude Code session to the session that launched it from the transcript alone, in either arrival order", async () => {
    const lines = readFileSync(
      new URL(
        "../../../fixtures/transcripts/claude-code/spawned-child.jsonl",
        import.meta.url,
      ),
      "utf8",
    )
      .trimEnd()
      .split("\n");
    const parentNative = "710a6816-e18e-4352-9751-b2e3f4c87b0e";
    const childNative = "ba5040ba-842d-4500-a8ce-10d80afd8de3";
    // Child first: the edge waits on the launcher's native id, and the child is already
    // counted as launched by a session.
    const child = await native.publish(
      organization.context,
      envelope(childNative, lineRecords(lines)),
    );
    const childId = child.result.sessionId;
    expect(await control(childId)).toMatchObject({
      parentRelation: "SPAWNED",
      parentNativeRef: parentNative,
      parentSessionId: null,
      automated: false,
    });
    expect(await automationOf(childId)).toBe("spawned");
    const parent = await native.publish(
      organization.context,
      envelope(parentNative, [textRecord(0, "launch"), reply(1, "Launched.")]),
    );
    expect(await control(childId)).toMatchObject({
      parentSessionId: parent.result.sessionId,
      parentRelation: "SPAWNED",
    });
    const header = (
      await sessions.get(organization.context, { session_id: childId })
    ).result.header;
    expect(header).toMatchObject({
      automation: "spawned",
      parent_session_id: parent.result.sessionId,
      parent_relation: "SPAWNED",
      entrypoint: "sdk-cli",
    });
    expect(await automationOf(parent.result.sessionId)).toBeNull();
    // The child now sits inside its launcher: the root list no longer carries it.
    const roots = await sessions.list(organization.context, {
      roots_only: true,
      limit: 100,
    });
    const listed = roots.result.items.map((item) => item.session_id);
    expect(listed).toContain(parent.result.sessionId);
    expect(listed).not.toContain(childId);

    // Parent first, in another organization: the same transcript links at once.
    const other = await provisionOrganization(db, "automation-ingest-other");
    const otherParent = await native.publish(
      other.context,
      envelope(parentNative, [textRecord(0, "launch"), reply(1, "Launched.")]),
    );
    const otherChild = await native.publish(
      other.context,
      envelope(childNative, lineRecords(lines)),
    );
    expect(await control(otherChild.result.sessionId)).toMatchObject({
      parentSessionId: otherParent.result.sessionId,
      parentRelation: "SPAWNED",
    });
    expect(otherParent.result.sessionId).not.toBe(parent.result.sessionId);
  });
});

describe("the automated list filter at the read-path measurement floor", () => {
  /** 400 root sessions of 100 messages: 40,000 messages, half of them automated. */
  const SESSIONS = 400;
  const MESSAGES = 100;
  let owner: ServiceContext;
  let reader: ServiceContext;

  beforeAll(async () => {
    const organization = await provisionOrganization(db, "automation-floor");
    owner = organization.owner;
    reader = (
      await provisionMember(db, organization.owner, "floor-reader@example.com")
    ).owner;
    const caller = requireCaller(organization.context);
    const ids: string[] = [];
    const marked: string[] = [];
    for (let index = 0; index < SESSIONS; index++) {
      const startedAt = new Date(
        Date.UTC(2026, 7, 1 + (index % 28), index % 24),
      );
      // In turn: marked by its launcher, ended without a reply, projected before the
      // reply count existed (null, not judged), and a counted reply.
      const kind = index % 4;
      const session = await fixtures.sessionFor(organization.context, {
        fields: {
          repo_name: `host/team/floor-${String(index % 5)}`,
          started_at: startedAt,
          last_activity_at: new Date(startedAt.getTime() + 3_600_000),
          message_count: MESSAGES,
          assistant_message_count: kind === 1 ? 0 : kind === 2 ? null : 50,
          output_tokens: kind === 1 ? "0" : "900",
          models_used: kind === 1 ? [] : ["model-a"],
        },
      });
      ids.push(session.id);
      if (kind === 0) marked.push(session.id);
    }
    await db.prisma.traceSessionControl.updateMany({
      where: { id: { in: ids } },
      data: { status: "ENDED" },
    });
    await db.prisma.traceSessionControl.updateMany({
      where: { id: { in: marked } },
      data: { automated: true },
    });
    const controls = await db.prisma.traceSessionControl.findMany({
      where: { id: { in: ids } },
      select: { id: true, publishedRevision: true, redactionGeneration: true },
    });
    const rows = controls.flatMap((control) =>
      Array.from({ length: MESSAGES }, (_, seq) =>
        validateTraceRow("messages", {
          ...emptyTraceRow("messages"),
          deleted: 0,
          fingerprint: "a".repeat(64),
          organization_id: caller.organizationId,
          session_id: control.id,
          generation: control.redactionGeneration,
          revision: control.publishedRevision,
          message_id: randomUUID(),
          seq,
          role: seq % 2 ? "ASSISTANT" : "USER",
          kind: "TEXT",
          content: `Automation floor message ${String(seq)} of ${control.id}`,
          search_text: `Automation floor message ${String(seq)}`,
          searchable: true,
          tool_input: "null",
          received_at: new Date(Date.UTC(2026, 7, 1, 0, seq)),
        }),
      ),
    );
    for (let offset = 0; offset < rows.length; offset += 10_000)
      await fixtures.client.insert({
        table: "messages",
        values: rows.slice(offset, offset + 10_000),
        format: "JSONEachRow",
      });
  }, 300_000);

  // @req R-DASH-50
  it("pages and totals the filtered list in one scan as admin and as a member, four requests in flight", async () => {
    const timed = async (
      context: ServiceContext,
      automated: "include" | "exclude" | "only",
    ) => {
      const began = performance.now();
      const { result } = await sessions.list(context, {
        roots_only: true,
        automated,
        limit: 50,
      });
      return { result, ms: performance.now() - began };
    };
    for (const [label, context] of [
      ["admin", owner],
      ["member", reader],
    ] as const) {
      for (const [automated, expected] of [
        ["include", SESSIONS],
        ["exclude", SESSIONS / 2],
        ["only", SESSIONS / 2],
      ] as const) {
        const runs = await Promise.all(
          Array.from({ length: 4 }, () => timed(context, automated)),
        );
        for (const run of runs) {
          expect(run.result.items).toHaveLength(50);
          expect(run.result.total).toEqual({
            sessions: expected,
            messages: expected * MESSAGES,
          });
          expect(
            run.result.items.every(
              (item) =>
                automated === "include" ||
                (item.automation === null) === (automated === "exclude"),
            ),
          ).toBe(true);
        }
        console.info(
          `session list automated=${automated} as ${label}: ${runs.map((run) => run.ms.toFixed(0)).join(" / ")} ms for four concurrent requests`,
        );
        // Well under the 5 s reader limit with four requests in flight.
        expect(Math.max(...runs.map((run) => run.ms))).toBeLessThan(2500);
      }
    }
  }, 120_000);
});
