import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentGetOutputSchema,
  type AgentGetInput,
  type AgentGetOutput,
  type AgentGetCursor,
} from "@agentcommons/core";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { TraceFixtures } from "../../../packages/traces/test/fixtures.js";
import { CursorCodec } from "../src/services/cursor.js";
import type { ServiceContext } from "../src/services/context.js";
import { SessionService } from "../src/services/session.js";
import { countingReaders, scansPerRelation } from "./query-counter.js";
import {
  releaser,
  syntheticContext,
  syntheticOrganization,
} from "./support.js";

const org = "org-agent-get";
const keyId = "key-agent-get";
const installationId = randomUUID();
const publicUrl = "https://app.example.com";
const PAGE = 32 * 1024;
const { defer, release } = releaser();
let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let fixtures: TraceFixtures;
let sessions: SessionService;
let counter: ReturnType<typeof countingReaders>;

const member = syntheticContext(org);
const admin = syntheticContext(org, { admin: true });
const get = async (
  input: AgentGetInput,
  context: ServiceContext = member,
): Promise<AgentGetOutput> => {
  const { result } = await sessions.getForAgent(context, input, publicUrl);
  expect(agentGetOutputSchema.parse(result)).toEqual(result);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(PAGE);
  return result;
};
interface Seeded {
  role?: "USER" | "ASSISTANT" | "SYSTEM";
  kind?: "TEXT" | "THINKING" | "TOOL_USE" | "TOOL_RESULT" | "META";
  author?: "PERSON" | "AGENT" | "SUMMARY" | "HARNESS" | null;
  content: string;
  tool_input?: unknown;
  tool_name?: string;
  tool_use_id?: string;
  raw_record_id?: string;
}
/** A session holding these messages, numbered from 0. */
async function seed(
  messages: readonly Seeded[],
  options: {
    id?: string;
    visibility?: "PUBLIC" | "PRIVATE";
    parent?: string;
    relation?: "SPAWNED" | "SUBAGENT" | "FORK";
    fields?: Record<string, unknown>;
  } = {},
): Promise<string> {
  const id = await fixtures.session({
    organizationId: org,
    userId: "owner",
    keyId,
    installationId,
    ...(options.id ? { id: options.id } : {}),
    ...(options.parent ? { parent: options.parent } : {}),
    visibility: options.visibility ?? "PUBLIC",
    fields: { message_count: messages.length, ...options.fields },
  });
  if (options.relation)
    await db.prisma.traceSessionControl.update({
      where: { organizationId_id: { organizationId: org, id } },
      data: { parentRelation: options.relation },
    });
  for (const [seq, { tool_input, ...message }] of messages.entries())
    await fixtures.insert("messages", id, {
      message_id: randomUUID(),
      seq,
      role: "USER",
      kind: "TEXT",
      author:
        (message.role ?? "USER") === "USER" &&
        (message.kind ?? "TEXT") === "TEXT"
          ? "PERSON"
          : null,
      ...message,
      tool_input: JSON.stringify(tool_input ?? null),
      timestamp: new Date(Date.UTC(2026, 7, 1, 10, seq)),
      received_at: new Date("2026-08-15T00:00:00Z"),
    });
  return id;
}
const seqs = (page: AgentGetOutput) => page.messages.map((item) => item.seq);
/** Every page of a read, following `next`. */
async function pages(input: AgentGetInput): Promise<AgentGetOutput[]> {
  const read: AgentGetOutput[] = [];
  let cursor: AgentGetCursor | null = input.cursor ?? null;
  do {
    const page: AgentGetOutput = await get({ ...input, cursor });
    read.push(page);
    cursor = page.next ?? null;
    expect(read.length).toBeLessThan(50);
  } while (cursor);
  return read;
}

const conversation: Seeded[] = [
  { content: "Fix the retry loop." },
  { role: "SYSTEM", kind: "META", content: "housekeeping" },
  { role: "ASSISTANT", kind: "THINKING", content: "Where is it?" },
  {
    role: "ASSISTANT",
    kind: "TOOL_USE",
    content: "",
    tool_name: "Bash",
    tool_use_id: "call-1",
    tool_input: { command: "grep -r retry src" },
  },
  {
    kind: "TOOL_RESULT",
    content: "src/client.ts: retry()",
    tool_use_id: "call-1",
  },
  {
    author: "HARNESS",
    content: "<task-notification>done</task-notification>",
  },
  { role: "ASSISTANT", content: "Found it." },
  { author: "AGENT", content: "Another agent's note" },
  { content: "Now test it." },
  { role: "ASSISTANT", content: "Both retries pass." },
];
let talk: string;
beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  fixtures = new TraceFixtures(db);
  defer(() => fixtures.close());
  counter = countingReaders(db.traceReaders);
  sessions = new SessionService({
    prisma: db.prisma,
    readers: counter.readers,
    audit: db.audit,
    cursors: new CursorCodec("agent-get-cursor-secret-with-enough-entropy"),
  });
  await syntheticOrganization(db, {
    organizationId: org,
    keyId,
    installationId,
  });
  talk = await seed(conversation, {
    fields: { title: "Retry loop", branch: "fix/retry", tools_used: ["Bash"] },
  });
}, 180_000);
afterAll(() => release());

describe("the get tool", () => {
  // @req R-GET-15
  it("opens a session with its few identifying fields and leaves out empty ones", async () => {
    const page = await get({ session_id: talk });
    expect(page).toEqual({
      session: {
        session_id: talk,
        title: "Retry loop",
        user_email: "owner@example.test",
        active: "2026-08-01",
        message_count: 10,
        child_count: 0,
        branch: "fix/retry",
      },
      note: "Times are UTC.",
      link: `${publicUrl}/app/sessions/${talk}#{seq}`,
      messages: [
        {
          seq: 0,
          at: "2026-08-01 10:00",
          role: "USER",
          content: "Fix the retry loop.",
        },
        {
          seq: 2,
          at: "2026-08-01 10:02",
          role: "ASSISTANT",
          kind: "THINKING",
          content: "Where is it?",
        },
        {
          seq: 3,
          at: "2026-08-01 10:03",
          role: "ASSISTANT",
          kind: "TOOL_USE",
          tool_name: "Bash",
          tool_use_id: "call-1",
          content: '\n{"command":"grep -r retry src"}',
        },
        {
          seq: 4,
          at: "2026-08-01 10:04",
          role: "USER",
          kind: "TOOL_RESULT",
          tool_use_id: "call-1",
          content: "src/client.ts: retry()",
        },
        {
          seq: 5,
          at: "2026-08-01 10:05",
          role: "USER",
          author: "HARNESS",
          content: "<task-notification>done</task-notification>",
        },
        {
          seq: 6,
          at: "2026-08-01 10:06",
          role: "ASSISTANT",
          content: "Found it.",
        },
        {
          seq: 7,
          at: "2026-08-01 10:07",
          role: "USER",
          author: "AGENT",
          content: "Another agent's note",
        },
        {
          seq: 8,
          at: "2026-08-01 10:08",
          role: "USER",
          content: "Now test it.",
        },
        {
          seq: 9,
          at: "2026-08-01 10:09",
          role: "ASSISTANT",
          content: "Both retries pass.",
        },
      ],
    });
    // The whole header is one switch away and is the one REST answers.
    const detailed = await get({ session_id: talk, details: true });
    expect(detailed.details).toEqual(
      (await sessions.get(member, { session_id: talk })).result.header,
    );
    expect(detailed.details?.tools_used).toEqual(["Bash"]);
    expect(detailed.session).toEqual(page.session);
    // A later page has neither: the reader already holds them.
    const later = await get({
      session_id: talk,
      details: true,
      cursor: { seq: 6, offset: 0 },
    });
    expect(Object.keys(later)).toEqual(["link", "messages"]);
    expect(seqs(later)).toEqual([6, 7, 8, 9]);
  });
  // @req R-GET-13
  it("chooses messages by role, kind, range, end and seq together", async () => {
    for (const [input, expected] of [
      [{ role: "ASSISTANT" }, [6, 9]],
      [{ role: "ASSISTANT", kinds: ["TOOL_USE", "TEXT"] }, [3, 6, 9]],
      [{ role: "USER" }, [0, 5, 7, 8]],
      [{ role: "USER", kinds: ["TOOL_RESULT"] }, [4]],
      [{ kinds: ["META"] }, [1]],
      [{ from: 4, to: 6 }, [4, 5, 6]],
      [{ last: 2 }, [8, 9]],
      [{ role: "ASSISTANT", last: 1 }, [9]],
      [{ role: "USER", to: 7, last: 1 }, [7]],
      [{ last: 50 }, [0, 2, 3, 4, 5, 6, 7, 8, 9]],
      [{ seqs: [9, 1, 3] }, [1, 3, 9]],
      [{ from: 40 }, []],
    ] as [Partial<AgentGetInput>, number[]][])
      for (const context of [member, admin])
        expect(
          seqs(await get({ session_id: talk, ...input }, context)),
          JSON.stringify(input),
        ).toEqual(expected);
    // The role a call names is not repeated on every message.
    const named = await get({ session_id: talk, role: "USER", from: 5, to: 8 });
    expect(named.messages.map(({ role, author }) => [role, author])).toEqual([
      [undefined, "HARNESS"],
      [undefined, "AGENT"],
      [undefined, undefined],
    ]);
    expect((await get({ session_id: talk, from: 40 })).note).toBe(
      "No message matches.",
    );
    expect((await get({ session_id: talk, seqs: [3, 77] })).note).toBe(
      "This session has no message 77. Times are UTC.",
    );
  });
  // @req R-GET-13
  it("previews the start of each message with its full length", async () => {
    const id = await seed([
      { content: "🙂é界 and more" },
      {
        role: "ASSISTANT",
        kind: "TOOL_USE",
        content: "ab",
        tool_name: "Bash",
        tool_input: { command: "ls" },
      },
      { role: "ASSISTANT", content: "ok" },
      { role: "ASSISTANT", content: "" },
    ]);
    const page = await get({ session_id: id, preview_chars: 3 });
    expect(
      page.messages.map(({ content, length }) => [content, length]),
    ).toEqual([
      ["🙂é界", 12],
      ["ab\n", 19],
      ["ok", 2],
      ["", 0],
    ]);
    // A preview of everything is the whole read, message for message.
    const whole = await get({ session_id: id });
    expect(
      (await get({ session_id: id, preview_chars: 4000 })).messages.map(
        ({ content, length }) => [content, length],
      ),
    ).toEqual(
      whole.messages.map(({ content }) => [
        content,
        Array.from(content).length,
      ]),
    );
    // An outline that fills a page goes on in the next one.
    const long = await seed(
      Array.from({ length: 30 }, (_unused, seq) => ({
        content: `${String(seq)} ${"x".repeat(3000)}`,
      })),
    );
    const outline = await pages({ session_id: long, preview_chars: 2000 });
    expect(outline.length).toBeGreaterThan(1);
    expect(outline.flatMap(seqs)).toEqual(
      Array.from({ length: 30 }, (_unused, seq) => seq),
    );
  });
  // @req R-GET-13
  it("previews a tool call without input as its content alone, however short the preview", async () => {
    const id = await seed([
      {
        role: "ASSISTANT",
        kind: "TOOL_USE",
        content: "a",
        tool_name: "Bash",
        tool_input: null,
      },
    ]);
    for (const preview_chars of [1, 2, 3, 4, 5])
      expect(
        (await get({ session_id: id, preview_chars })).messages,
      ).toMatchObject([{ content: "a", length: 1 }]);
  });
  // @req R-GET-12
  it("resolves the start of an id, a link, and a link's message", async () => {
    const link = `${publicUrl}/app/sessions/${talk}`;
    for (const reference of [talk.slice(0, 13), talk.toUpperCase(), link]) {
      const page = await get({ session_id: reference });
      expect(page.session?.session_id.toLowerCase()).toBe(talk);
      expect(page.link).toBe(`${link}#{seq}`);
    }
    expect(seqs(await get({ session_id: `${link}#8` }))).toEqual([8, 9]);
    expect(seqs(await get({ session_id: `${link}#8`, from: 9 }))).toEqual([9]);
    expect(seqs(await get({ session_id: `${link}#8`, to: 2 }))).toEqual([0, 2]);
    expect(seqs(await get({ session_id: `${link}#8`, seqs: [3] }))).toEqual([
      3,
    ]);
    const start = "0192a3f0-7c1e";
    const twins = [
      `${start}-7d1a-9b0e-3f2a1c9d4e55`,
      `${start}-7d1a-9b0e-3f2a1c9d4e66`,
    ];
    for (const id of twins) await seed([{ content: "twin" }], { id });
    await expect(get({ session_id: start })).rejects.toMatchObject({
      statusCode: 400,
      code: "SESSION_AMBIGUOUS",
      message: `More than one session starts with these characters. Use a full session_id: ${twins.join(", ")}.`,
    });
  });
  // @req R-GET-12 @req R-SEC-02
  it("answers for a session the caller cannot see as for one that does not exist", async () => {
    const start = "0192b4f0-1a2b";
    const hidden = `${start}-7d1a-9b0e-3f2a1c9d4e55`;
    const open = `${start}-7d1a-9b0e-3f2a1c9d4e66`;
    await seed([{ content: "private words" }], {
      id: hidden,
      visibility: "PRIVATE",
    });
    for (const session_id of [
      hidden,
      start,
      randomUUID(),
      "ffffffff-0000",
      `${publicUrl}/app/sessions/${hidden}`,
    ])
      for (const input of [
        {},
        { details: true },
        { cursor: { seq: 0, offset: 0 } },
      ])
        await expect(
          get({ session_id, ...input }),
          session_id,
        ).rejects.toMatchObject({ statusCode: 404, code: "SESSION_NOT_FOUND" });
    expect(seqs(await get({ session_id: hidden }, admin))).toEqual([0]);
    // A prefix two sessions share names the only one this caller can see.
    await seed([{ content: "open words" }], { id: open });
    expect((await get({ session_id: start })).session?.session_id).toBe(open);
  });
  // @req R-GET-14
  it("returns one message whole up to the page and goes on inside a longer one", async () => {
    // Quotes double in JSON, so this fills most of a page with 15 KB of text.
    const quoted = '"'.repeat(15_000);
    const whole = "w".repeat(30_000);
    const long = `${"界🙂".repeat(10_000)}end`;
    const id = await seed([
      { content: whole },
      { content: quoted },
      { content: long },
    ]);
    for (const [seq, content] of [
      [0, whole],
      [1, quoted],
    ] as const)
      for (const input of [{ from: seq, to: seq }, { seqs: [seq] }]) {
        const page = await get({ session_id: id, ...input });
        expect(page.messages.map((item) => item.content)).toEqual([content]);
        expect(page.messages[0]?.length).toBeUndefined();
        expect(page.next).toBeUndefined();
      }
    const parts = await pages({ session_id: id, seqs: [2] });
    expect(parts.length).toBeGreaterThan(2);
    expect(
      parts
        .flatMap((page) => page.messages.map((item) => item.content))
        .join(""),
    ).toBe(long);
    for (const page of parts)
      expect(page.messages[0]?.length).toBe(Array.from(long).length);
    await expect(
      get({ session_id: id, cursor: { seq: 2, offset: 1 } }),
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_CURSOR" });
    await expect(
      get({ session_id: id, kinds: ["META"], cursor: { seq: 2, offset: 3 } }),
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_CURSOR" });
  });
  // @req R-GET-14
  it("cuts a huge message among others so the ones after it stay on the page", async () => {
    const huge = "h".repeat(200_000);
    const id = await seed([
      { content: "Read the log." },
      { kind: "TOOL_RESULT", content: huge },
      { role: "ASSISTANT", content: "It fails at the end." },
      { kind: "TOOL_RESULT", content: "t".repeat(9_000) },
      { role: "ASSISTANT", content: "Fixed." },
    ]);
    counter.drain();
    const page = await get({ session_id: id });
    // The store cuts the two long ones; only the others are read whole.
    expect(scansPerRelation(counter.drain())).toMatchObject({
      message_previews: 1,
      message_payloads: 1,
    });
    expect(seqs(page)).toEqual([0, 1, 2, 3, 4]);
    expect(page.next).toBeUndefined();
    expect(page.messages[1]).toMatchObject({
      content: huge.slice(0, 8192),
      length: huge.length,
    });
    expect(page.messages[3]).toMatchObject({ length: 9_000 });
    expect(page.messages[4]?.length).toBeUndefined();
    expect(page.note).toBe(
      "A message with length is cut here; seqs returns it whole. Times are UTC.",
    );
    // Named, the same messages come whole and none is cut for the others.
    const named = await pages({ session_id: id, seqs: [1, 3] });
    const text = new Map<number, string>();
    for (const { seq, content } of named.flatMap((part) => part.messages))
      text.set(seq, (text.get(seq) ?? "") + content);
    expect(text.get(1)).toBe(huge);
    expect(text.get(3)).toBe("t".repeat(9_000));
    // Several messages over the share that fit together are all whole.
    const together = await get({ session_id: id, from: 2, to: 4 });
    expect(together.messages.map((item) => item.length)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    // A read that goes on inside the huge message finishes it and then the rest.
    const inside = await pages({
      session_id: id,
      cursor: { seq: 1, offset: 190_000 },
    });
    expect(inside.flatMap(seqs)).toEqual([1, 2, 3, 4]);
    expect(inside[0]?.messages[0]?.content).toBe("h".repeat(10_000));
  });
  // @req R-GET-14
  it("cuts a message whose JSON, not its text, is too long for the ones after it", async () => {
    const id = await seed([
      { content: '"'.repeat(16_500) },
      { role: "ASSISTANT", content: "Quoted." },
    ]);
    const page = await get({ session_id: id });
    expect(seqs(page)).toEqual([0, 1]);
    expect(page.messages[0]).toMatchObject({
      content: '"'.repeat(8192),
      length: 16_500,
    });
    expect(page.next).toBeUndefined();
  });
  // @req R-GET-13
  it("ends a read with last where its first page chose, whatever is written meanwhile", async () => {
    const id = await seed([
      { content: "Go." },
      { role: "ASSISTANT", content: "a".repeat(40_000) },
    ]);
    const input = { session_id: id, role: "ASSISTANT" as const, last: 1 };
    const first = await get(input);
    expect(first.next).toMatchObject({ seq: 1, to: 1 });
    await fixtures.insert("messages", id, {
      message_id: randomUUID(),
      seq: 2,
      role: "ASSISTANT",
      kind: "TEXT",
      content: "Later.",
      tool_input: "null",
      timestamp: new Date("2026-08-01T11:00:00Z"),
      received_at: new Date("2026-08-15T00:00:00Z"),
    });
    const rest = await pages({ ...input, cursor: first.next });
    expect(rest.flatMap(seqs)).toEqual([1]);
  });
  // @req R-GET-14
  it("covers a long session once, in order, over its pages", async () => {
    const id = await seed(
      Array.from({ length: 40 }, (_unused, seq) => ({
        role: seq % 2 ? ("ASSISTANT" as const) : ("USER" as const),
        author: seq % 2 ? null : ("PERSON" as const),
        content: `${String(seq)}:${"y".repeat(3_000 + seq * 10)}`,
      })),
    );
    const read = await pages({ session_id: id });
    expect(read.flatMap(seqs)).toEqual(
      Array.from({ length: 40 }, (_unused, seq) => seq),
    );
    // `last` chooses once: the pages after the first continue the choice.
    const end = await pages({ session_id: id, last: 20 });
    expect(end.length).toBeGreaterThan(1);
    expect(end.flatMap(seqs)).toEqual(
      Array.from({ length: 20 }, (_unused, step) => 20 + step),
    );
  });
  // @req R-GET-16
  it("returns what a person typed and names the user messages it left out", async () => {
    const page = await get({ session_id: talk, role: "PERSON" });
    expect(page.messages).toEqual([
      { seq: 0, at: "2026-08-01 10:00", content: "Fix the retry loop." },
      { seq: 8, at: "2026-08-01 10:08", content: "Now test it." },
    ]);
    expect(page.hidden).toEqual([5, 7]);
    expect(page.note).toBe(
      'hidden lists user messages no person typed; role "USER" shows them too. Times are UTC.',
    );
    // `last` counts what a person typed; only messages after its first are named.
    const last = await get({ session_id: talk, role: "PERSON", last: 1 });
    expect(seqs(last)).toEqual([8]);
    expect(last.hidden).toBeUndefined();
    expect(
      (await get({ session_id: talk, role: "PERSON", from: 6 })).hidden,
    ).toEqual([7]);
    // Many left-out messages are counted and the first ones named.
    const noisy = await seed([
      { content: "Go." },
      ...Array.from({ length: 60 }, () => ({
        author: "HARNESS" as const,
        content: "tick",
      })),
    ]);
    const bounded = await get({ session_id: noisy, role: "PERSON" });
    expect(seqs(bounded)).toEqual([0]);
    expect(bounded.hidden).toHaveLength(50);
    expect(bounded.hidden_count).toBe(60);
  });
  // @req R-GET-16
  it("looks for a person's words 2,000 user messages at a time", async () => {
    for (const labelled of [true, false]) {
      const id = await seed([]);
      await fixtures.client.command({
        query: `INSERT INTO messages
          (organization_id,session_id,message_id,seq,role,kind,author,content,tool_input,
           received_at,searchable,revision,generation,deleted,fingerprint)
          SELECT {org:String},{id:UUID},generateUUIDv4(),number,'USER','TEXT',
            if({labelled:Bool},if(number=2050,'PERSON','HARNESS'),NULL),
            if(number=2050,'Stop there.','<task-notification>x</task-notification>'),
            'null',now64(6),true,1,0,0,repeat('a',64) FROM numbers(2100)`,
        query_params: { org, id, labelled },
      });
      const first = await get({ session_id: id, role: "PERSON" });
      expect(first).toMatchObject({
        messages: [],
        hidden_count: 2000,
        next: { seq: 2000, offset: 0 },
      });
      expect(first.note).toContain("No message matches so far; next goes on.");
      const rest = await get({
        session_id: id,
        role: "PERSON",
        cursor: first.next,
      });
      expect(rest.messages.map((item) => item.content)).toEqual([
        "Stop there.",
      ]);
      expect(rest.hidden_count).toBe(99);
      expect(rest.next).toBeUndefined();
      const newest = await get({ session_id: id, role: "PERSON", last: 1 });
      expect(seqs(newest)).toEqual([2050]);
      expect(newest.note).not.toContain("were checked");
      const more = await get({ session_id: id, role: "PERSON", last: 2 });
      expect(seqs(more)).toEqual([2050]);
      expect(more.note).toContain(
        "Only the newest 2000 user messages were checked.",
      );
    }
  });
  // @req R-GET-16
  it("judges a session without stored authors by the shared best guess", async () => {
    const prompts: Seeded[] = [
      { author: null, content: "<system-reminder>be brief</system-reminder>" },
      { author: null, content: "Review the retry loop." },
      { author: null, content: "<task-notification>done</task-notification>" },
      { author: null, content: "Thanks, ship it." },
    ];
    const own = await seed(prompts);
    const person = await get({ session_id: own, role: "PERSON" });
    expect(seqs(person)).toEqual([1, 3]);
    expect(person.hidden).toEqual([0, 2]);
    expect(person.note).toContain(
      "Who wrote a user message is a best guess in this session.",
    );
    const spawned = await seed(prompts, { parent: own, relation: "SPAWNED" });
    // The first prompt of a spawned session is its parent agent's, wherever a read starts.
    for (const from of [0, 1])
      expect(
        seqs(await get({ session_id: spawned, role: "PERSON", from })),
      ).toEqual([3]);
    for (const input of [{}, { seqs: [1] }, { preview_chars: 10 }])
      expect(
        (await get({ session_id: spawned, ...input })).messages.find(
          (item) => item.seq === 1,
        )?.author,
      ).toBe("AGENT");
    // The prompt is its whole record, however many text blocks that holds; a page names no
    // author for a person.
    const record = { author: null, raw_record_id: randomUUID() };
    const blocks = await seed(
      [
        { ...record, content: "<system-reminder>be brief</system-reminder>" },
        { ...record, content: "Review the retry loop." },
        { ...record, content: "Start with the client." },
        {
          author: null,
          raw_record_id: randomUUID(),
          content: "Thanks, ship it.",
        },
      ],
      { parent: own, relation: "SPAWNED" },
    );
    expect(
      (await get({ session_id: blocks })).messages.map((item) => item.author),
    ).toEqual(["HARNESS", "AGENT", "AGENT", undefined]);
    const subagent = await seed(prompts, { parent: own, relation: "SUBAGENT" });
    expect(seqs(await get({ session_id: subagent, role: "PERSON" }))).toEqual(
      [],
    );
  });
  // @req R-GET-17 @req R-SEC-02
  it("scans each relation once and reads text only for the messages it shows", async () => {
    const scans = async (input: AgentGetInput, context: ServiceContext) => {
      counter.drain();
      await get(input, context);
      return counter.drain();
    };
    for (const context of [member, admin]) {
      for (const [input, relations] of [
        [{}, { session_summary_by_id: 1, message_payloads: 1 }],
        [{ details: true }, { sessions_by_id: 1, message_payloads: 1 }],
        [
          { role: "PERSON", last: 1 },
          { session_summary_by_id: 1, message_payloads: 1 },
        ],
        [
          { preview_chars: 10 },
          { session_summary_by_id: 1, message_previews: 1 },
        ],
        [
          { cursor: { seq: 9, offset: 0 } },
          { session_state_by_id: 1, message_payloads: 1 },
        ],
      ] as [Partial<AgentGetInput>, Record<string, number>][])
        expect(
          scansPerRelation(
            await scans({ session_id: talk, ...input }, context),
          ),
          JSON.stringify(input),
        ).toEqual({ ...relations, message_metadata: 1 });
      const queries = await scans(
        { session_id: talk, role: "ASSISTANT", last: 1 },
        context,
      );
      const payload = queries.find((query) =>
        query.relations.includes("message_payloads"),
      );
      expect(
        JSON.stringify(payload?.parameters).match(/[0-9a-f-]{36}/g),
      ).toHaveLength(2);
    }
  });
  // @req R-GET-12 @req R-GET-04
  it("audits the session a reference resolved to, so the read counts as reuse of it", async () => {
    const { audit } = await sessions.getForAgent(
      member,
      { session_id: talk.slice(0, 13), role: "PERSON" },
      publicUrl,
    );
    expect(audit).toMatchObject({
      action: "get",
      resourceType: "session",
      resourceIds: [talk],
      detail: { result: { session_id: talk, header: true, message_count: 2 } },
    });
  });
});
