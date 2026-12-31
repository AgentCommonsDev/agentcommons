import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { TraceFixtures } from "../../../packages/traces/test/fixtures.js";
import {
  PUSHED_CONTROL_IDS,
  sessionIdsBound,
} from "../../../packages/traces/src/views/base.js";
import { createTraceClient } from "@agentcommons/traces";
import { SessionService } from "../src/services/session.js";
import { CursorCodec } from "../src/services/cursor.js";
import type { ServiceContext } from "../src/services/context.js";
import {
  releaser,
  syntheticContext,
  syntheticOrganization,
} from "./support.js";

// The hosted corpus held 31,000 sessions in 146,000 header rows in December 2026. Reading
// one session's header then scanned every header row of the organization (988,000 rows,
// 586 MB, 2.9 s) and the list page did the same at the 256 MiB reader limit (ADR 0111).
// This fixture is that corpus's shape: a session read whose cost grows with the number of
// sessions in the organization fails its bound here.
const SESSIONS = 30_000;
const REVISIONS = 5;
const FILES = 4;
const PROMPT_BYTES = 1_500;
const REPO = "github.com/acme/scale";
const org = "org-session-scale";
const keyId = "key-session-scale";
const installationId = randomUUID();
const started = new Date("2026-08-01T00:00:00Z");
const { defer, release } = releaser();
let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let fixtures: TraceFixtures;
let sessions: SessionService;

/** Session `index` of the fixture; ClickHouse derives the same id from the row number. */
const sessionId = (index: number) =>
  `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`;
const sessionIdSql = (index: string) =>
  `toUUID(concat('00000000-0000-4000-8000-',leftPad(lower(hex(toUInt64(${index})+1)),12,'0')))`;
/** One session has more subagents than a control read names as a list (ADR 0112). */
const WIDE_PARENT = 999;
const WIDE_CHILDREN = 200;
/**
 * Every tenth session is a subagent of the one before it; the sessions after
 * `WIDE_PARENT` are otherwise its subagents.
 */
const parentOf = (index: number) =>
  index % 10 === 5
    ? sessionId(index - 1)
    : index > WIDE_PARENT && index <= WIDE_PARENT + WIDE_CHILDREN
      ? sessionId(WIDE_PARENT)
      : null;
const startedAt = (index: number) => new Date(started.getTime() + index * 1000);
const context = (admin: boolean): ServiceContext =>
  syntheticContext(org, { admin });

beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  fixtures = new TraceFixtures(db);
  defer(() => fixtures.close());
  sessions = new SessionService({
    prisma: db.prisma,
    readers: db.traceReaders,
    audit: db.audit,
    cursors: new CursorCodec("session-read-scale-cursor-secret-with-entropy"),
  });
  await syntheticOrganization(db, {
    organizationId: org,
    keyId,
    installationId,
  });
  for (let offset = 0; offset < SESSIONS; offset += 2_000)
    await db.prisma.traceSessionControl.createMany({
      data: Array.from(
        { length: Math.min(2_000, SESSIONS - offset) },
        (_unused, step) => {
          const index = offset + step;
          const id = sessionId(index);
          const parent = parentOf(index);
          return {
            id,
            organizationId: org,
            harness: "CODEX" as const,
            nativeIdentity: id,
            harnessSessionId: id,
            userId: "owner",
            ingestApiKeyId: keyId,
            installationId,
            startedAt: startedAt(index),
            lastActivityAt: startedAt(index),
            parentSessionId: parent,
            parentRelation: parent ? ("SUBAGENT" as const) : null,
            visibility: "PUBLIC" as const,
            publishedRevision: BigInt(REVISIONS),
            acceptedRevision: BigInt(REVISIONS),
            projectionState: "published",
          };
        },
      ),
    });
  const parameters = {
    organization: org,
    key: keyId,
    installation: installationId,
    count: SESSIONS,
    repo: REPO,
    prompt: PROMPT_BYTES,
    start: started.toISOString().replace("T", " ").replace("Z", ""),
  };
  // Row n is revision n / SESSIONS + 1 of session n % SESSIONS, as a session republished
  // on every sync: only the newest of the five is what a reader resolves.
  await fixtures.client.command({
    query: `INSERT INTO sessions
      (organization_id,session_id,harness,harness_session_id,user_id,ingest_api_key_id,
       installation_id,cwd,repo_name,branch,model,models_used,tools_used,started_at,
       last_activity_at,status,title,first_prompt,observed_commits,observed_diff_stat,
       message_count,assistant_message_count,tool_call_count,input_tokens,output_tokens,
       revision,generation,deleted,fingerprint)
      SELECT {organization:String},${sessionIdSql("number % {count:UInt64}")} AS id,'CODEX',toString(id),
        'owner',{key:String},{installation:UUID},'/repo',
        if(number % 2 = 0,{repo:String},'github.com/acme/other'),'main','model-a',['model-a'],['Read'],
        {start:DateTime64(6,'UTC')}+toIntervalSecond(number % {count:UInt64}) AS at,at,'ACTIVE',
        concat('Scale session ',toString(number % {count:UInt64}),' r',toString(intDiv(number,{count:UInt64})+1)),
        repeat('p',{prompt:UInt64}),'null','null',
        toUInt32(10+intDiv(number,{count:UInt64})),1,3,100,100,
        intDiv(number,{count:UInt64})+1,0,0,repeat('a',64)
      FROM numbers({total:UInt64})`,
    query_params: { ...parameters, total: SESSIONS * REVISIONS },
    abort_signal: AbortSignal.timeout(300_000),
  });
  await fixtures.client.command({
    query: `INSERT INTO session_files
      (organization_id,session_id,file_id,path,ops,revision,generation,deleted,fingerprint)
      SELECT {organization:String},${sessionIdSql("number % {count:UInt64}")},
        concat('src/file-',toString(intDiv(number,{count:UInt64})),'.ts') AS path,path,['edit'],
        1,0,0,repeat('a',64)
      FROM numbers({total:UInt64})`,
    query_params: { ...parameters, total: SESSIONS * FILES },
    abort_signal: AbortSignal.timeout(300_000),
  });
}, 900_000);
afterAll(release);

/** The slowest of three runs of `read`, in milliseconds, and the last result. */
async function timed<T>(read: () => Promise<T>) {
  let slowest = 0;
  let value: T | undefined;
  for (let run = 0; run < 3; run += 1) {
    const from = performance.now();
    value = await read();
    slowest = Math.max(slowest, performance.now() - from);
  }
  return { ms: slowest, value: value as T };
}

// @req R-GET-11 @req R-GET-09
for (const admin of [true, false])
  it(`reads one session, its tree and the list page under the reader limits (${admin ? "admin" : "member"})`, async () => {
    const child = SESSIONS - 5;
    expect(parentOf(child)).toBe(sessionId(child - 1));
    const get = await timed(() =>
      sessions.get(context(admin), { session_id: sessionId(child) }),
    );
    expect(get.value.result.header).toMatchObject({
      session_id: sessionId(child),
      title: `Scale session ${String(child)} r${String(REVISIONS)}`,
      message_count: 10 + REVISIONS - 1,
      file_count: FILES,
      child_count: 0,
      parent: { session_id: sessionId(child - 1) },
    });
    const parent = await timed(() =>
      sessions.get(context(admin), { session_id: sessionId(child - 1) }),
    );
    expect(parent.value.result.header).toMatchObject({
      session_id: sessionId(child - 1),
      child_count: 1,
      parent: null,
      children: [{ session_id: sessionId(child) }],
    });
    const tree = await timed(() =>
      sessions.tree(context(admin), sessionId(child)),
    );
    const list = await timed(() =>
      sessions.list(context(admin), { limit: 50 }),
    );
    expect(list.value.result.total).toEqual({
      sessions: SESSIONS,
      messages: SESSIONS * (10 + REVISIONS - 1),
    });
    expect(list.value.result.items.map((item) => item.session_id)).toEqual(
      Array.from({ length: 50 }, (_unused, step) =>
        sessionId(SESSIONS - 1 - step),
      ),
    );
    const filtered = await timed(() =>
      sessions.list(context(admin), {
        limit: 10,
        roots_only: true,
        filters: { repo_name: [REPO] },
        sort: "reuse_count",
      }),
    );
    // Half the sessions are in the repository; the wide parent's are not roots.
    expect(filtered.value.result.total.sessions).toBe(
      SESSIONS / 2 - WIDE_CHILDREN / 2,
    );
    // The pages the install hook's recall index reads, one after another (§6.2).
    const recallPage = (cursor: string | null) =>
      sessions.list(context(admin), {
        limit: 100,
        roots_only: true,
        recall: true,
        filters: { repo_name: [REPO] },
        cursor,
      });
    const recall = await timed(() => recallPage(null));
    expect(recall.value.result.items).toHaveLength(100);
    expect(recall.value.result.items[0]?.files).toHaveLength(FILES);
    const recallIndex = await timed(async () => {
      const seen = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < 5; page += 1) {
        const { result } = await recallPage(cursor);
        for (const item of result.items) seen.add(item.session_id);
        cursor = result.cursor;
      }
      return seen.size;
    });
    expect(recallIndex.value).toBe(500);
    // A session with more children than one bounded read names: its header still lists
    // the first ten started, and counts them all.
    const wideChildren = Array.from(
      { length: WIDE_CHILDREN },
      (_unused, step) => WIDE_PARENT + 1 + step,
    ).filter((index) => index % 10 !== 5);
    expect(wideChildren.length).toBeGreaterThan(PUSHED_CONTROL_IDS);
    const wide = await timed(() =>
      sessions.get(context(admin), { session_id: sessionId(WIDE_PARENT) }),
    );
    expect(wide.value.result.header).toMatchObject({
      session_id: sessionId(WIDE_PARENT),
      title: `Scale session ${String(WIDE_PARENT)} r${String(REVISIONS)}`,
      child_count: wideChildren.length,
      children: wideChildren
        .slice(0, 10)
        .map((index) => ({ session_id: sessionId(index) })),
    });
    // Wall-clock numbers on shared hardware are a report, not a bound: SCALE_TIMINGS
    // names a file to append them to. The bound is that every read above succeeded under
    // the reader's memory and time limits.
    if (process.env.SCALE_TIMINGS)
      appendFileSync(
        process.env.SCALE_TIMINGS,
        `${admin ? "admin" : "member"} ${JSON.stringify({
          get: Math.round(get.ms),
          get_parent: Math.round(parent.ms),
          tree: Math.round(tree.ms),
          list: Math.round(list.ms),
          list_filtered: Math.round(filtered.ms),
          recall_page: Math.round(recall.ms),
          recall_index: Math.round(recallIndex.ms),
          get_wide: Math.round(wide.ms),
        })}\n`,
      );
  }, 600_000);

// @req R-GET-11
it("sends a bounded control read to PostgreSQL as a keyed read", async () => {
  // The migration principal reads control without a caller's policy. What ClickHouse read
  // from the PostgreSQL-engine table is what PostgreSQL returned.
  const administrator = createTraceClient({
    url: db.traceMigration.url,
    username: db.traceMigration.username,
    password: db.traceMigration.password,
  });
  defer(() => administrator.close());
  const controlRowsRead = async (ids: readonly string[]) => {
    const result = await administrator.query({
      query: `SELECT count() FROM ${db.traceConfig.database}.control_session_scope WHERE organization_id={organization:String} AND ${sessionIdsBound("ids").control(["session_id", "parent_session_id"])}`,
      query_params: { organization: org, ids: [...ids] },
      format: "JSONCompact",
    });
    const body: { data: [string][] } = await result.json();
    const summary = result.response_headers["x-clickhouse-summary"];
    if (typeof summary !== "string") throw new Error("no query summary");
    const read = (JSON.parse(summary) as { read_rows: string }).read_rows;
    return { matched: Number(body.data[0]?.[0]), read: Number(read) };
  };
  // The filter names its array a fixed number of times. Copied per list element, a read
  // of a long id list costs the square of its length (ADR 0112).
  expect(
    sessionIdsBound("ids")
      .control(["session_id", "parent_session_id"])
      .split("{ids:Array(UUID)}").length - 1,
  ).toBe(3);
  const child = SESSIONS - 5;
  // A parent: its own row and the row of its one child.
  expect(await controlRowsRead([sessionId(child - 1)])).toEqual({
    matched: 2,
    read: 2,
  });
  const most = Array.from({ length: PUSHED_CONTROL_IDS }, (_unused, step) =>
    sessionId(step * 10),
  );
  expect(await controlRowsRead(most)).toEqual({
    matched: PUSHED_CONTROL_IDS,
    read: PUSHED_CONTROL_IDS,
  });
  // One id more than the list holds: the array form, as correct, reads the organization.
  expect(await controlRowsRead([...most, sessionId(child - 1)])).toEqual({
    matched: PUSHED_CONTROL_IDS + 2,
    read: SESSIONS,
  });
}, 600_000);
