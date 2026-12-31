import { randomUUID } from "node:crypto";
import {
  recallFilesPerSession,
  RECALL_PULL_REQUESTS,
} from "@agentcommons/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { TraceFixtures } from "../../../packages/traces/test/fixtures.js";
import { CursorCodec } from "../src/services/cursor.js";
import { SessionService } from "../src/services/session.js";
import {
  releaser,
  syntheticContext,
  syntheticOrganization,
} from "./support.js";

/**
 * Recall mode (§7.6): `GET /sessions?recall=true` is an ordinary list page whose items also
 * carry what the install hook's index needs beside the header: the author's name, the
 * harness's own session id and the files the session touched.
 */
const { defer, release } = releaser();
let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let fixtures: TraceFixtures;
let sessions: SessionService;

const org = "recall-list-org";
const ownerId = "recall-list-owner";
const mateId = "recall-list-mate";
const ownerKey = "recall-list-key";
const mateKey = "recall-list-key-mate";
const installationId = randomUUID();
const REPO = "host/team/recall";
const OTHER_REPO = "host/team/other";
const ids = {
  a: randomUUID(),
  b: randomUUID(),
  c: randomUUID(),
  d: randomUUID(),
  other: randomUUID(),
};

const owner = () => syntheticContext(org, { userId: ownerId });

async function seed(options: {
  id: string;
  userId: string;
  keyId: string;
  repo: string;
  startedAt: string;
  messageCount: number;
  endReason?: string | null;
  files?: { path: string; ops: string[] }[];
  pullRequests?: string[];
}): Promise<void> {
  const at = new Date(options.startedAt);
  await fixtures.session({
    id: options.id,
    organizationId: org,
    userId: options.userId,
    keyId: options.keyId,
    installationId,
    visibility: "PUBLIC",
    fields: {
      title: `Session ${options.id.slice(0, 4)}`,
      repo_name: options.repo,
      branch: "main",
      started_at: at,
      last_activity_at: at,
      message_count: options.messageCount,
      end_reason: options.endReason ?? null,
      models_used: [],
      tools_used: [],
      pull_requests: options.pullRequests ?? [],
    },
  });
  for (const file of options.files ?? [])
    await fixtures.insert("session_files", options.id, {
      file_id: file.path,
      path: file.path,
      ops: file.ops,
    });
}

beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  fixtures = new TraceFixtures(db);
  defer(() => fixtures.close());
  sessions = new SessionService({
    prisma: db.prisma,
    readers: db.traceReaders,
    audit: db.audit,
    cursors: new CursorCodec("recall-list-cursor-secret-with-enough-entropy"),
  });
  await syntheticOrganization(db, {
    organizationId: org,
    keyId: ownerKey,
    installationId,
    userId: ownerId,
  });
  // A second member runs one session, so the page carries two authors' names.
  await db.prisma.user.upsert({
    where: { id: mateId },
    create: { id: mateId, name: "Mate", email: `${mateId}@example.test` },
    update: {},
  });
  await db.prisma.member.create({
    data: {
      id: `member-${mateId}`,
      organizationId: org,
      userId: mateId,
      role: "member",
      createdAt: new Date(),
    },
  });
  await db.prisma.apikey.create({
    data: {
      id: mateKey,
      referenceId: org,
      key: `fixture-hash-${mateKey}`,
      createdAt: new Date(),
      updatedAt: new Date(),
      permissions: JSON.stringify({ sessions: ["ingest", "read"] }),
    },
  });
  await db.prisma.apiKeyOwner.create({
    data: { keyId: mateKey, organizationId: org, userId: mateId },
  });
  // Four roots in the target repository and one in another.
  await seed({
    id: ids.a,
    userId: ownerId,
    keyId: ownerKey,
    repo: REPO,
    startedAt: "2026-08-01T00:00:00Z",
    messageCount: 5,
    files: [{ path: "a.ts", ops: ["read"] }],
    // One more than an item carries.
    pullRequests: Array.from(
      { length: 51 },
      (_unused, index) => `team/recall#${String(index + 1)}`,
    ),
  });
  await seed({
    id: ids.b,
    userId: ownerId,
    keyId: ownerKey,
    repo: REPO,
    startedAt: "2026-08-03T00:00:00Z",
    messageCount: 9,
  });
  await seed({
    id: ids.c,
    userId: ownerId,
    keyId: ownerKey,
    repo: REPO,
    startedAt: "2026-08-02T00:00:00Z",
    messageCount: 3,
    endReason: "clear",
    // A mix, so changed files rank ahead of read-only ones, then by path.
    files: [
      { path: "src/read-only.ts", ops: ["read"] },
      { path: "src/zeta.ts", ops: ["write"] },
      { path: "src/alpha.ts", ops: ["edit"] },
      { path: "src/mid.ts", ops: ["read"] },
    ],
  });
  await seed({
    id: ids.d,
    userId: mateId,
    keyId: mateKey,
    repo: REPO,
    startedAt: "2026-08-05T00:00:00Z",
    messageCount: 7,
    files: [{ path: "d.ts", ops: ["write"] }],
  });
  await seed({
    id: ids.other,
    userId: ownerId,
    keyId: ownerKey,
    repo: OTHER_REPO,
    startedAt: "2026-08-10T00:00:00Z",
    messageCount: 2,
    files: Array.from({ length: recallFilesPerSession + 5 }, (_, index) => ({
      path: `src/${String(index).padStart(2, "0")}.ts`,
      ops: ["edit"],
    })),
  });
}, 300_000);
afterAll(release);

describe("recall mode of the session list", () => {
  const list = (input: object) =>
    sessions.list(owner(), {
      filters: { repo_name: REPO },
      roots_only: true,
      ...input,
    });

  // @req R-GET-09
  it("adds the author's name, the harness's session id and the files, changed ones first, to an ordinary page", async () => {
    const plain = (await list({ limit: 10 })).result;
    const recalled = (await list({ limit: 10, recall: true })).result;
    // Newest first and the same totals: the mode changes neither.
    expect(recalled.items.map((item) => item.session_id)).toEqual([
      ids.d,
      ids.b,
      ids.c,
      ids.a,
    ]);
    expect(recalled.total).toEqual(plain.total);
    expect(plain.total.sessions).toBe(4);
    expect(recalled.items).toEqual(
      plain.items.map((item) => ({
        ...item,
        user_name: item.session_id === ids.d ? "Mate" : "Owner",
        harness_session_id: item.session_id,
        files: {
          [ids.a]: ["a.ts"],
          [ids.b]: [],
          [ids.c]: [
            "src/alpha.ts",
            "src/zeta.ts",
            "src/mid.ts",
            "src/read-only.ts",
          ],
          [ids.d]: ["d.ts"],
        }[item.session_id],
        // The most recently linked, latest last.
        pull_requests:
          item.session_id === ids.a
            ? Array.from(
                { length: RECALL_PULL_REQUESTS },
                (_unused, index) => `team/recall#${String(index + 2)}`,
              )
            : [],
      })),
    );
    // The ordinary list carries none of the four.
    for (const item of plain.items)
      for (const field of [
        "user_name",
        "harness_session_id",
        "files",
        "pull_requests",
      ])
        expect(item).not.toHaveProperty(field);
  });

  // @req R-GET-09
  it("keeps the requested order across pages and bounds the files of one session", async () => {
    const first = (await list({ limit: 1, recall: true, order: "asc" })).result;
    expect(first.items.map((item) => item.session_id)).toEqual([ids.a]);
    const second = (
      await list({
        limit: 1,
        recall: true,
        order: "asc",
        cursor: first.cursor,
      })
    ).result;
    expect(second.items.map((item) => item.session_id)).toEqual([ids.c]);
    const busy = (
      await sessions.list(owner(), {
        filters: { repo_name: OTHER_REPO },
        recall: true,
      })
    ).result.items[0];
    expect(busy?.files).toHaveLength(recallFilesPerSession);
    expect(busy?.files?.[0]).toBe("src/00.ts");
  });
});
