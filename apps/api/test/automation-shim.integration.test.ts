import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  startTraceDatabase,
  waitForTracePublication,
} from "../../../packages/traces/test/support.js";
import { configSchema } from "../../../packages/hook/src/config.js";
import { recordHook } from "../../../packages/hook/src/hook.js";
import { upload } from "../../../packages/hook/src/upload.js";
import { startApp, type StartedApp } from "./app.js";
import { provisionOrganization, releaser } from "./support.js";

/**
 * Automated sessions from the shim to the list (ADR 0109): the real hook and uploader
 * send four Claude Code sessions to a listening server, and each one is stored, readable
 * through `get` and `sql`, and listed or left out by `automated` according to how it was
 * launched. The server learns nothing but what the shim uploads.
 */
const { defer, release } = releaser();
let database: Awaited<ReturnType<typeof startTraceDatabase>>;
let organization: Awaited<ReturnType<typeof provisionOrganization>>;
let runtime: StartedApp["runtime"];
let baseUrl: string;
let directory: string;

beforeAll(async () => {
  database = await startTraceDatabase();
  defer(() => database.close());
  organization = await provisionOrganization(database, "automation-shim");
  const started = await startApp(database, {}, { listen: true, jobs: true });
  defer(() => started.close());
  ({ runtime, address: baseUrl } = started);
  directory = await mkdtemp(join(tmpdir(), "agentcommons-automation-shim-"));
  defer(() => rm(directory, { recursive: true, force: true }));
});
afterAll(release);

/** One Claude Code session through hook mode and one upload drain; returns its id. */
async function capture(options: {
  nativeId: string;
  transcript: string;
  events: readonly string[];
}): Promise<string> {
  const config = configSchema.parse({
    server: baseUrl,
    key: organization.key,
    installationId: randomUUID(),
    node: process.execPath,
  });
  for (const event of options.events) {
    const state = recordHook(
      directory,
      "/nonexistent-hook.js",
      config,
      "claude",
      {
        session_id: options.nativeId,
        transcript_path: options.transcript,
        cwd: directory,
        hook_event_name: event,
      },
    );
    if (!state) throw new Error("Expected a durable hook intent.");
    await upload(directory, "/nonexistent-hook.js", state, config, {
      sweep: false,
    });
  }
  const session = await database.prisma.traceSessionControl.findFirstOrThrow({
    where: { harnessSessionId: options.nativeId },
  });
  await waitForTracePublication(database.prisma, [session.id], {
    timeoutMs: 30_000,
  });
  return session.id;
}

// @req R-CAP-33 @req R-ING-21 @req R-LNK-08 @req R-DASH-49 @req R-DASH-50
it("stores a marked run, a run a session launched and a launcher's probe, and lists them only on request", async () => {
  const fixture = (name: string) => `fixtures/transcripts/claude-code/${name}`;
  const copied = async (name: string) => {
    const path = join(directory, `${randomUUID()}.jsonl`);
    await copyFile(fixture(name), path);
    return path;
  };
  // A person's session: no variable, a model reply, nobody launched it.
  const person = await capture({
    nativeId: randomUUID(),
    transcript: await copied("parent.jsonl"),
    events: ["SessionStart", "Stop"],
  });
  // The same transcript from a launcher that set the mark.
  vi.stubEnv("AGENTCOMMONS_AUTOMATED", "1");
  const marked = await capture({
    nativeId: randomUUID(),
    transcript: await copied("parent.jsonl"),
    events: ["SessionStart", "Stop"],
  });
  vi.stubEnv("AGENTCOMMONS_AUTOMATED", "");
  // `claude -p` run from another session's Bash tool: the captured transcript names its
  // launcher, which this server never received.
  const spawned = await capture({
    nativeId: "ba5040ba-842d-4500-a8ce-10d80afd8de3",
    transcript: await copied("spawned-child.jsonl"),
    events: ["SessionStart", "Stop", "SessionEnd"],
  });
  // A launcher's probe: the prompt is `/`, nothing answers, the process exits.
  const probeNative = randomUUID();
  const probeTranscript = join(directory, `${probeNative}.jsonl`);
  await writeFile(
    probeTranscript,
    `${JSON.stringify({
      type: "user",
      uuid: randomUUID(),
      sessionId: probeNative,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "/" },
    })}\n`,
  );
  const probe = await capture({
    nativeId: probeNative,
    transcript: probeTranscript,
    events: ["SessionStart", "SessionEnd"],
  });

  const expected = new Map<string, string | null>([
    [person, null],
    [marked, "marked"],
    [spawned, "spawned"],
    [probe, "no_turn"],
  ]);
  const { sessions, query } = runtime.services;
  // Every one of them is stored and readable, with its reason, through get and sql.
  for (const [id, automation] of expected) {
    const read = await sessions.get(organization.context, { session_id: id });
    expect(read.result.header?.automation, id).toBe(automation);
    expect(read.result.messages.length, id).toBeGreaterThan(0);
  }
  const rows = await query.execute(organization.context, {
    sql: "SELECT session_id,automation FROM sessions",
  });
  expect(new Map(rows.result.rows.map((row) => [row[0], row[1]]))).toEqual(
    expected,
  );
  expect(
    await database.prisma.traceSessionControl.findFirstOrThrow({
      where: { id: spawned },
    }),
  ).toMatchObject({
    parentRelation: "SPAWNED",
    parentSessionId: null,
    automated: false,
  });
  // The Sessions page's request leaves all three out; the control brings them back.
  const listed = async (automated: "include" | "exclude" | "only") =>
    (
      await sessions.list(organization.context, {
        roots_only: true,
        automated,
        limit: 50,
      })
    ).result.items
      .map((item) => item.session_id)
      .sort();
  expect(await listed("exclude")).toEqual([person]);
  expect(await listed("only")).toEqual([marked, spawned, probe].sort());
  expect(await listed("include")).toEqual([...expected.keys()].sort());
}, 120_000);
