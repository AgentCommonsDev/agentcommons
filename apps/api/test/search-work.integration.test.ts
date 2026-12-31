import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentSearchOutput } from "@agentcommons/core";
import { TraceFixtures } from "../../../packages/traces/test/fixtures.js";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { CursorCodec } from "../src/services/cursor.js";
import type { ServiceContext } from "../src/services/context.js";
import { Parameters } from "../src/repositories/read-model.js";
import { pickSessions } from "../src/repositories/search.js";
import { SearchService } from "../src/services/search.js";
import { countingReaders, scansPerRelation } from "./query-counter.js";
import {
  releaser,
  syntheticContext,
  syntheticOrganization,
} from "./support.js";

/**
 * The `search` tool's own reading of a corpus (ADR 0119): rows of work, authors, plain dates
 * and names, and the list an empty query gives.
 */
const { defer, release } = releaser();
let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let fixtures: TraceFixtures;
let search: SearchService;
let counted: ReturnType<typeof countingReaders>;
/** The most sessions one statement can search; a search of all of them exceeds any number. */
let mostSessions = Infinity;
/** What `run` gives when no statement can search more than `most` sessions. */
async function inBatchesOf<T>(most: number, run: () => Promise<T>): Promise<T> {
  mostSessions = most;
  try {
    return await run();
  } finally {
    mostSessions = Infinity;
  }
}

const org = "work-org";
const machine = randomUUID();
const otherMachine = randomUUID();
const members = {
  owner: { name: "Olive Owner", email: "owner@example.test" },
  ada: { name: "Ada Example", email: "ada@example.test" },
  sam: { name: "Sam First", email: "sam@example.test" },
  samuel: { name: "Sam Second", email: "samuel@example.test" },
  /** Runs one private session, so only an administrator knows of them. */
  hidden: { name: "Hidden Member", email: "hidden@example.test" },
} as const;
type MemberId = keyof typeof members;

interface Turn {
  content: string;
  at: string;
  role?: "USER" | "ASSISTANT";
  author?: string | null;
}
async function seed(options: {
  title: string;
  turns: readonly Turn[];
  user?: MemberId;
  parent?: { id: string; relation: "SUBAGENT" | "FORK" | "SPAWNED" };
  copyKey?: string;
  replies?: number | null;
  startedAt?: string;
  installationId?: string;
  visibility?: "PUBLIC" | "PRIVATE";
  status?: "ACTIVE" | "ENDED";
}): Promise<string> {
  const user = options.user ?? "owner";
  const first = options.turns[0]?.at ?? "2026-08-01T00:00:00Z";
  const last = options.turns.at(-1)?.at ?? first;
  const id = await fixtures.session({
    organizationId: org,
    userId: user,
    keyId: `key-${user}`,
    installationId: options.installationId ?? otherMachine,
    ...(options.parent ? { parent: options.parent.id } : {}),
    visibility: options.visibility ?? "PUBLIC",
    fields: {
      title: options.title,
      branch: "main",
      started_at: options.startedAt ?? first,
      message_count: options.turns.length,
      assistant_message_count:
        options.replies === undefined ? 1 : options.replies,
      copy_key: options.copyKey ?? null,
    },
  });
  await db.prisma.traceSessionControl.update({
    where: { organizationId_id: { organizationId: org, id } },
    data: {
      startedAt: new Date(options.startedAt ?? first),
      lastActivityAt: new Date(last),
      status: options.status ?? "ENDED",
      ...(options.parent ? { parentRelation: options.parent.relation } : {}),
    },
  });
  for (const [seq, turn] of options.turns.entries())
    await fixtures.insert("messages", id, {
      message_id: randomUUID(),
      seq,
      block_index: 0,
      role: turn.role ?? "USER",
      kind: "TEXT",
      author:
        turn.author === undefined
          ? turn.role === "ASSISTANT"
            ? null
            : "PERSON"
          : turn.author,
      content: turn.content,
      tool_input: "null",
      searchable: true,
      search_text: turn.content,
      timestamp: turn.at,
      received_at: new Date(turn.at),
    });
  return id;
}
const context = (options: { admin?: boolean; machine?: string } = {}) => {
  const base = syntheticContext(org, {
    userId: "owner",
    admin: options.admin ?? false,
  });
  if (!base.caller) throw new Error("A synthetic context has a caller.");
  return {
    ...base,
    caller: { ...base.caller, installationId: options.machine ?? null },
  } satisfies ServiceContext;
};
const ask = async (
  input: Record<string, unknown>,
  as: ServiceContext = context(),
): Promise<AgentSearchOutput> =>
  (await search.forAgent(as, input, { publicUrl: "https://commons.example" }))
    .result;
const ids = (output: AgentSearchOutput) =>
  output.results.map((row) => row.session_id);
/** Every row of every page, in order. */
async function pages(input: Record<string, unknown>) {
  const rows: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await ask({ ...input, cursor: cursor ?? null });
    rows.push(...ids(page));
    cursor = page.cursor;
  } while (cursor !== undefined);
  return rows;
}

beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  fixtures = new TraceFixtures(db);
  defer(() => fixtures.close());
  await syntheticOrganization(db, {
    organizationId: org,
    keyId: "key-owner",
    installationId: machine,
    userId: "owner",
  });
  await db.prisma.installation.create({
    data: {
      organizationId: org,
      id: otherMachine,
      hostname: "other",
      osUser: "fixture",
      platform: "linux",
      arch: "x64",
    },
  });
  for (const [id, { name, email }] of Object.entries(members)) {
    await db.prisma.user.upsert({
      where: { id },
      create: { id, name, email },
      update: { name, email },
    });
    if (id === "owner") continue;
    await db.prisma.apikey.create({
      data: {
        id: `key-${id}`,
        referenceId: org,
        key: `fixture-hash-${id}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        permissions: "{}",
      },
    });
    await db.prisma.apiKeyOwner.create({
      data: { keyId: `key-${id}`, organizationId: org, userId: id },
    });
  }
  counted = countingReaders(db.traceReaders, (sql, parameters) => {
    if (mostSessions === Infinity || !sql.includes("total_rows")) return false;
    const named = /m\.session_id IN \{(\w+):/.exec(sql)?.[1];
    const sessions = named === undefined ? null : parameters[named];
    return !Array.isArray(sessions) || sessions.length > mostSessions;
  });
  search = new SearchService({
    prisma: db.prisma,
    readers: counted.readers,
    audit: db.audit,
    cursors: new CursorCodec("search-work-cursor-secret-with-entropy"),
  });
}, 300_000);
afterAll(release);

describe("rows of work", () => {
  // @req R-SRCH-26 @req R-MCP-16
  it("gives a session, its subagents and its copies one row that names the message that matched", async () => {
    const at = "2026-03-01T10:00:00Z";
    const root = await seed({
      title: "Original",
      copyKey: "copied-work",
      turns: [{ content: "quillwork unrelated padding words follow here", at }],
    });
    const run = await seed({
      title: "Its run",
      parent: { id: root, relation: "SUBAGENT" },
      turns: [
        { content: "nothing", at },
        { content: "quillwork", at },
      ],
    });
    await seed({
      title: "Moved copy",
      copyKey: "copied-work",
      turns: [{ content: "quillwork unrelated padding words follow here", at }],
    });
    const lone = await seed({
      title: "Lone",
      turns: [{ content: "some quillwork among several other words", at }],
    });

    const found = await ask({ query: "quillwork" });
    expect(found).toMatchObject({ complete: true, total_sessions: 2 });
    expect(found.results[0]).toMatchObject({
      title: "Its run",
      session_id: run,
      root_session_id: root,
      copies_hidden: 1,
      match: { seq: 1, author: "PERSON" },
    });
    expect(ids(found)).toEqual([run, lone]);
    expect(found.results[1]).not.toHaveProperty("copies_hidden");
    expect(found.results[1]).not.toHaveProperty("root_session_id");

    // The dashboard keeps a row per session.
    const rest = await search.execute(context(), { query: "quillwork" });
    expect(rest.result.total.sessions).toBe(4);
    // A named session answers for itself.
    const named = await ask({
      query: "quillwork",
      filters: { session_id: [root, run] },
    });
    expect(new Set(ids(named))).toEqual(new Set([root, run]));
    expect(named).toMatchObject({ total_sessions: 2 });
  });

  // @req R-SRCH-26
  it("pages through every row once while a session goes on writing", async () => {
    const written: string[] = [];
    for (let index = 0; index < 7; index += 1) {
      const root = await seed({
        title: `Paged ${String(index)}`,
        turns: [
          {
            content: `paperclip ${"word ".repeat(index)}`,
            at: `2026-03-02T0${String(index)}:00:00Z`,
          },
        ],
      });
      written.push(root);
      await seed({
        title: "Run",
        parent: { id: root, relation: "SUBAGENT" },
        turns: [
          {
            content: `paperclip ${"word ".repeat(index)}`,
            at: `2026-03-02T0${String(index)}:30:00Z`,
          },
        ],
      });
    }
    const rows = await pages({ query: "paperclip", limit: 2 });
    expect(rows).toHaveLength(7);
    const first = await ask({ query: "paperclip", limit: 3 });
    // The last row's work gains a better match after the first page was read.
    const late = written[6] ?? "";
    await fixtures.insert("messages", late, {
      message_id: randomUUID(),
      seq: 9,
      block_index: 0,
      role: "USER",
      kind: "TEXT",
      author: "PERSON",
      content: "paperclip",
      tool_input: "null",
      searchable: true,
      search_text: "paperclip",
      timestamp: "2026-03-03T00:00:00Z",
      received_at: new Date("2026-03-03T00:00:00Z"),
    });
    const rest: string[] = [];
    let cursor = first.cursor;
    while (cursor !== undefined) {
      const page = await ask({ query: "paperclip", limit: 3, cursor });
      rest.push(...ids(page));
      cursor = page.cursor;
    }
    expect([...ids(first), ...rest]).toEqual(rows);
  });

  // @req R-SRCH-18 @req R-SRCH-26
  it("continues a relaxed page with the matcher that opened it", async () => {
    for (const title of ["One", "Two", "Three"])
      await seed({
        title,
        turns: [
          { content: "gherkin", at: "2026-03-04T00:00:00Z" },
          { content: "trombone", at: "2026-03-04T00:01:00Z" },
        ],
      });
    const rows = await pages({ query: "gherkin trombone", limit: 2 });
    expect(new Set(rows).size).toBe(3);
    expect(rows).toHaveLength(3);
  });

  // @req R-SRCH-18 @req R-SRCH-26
  it("keeps a session out of later relaxed pages when it gains its missing word after the first", async () => {
    const words = (at: string) => [
      { content: "marimba", at: `${at}T00:00:00Z` },
      { content: "sextant", at: `${at}T00:01:00Z` },
    ];
    for (const title of ["One", "Two", "Three"])
      await seed({ title, turns: words("2026-03-06") });
    const half = await seed({
      title: "Half",
      turns: [{ content: "marimba", at: "2026-03-06T00:00:00Z" }],
    });
    const input = { query: "marimba sextant", limit: 2 };
    const first = await ask(input);
    expect(first).toMatchObject({ complete: true, total_sessions: 3 });
    await fixtures.insert("messages", half, {
      message_id: randomUUID(),
      seq: 1,
      block_index: 0,
      role: "USER",
      kind: "TEXT",
      author: "PERSON",
      content: "sextant",
      tool_input: "null",
      searchable: true,
      search_text: "sextant",
      timestamp: "2026-03-07T00:00:00Z",
      received_at: new Date("2026-03-07T00:00:00Z"),
    });
    const next = await ask({ ...input, cursor: first.cursor });
    expect(next).toMatchObject({ complete: true, total_sessions: 3 });
    expect(ids(next)).toHaveLength(1);
    expect(ids(next)).not.toContain(half);
    expect(await ask(input)).toMatchObject({ total_sessions: 4 });
  });

  // @req R-SRCH-16 @req R-SRCH-26
  it("splits a piece of work too large for one batch and still gives it one row", async () => {
    const at = "2026-03-08T00:00:00Z";
    const turns = [{ content: "theodolite among other words", at }];
    const work: string[] = [];
    for (const title of ["Original", "Copy"]) {
      const root = await seed({ title, copyKey: "surveyed", turns });
      work.push(root);
      for (let index = 0; index < 3; index += 1)
        await seed({
          title: `Run ${String(index)}`,
          parent: { id: root, relation: "SUBAGENT" },
          turns:
            index === 1 && title === "Copy"
              ? [{ content: "theodolite", at }]
              : turns,
        });
    }
    await seed({ title: "Lone", turns });
    const day = { since: "2026-03-08", until: "2026-03-08" };
    for (const input of [
      { query: "theodolite", filters: { since: "2026-03-08" } },
      { query: "theodolite", filters: { session_id: work } },
      { query: "", filters: day },
      { query: "", filters: day, include_subagents: true },
    ]) {
      const whole = await ask(input);
      expect(whole.complete).toBe(true);
      for (const most of [1, 3])
        expect(await inBatchesOf(most, () => ask(input))).toEqual(whole);
    }
    const [row] = (await ask({ query: "theodolite" })).results;
    expect(row).toMatchObject({ title: "Run 1", copies_hidden: 1 });
  });

  // @req R-SRCH-28
  it("covers no purged session, whose emptied header an administrator still sees", async () => {
    const at = "2026-03-09T00:00:00Z";
    const kept = await seed({
      title: "Kept",
      turns: [{ content: "kept", at }],
    });
    const purged = await seed({
      title: "Purged",
      turns: [{ content: "purged", at }],
    });
    await db.prisma.traceSessionControl.update({
      where: { organizationId_id: { organizationId: org, id: purged } },
      data: { purgedAt: new Date() },
    });
    const { caller } = context({ admin: true });
    const params = new Parameters();
    const named = params.add([kept, purged], "Array(UUID)");
    const picked = await db.traceReaders.read(caller, (client) =>
      pickSessions(
        client,
        {
          filter: {
            session: [`s.session_id IN ${named}`],
            message: [],
            payload: [],
          },
          params,
          person: null,
          after: null,
          limit: 5,
          callerId: caller.userId,
          scope: "named",
        },
        {},
        5000,
      ),
    );
    expect(picked).toMatchObject([{ session_id: kept, sessions: 1 }]);
  });

  // @req R-SRCH-29
  it("counts a match in an agent's text one fifth, and a summary's in full", async () => {
    const at = "2026-03-05T00:00:00Z";
    const words = "lanternfish seen near the harbour wall";
    const byAuthor: Record<string, string> = {};
    for (const [author, content] of [
      ["AGENT", "lanternfish"],
      ["PERSON", `${words} today`],
      ["SUMMARY", words],
    ] as const)
      byAuthor[author] = await seed({
        title: author,
        turns: [{ content, at, author }],
      });
    const found = await ask({ query: "lanternfish" });
    expect(ids(found)).toEqual([
      byAuthor.SUMMARY,
      byAuthor.PERSON,
      byAuthor.AGENT,
    ]);
    expect(
      found.results.map((row) => "match" in row && row.match.author),
    ).toEqual(["SUMMARY", "PERSON", "AGENT"]);
  });

  // @req R-SRCH-17
  it("names filters in a miss only when the call had some, and never blames the words for what role PERSON left out", async () => {
    const missed = await ask({ query: "absentword" });
    expect(missed).toMatchObject({ complete: true, total_sessions: 0 });
    expect(missed.note).toContain("No indexed message contains");
    expect(missed.note).not.toContain("filters");
    const filtered = await ask({
      query: "absentword",
      filters: { role: "USER" },
    });
    expect(filtered.note).toContain("without the filters");
    await seed({
      title: "Only by an agent",
      turns: [
        { content: "bergamot", at: "2026-03-06T00:00:00Z", author: "AGENT" },
      ],
    });
    const left = await ask({ query: "bergamot", filters: { role: "PERSON" } });
    expect(left).toMatchObject({
      total_sessions: 0,
      hidden: { messages_not_by_person: 1 },
    });
    expect(left.note).not.toContain("No indexed message");
    expect(left.note).toContain("role USER shows them");
  });

  // @req R-SRCH-06
  it("reads each relation once for a page", async () => {
    counted.drain();
    await ask({ query: "quillwork" });
    const scans = scansPerRelation(counted.drain());
    expect(Object.keys(scans).sort()).toEqual([
      "message_metadata",
      "message_payloads",
      "search_messages",
      "session_authors",
      "session_details_by_id",
      "session_places",
    ]);
    for (const [relation, scanned] of Object.entries(scans))
      expect(scanned, relation).toBe(1);
  });
});

describe("filters in an agent's words", () => {
  // @req R-SRCH-27
  it("reads a plain date as the whole UTC day", async () => {
    const [before, start, end, after] = [
      await seed({
        title: "Before",
        turns: [{ content: "daybreak", at: "2026-04-09T23:59:59Z" }],
      }),
      await seed({
        title: "Start",
        turns: [{ content: "daybreak", at: "2026-04-10T00:00:00Z" }],
      }),
      await seed({
        title: "End",
        turns: [{ content: "daybreak", at: "2026-04-10T23:59:59Z" }],
      }),
      await seed({
        title: "After",
        turns: [{ content: "daybreak", at: "2026-04-11T00:00:00Z" }],
      }),
    ];
    const day = await ask({
      query: "daybreak",
      filters: { since: "2026-04-10", until: "2026-04-10" },
    });
    expect(new Set(ids(day))).toEqual(new Set([start, end]));
    const until = await ask({
      query: "daybreak",
      filters: { until: "2026-04-10T00:00:00Z" },
    });
    expect(ids(until)).toEqual([before]);
    const since = await ask({
      query: "daybreak",
      filters: { since: "2026-04-11" },
    });
    expect(ids(since)).toEqual([after]);
  });

  // @req R-SRCH-27 @req R-SEC-03
  // @req R-SRCH-16 @req R-SRCH-27
  it("finds messages older than their session in batches", async () => {
    const resumed = await seed({
      title: "Resumed",
      startedAt: "2026-04-20T00:00:00Z",
      turns: [
        { content: "astrolabe copied", at: "2026-04-10T00:00:00Z" },
        { content: "went on", at: "2026-04-20T00:00:00Z" },
      ],
    });
    const found = await inBatchesOf(50, () =>
      ask({ query: "astrolabe", filters: { until: "2026-04-11" } }),
    );
    expect(found).toMatchObject({ complete: true, total_sessions: 1 });
    expect(ids(found)).toEqual([resumed]);
  });

  it("takes a first name for one member and lists the visible candidates otherwise", async () => {
    const at = "2026-04-12T00:00:00Z";
    const byAda = await seed({
      title: "Ada's",
      user: "ada",
      turns: [{ content: "nameplate", at }],
    });
    for (const user of ["sam", "samuel"] as const)
      await seed({
        title: user,
        user,
        turns: [{ content: "nameplate", at }],
      });
    const secret = await seed({
      title: "Private",
      user: "hidden",
      visibility: "PRIVATE",
      turns: [{ content: "nameplate", at }],
    });
    const by = (user_email: unknown, as?: ServiceContext) =>
      ask({ query: "nameplate", filters: { user_email } }, as);
    for (const name of ["ada", "Ada", "Ada Example", "ada@example.test"])
      expect(ids(await by(name)), name).toEqual([byAda]);
    expect(ids(await by(["ada", "samuel"]))).toHaveLength(2);
    await expect(by("Sam")).rejects.toMatchObject({
      statusCode: 400,
      code: "AMBIGUOUS_MEMBER",
      message: expect.stringContaining(
        "Sam First <sam@example.test>, Sam Second <samuel@example.test>",
      ) as unknown,
    });
    const unknown = await by("nobody").catch((error: unknown) => error);
    expect(unknown).toMatchObject({ statusCode: 400, code: "UNKNOWN_MEMBER" });
    expect(String(unknown)).toContain("Ada Example <ada@example.test>");
    // A member whose only session is private exists for an administrator alone.
    expect(String(unknown)).not.toContain("hidden@example.test");
    await expect(by("hidden")).rejects.toMatchObject({
      code: "UNKNOWN_MEMBER",
    });
    expect(ids(await by("hidden", context({ admin: true })))).toEqual([secret]);
  });

  // @req R-SRCH-29
  it("reads what people typed with role PERSON and counts the rest", async () => {
    const at = "2026-04-14T00:00:00Z";
    const typed = await seed({
      title: "Recorded",
      turns: [
        { content: "marzipan please", at },
        { content: "marzipan report", at, author: "HARNESS" },
        { content: "marzipan recap", at, author: "SUMMARY" },
        { content: "marzipan done", at, role: "ASSISTANT" },
      ],
    });
    counted.drain();
    const found = await ask({ query: "marzipan", filters: { role: "PERSON" } });
    expect(found.results).toMatchObject([
      { session_id: typed, match: { seq: 0, author: "PERSON" } },
    ]);
    expect(found.hidden).toEqual({ messages_not_by_person: 2 });
    // Counting what was left out costs no second scan.
    expect(scansPerRelation(counted.drain()).search_messages).toBe(1);
    const both = await ask({
      query: "marzipan",
      filters: { session_id: typed, role: ["PERSON", "ASSISTANT"] },
    });
    expect(both.results).toMatchObject([
      { total_matches: 2, matches: [{ seq: 0 }, { seq: 3 }] },
    ]);
  });

  // @req R-SRCH-29
  it("guesses the author of sessions projected before authors were stored", async () => {
    const at = "2026-04-15T00:00:00Z";
    const person = await seed({
      title: "Old session",
      turns: [
        { content: "nougat please", at, author: null },
        {
          content: "<task-notification>nougat finished</task-notification>",
          at,
          author: null,
        },
      ],
    });
    const run = await seed({
      title: "Old run",
      parent: { id: person, relation: "SUBAGENT" },
      turns: [{ content: "nougat as instructed", at, author: null }],
    });
    const spawned = await seed({
      title: "Old spawned session",
      parent: { id: person, relation: "SPAWNED" },
      turns: [
        { content: "nougat from its launcher", at, author: null },
        { content: "nougat from a person", at, author: null },
      ],
    });
    const found = await ask({
      query: "nougat",
      filters: { role: "PERSON", session_id: [person, run, spawned] },
    });
    expect(
      new Map(
        found.results.map((row) => [
          row.session_id,
          "matches" in row ? row.matches.map(({ seq }) => seq) : [],
        ]),
      ),
    ).toEqual(
      new Map([
        [person, [0]],
        [spawned, [1]],
      ]),
    );
    expect(found.hidden).toEqual({ messages_not_by_person: 3 });
    expect(found.note).not.toContain("no recorded author");
    // Reading what to judge keeps a condition on the text to the sessions that match.
    counted.drain();
    const worded = await ask({
      query: "nougat",
      filters: {
        role: "PERSON",
        where: [{ field: "content", op: "contains", value: "please" }],
      },
    });
    expect(ids(worded)).toEqual([person]);
    const payloads = counted
      .drain()
      .filter(({ sql }) => sql.includes("api_ro.messages p"));
    expect(payloads.length).toBeGreaterThan(1);
    for (const { sql } of payloads)
      expect(sql).toMatch(/api_ro\.messages p WHERE \(p\.session_id IN /);
    // Batches guess too: without it a finished search would report no match.
    const asked = {
      query: "nougat",
      filters: { role: "PERSON", session_id: [person, run, spawned] },
    };
    const whole = await ask(asked);
    expect(whole).toMatchObject({ complete: true, total_sessions: 2 });
    for (const most of [1, 50])
      expect(await inBatchesOf(most, () => ask(asked))).toEqual(whole);
    // A match names its author by the same guess without the filter.
    const all = await ask({
      query: "nougat",
      filters: { session_id: [person, run, spawned] },
    });
    const authors = all.results.flatMap((row) =>
      "matches" in row
        ? row.matches.map(
            (match) =>
              `${row.session_id} ${String(match.seq)} ${String(match.author)}`,
          )
        : [],
    );
    expect(new Set(authors)).toEqual(
      new Set([
        `${person} 0 PERSON`,
        `${person} 1 HARNESS`,
        `${run} 0 AGENT`,
        `${spawned} 0 AGENT`,
        `${spawned} 1 PERSON`,
      ]),
    );
  });
});

describe("an empty query", () => {
  const days = { since: "2026-05-01", until: "2026-05-02" };
  const seeded = {
    long: "",
    copy: "",
    run: "",
    empty: "",
    unjudged: "",
    mate: "",
  };
  beforeAll(async () => {
    const day = (time: string) => `2026-05-01T${time}Z`;
    seeded.long = await seed({
      title: "Long running",
      startedAt: "2026-04-28T09:00:00Z",
      copyKey: "listed-copy",
      turns: [
        { content: "earlier", at: "2026-04-28T09:00:00Z" },
        { content: "morning", at: day("08:15:00") },
        { content: "evening", at: day("20:45:00"), role: "ASSISTANT" },
        { content: "later", at: "2026-05-09T00:00:00Z" },
      ],
    });
    seeded.copy = await seed({
      title: "Its copy",
      copyKey: "listed-copy",
      turns: [{ content: "morning", at: day("08:15:00") }],
    });
    seeded.run = await seed({
      title: "Its run",
      parent: { id: seeded.long, relation: "SUBAGENT" },
      turns: [{ content: "run", at: day("21:00:00") }],
    });
    seeded.empty = await seed({
      title: "Never answered",
      replies: 0,
      turns: [{ content: "hello", at: day("10:00:00") }],
    });
    seeded.unjudged = await seed({
      title: "Replies not counted",
      replies: null,
      turns: [{ content: "hello", at: day("11:00:00") }],
    });
    seeded.mate = await seed({
      title: "By a teammate",
      user: "ada",
      turns: [{ content: "hello", at: "2026-05-02T23:00:00Z" }],
    });
  });

  // @req R-SRCH-30
  it("lists work with messages on the days asked for, latest first, and counts what it hides", async () => {
    const list = await ask({ query: "", filters: days });
    expect(list).toMatchObject({
      complete: true,
      total_sessions: 3,
      hidden: { subagent_runs: 1, empty_sessions: 1 },
      results: [
        {
          title: "By a teammate",
          user_email: "ada@example.test",
          active: "2026-05-02 23:00",
        },
        {
          title: "Long running",
          active: "2026-05-01 08:15 to 20:45",
          started: "2026-04-28",
          message_count: 2,
          branch: "main",
          copies_hidden: 1,
        },
        { title: "Replies not counted", message_count: 1 },
      ],
    });
    expect(list.note).toContain("include_subagents: true");
    const mine = await ask({
      query: "",
      filters: { ...days, user_email: "Ada" },
    });
    expect(ids(mine)).toEqual([seeded.mate]);
    // Paging gives the same rows.
    expect(await pages({ query: "", filters: days, limit: 1 })).toEqual(
      ids(list),
    );
  });

  // @req R-SRCH-30
  it("lists subagent runs when asked, and only a named session's when it names one", async () => {
    const all = await ask({
      query: "",
      filters: days,
      include_subagents: true,
    });
    expect(ids(all)).toEqual([
      seeded.mate,
      seeded.run,
      seeded.long,
      seeded.unjudged,
    ]);
    expect(all.results[1]).toMatchObject({ root_session_id: seeded.long });
    expect(all.hidden).toEqual({ empty_sessions: 1 });
    const runs = await ask({
      query: "",
      filters: { session_id: seeded.long },
      include_subagents: true,
    });
    expect(ids(runs)).toEqual([seeded.run]);
    // Naming a run beside its session still lists it once.
    const both = await ask({
      query: "",
      filters: { session_id: [seeded.long, seeded.run, seeded.mate] },
      include_subagents: true,
    });
    expect(ids(both)).toEqual([seeded.run]);
    const none = await ask({
      query: "",
      filters: { session_id: seeded.mate },
      include_subagents: true,
    });
    expect(none).toMatchObject({ total_sessions: 0, results: [] });
    // A session named outright is shown whatever it is.
    const named = await ask({
      query: "",
      filters: { session_id: [seeded.run, seeded.empty] },
    });
    expect(ids(named)).toEqual([seeded.run, seeded.empty]);
    expect(named).not.toHaveProperty("hidden");
  });

  // @req R-SRCH-30 @req R-SEC-03
  it("lists what agents started below a session, and nothing about one the caller cannot see", async () => {
    const at = "2026-05-20T00:00:00Z";
    const turns = [{ content: "familiar", at }];
    const shown = await seed({ title: "Shown", turns });
    const child = async (
      parent: string,
      relation: "SUBAGENT" | "FORK" | "SPAWNED",
    ) => seed({ title: relation, turns, parent: { id: parent, relation } });
    const run = await child(shown, "SUBAGENT");
    const deeper = await child(run, "SPAWNED");
    const fork = await child(shown, "FORK");
    await child(fork, "SUBAGENT");
    const secret = await seed({
      title: "Secret",
      visibility: "PRIVATE",
      turns,
    });
    const below = await child(secret, "SUBAGENT");
    const runs = async (id: string, as?: ServiceContext) =>
      ids(
        await ask(
          {
            query: "",
            filters: { session_id: id },
            include_subagents: true,
          },
          as,
        ),
      );
    expect(new Set(await runs(shown))).toEqual(new Set([run, deeper]));
    // A run under two named sessions is listed once, and so is a named run of another.
    const several = await ask({
      query: "",
      filters: { session_id: [shown, run, deeper] },
      include_subagents: true,
    });
    expect(several.results).toHaveLength(2);
    expect(new Set(ids(several))).toEqual(new Set([run, deeper]));
    const admin = context({ admin: true });
    expect(await runs(secret, admin)).toEqual([below]);
    // The run is public, yet a member who names its parent is not told it has one.
    expect(await runs(secret)).toEqual([]);
    // For that member the run is work of its own, not one of the counted subagent runs.
    const day = { since: "2026-05-20", until: "2026-05-20" };
    const listed = async (as?: ServiceContext) =>
      ask({ query: "", filters: day }, as);
    expect(ids(await listed())).toContain(below);
    expect(ids(await listed(admin))).not.toContain(below);
  });

  // @req R-SRCH-30
  it("says what to try when nothing matches", async () => {
    const nothing = await ask({
      query: "",
      filters: { since: "2020-01-01", until: "2020-01-02" },
    });
    expect(nothing).toMatchObject({ total_sessions: 0, results: [] });
    expect(nothing.note).toContain("No visible session matches these filters");
    expect(nothing).not.toHaveProperty("link");
  });
});

// @req R-SRCH-31
it("names the other sessions active now on the machine the key belongs to", async () => {
  const at = new Date().toISOString();
  const active: string[] = [];
  for (let index = 0; index < 6; index += 1)
    active.push(
      await seed({
        title: `Active ${String(index)}`,
        installationId: machine,
        status: "ACTIVE",
        turns: [
          {
            content: index === 5 ? "shown kumquat" : "busy",
            at: new Date(Date.parse(at) + index * 1000).toISOString(),
          },
        ],
      }),
    );
  const [oldest, ...others] = active;
  await seed({
    title: "Active run",
    installationId: machine,
    status: "ACTIVE",
    parent: { id: oldest ?? "", relation: "SUBAGENT" },
    turns: [{ content: "busy", at }],
  });
  await seed({
    title: "Active elsewhere",
    status: "ACTIVE",
    turns: [{ content: "busy", at }],
  });
  const here = context({ machine });
  const found = await ask({ query: "kumquat" }, here);
  expect(ids(found)).toEqual([active[5]]);
  expect(found.active_on_this_machine?.map((row) => row.session_id)).toEqual([
    ...others.slice(0, 4).reverse(),
    oldest,
  ]);
  expect(found.active_on_this_machine?.[0]?.title).toBe("Active 4");
  // A key that names no machine learns nothing about one.
  expect(await ask({ query: "kumquat" })).not.toHaveProperty(
    "active_on_this_machine",
  );
});
