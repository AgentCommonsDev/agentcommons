import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { configSchema } from "../../../packages/hook/src/config.js";
import {
  readRecallIndex,
  refreshRecallIndex,
} from "../../../packages/hook/src/recall-index.js";
import { startTraceDatabase } from "../../../packages/traces/test/support.js";
import { requireCaller } from "../src/services/context.js";
import { startApp, type StartedApp } from "./app.js";
import { testEnvelope, textRecord } from "./envelopes.js";
import { provisionOrganization, releaser } from "./support.js";
import { traceServices } from "./trace-services.js";

let db: Awaited<ReturnType<typeof startTraceDatabase>>;
let native: ReturnType<typeof traceServices>;
let app: StartedApp["app"];
let address: string;
let owner: Awaited<ReturnType<typeof provisionOrganization>>;
let other: Awaited<ReturnType<typeof provisionOrganization>>;
const { defer, release } = releaser();
const GIT = {
  root: "/repo",
  remoteUrl: "git@github.com:acme/widgets.git",
  branch: "main",
  head: null,
};
const REPO = "github.com/acme/widgets";
/** A real checkout with `origin`: the shim names the repository from its `.git/config` (§6.2). */
function checkout(remoteUrl: string): typeof GIT {
  const root = mkdtempSync(join(tmpdir(), "agentcommons-recall-api-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: root });
  return { ...GIT, root, remoteUrl };
}
/** Publishes one session of the repository and returns the id its harness gave it. */
async function ingest(key: string, git: typeof GIT): Promise<string> {
  const envelope = testEnvelope({
    context: { cwd: "/repo", git },
    records: [textRecord(0, "Recall hint fixture", { uuid: randomUUID() })],
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/ingest",
    headers: { authorization: `Bearer ${key}` },
    payload: envelope,
  });
  expect(response.statusCode, response.body).toBe(202);
  const id = z.object({ sessionId: z.uuid() }).parse(response.json()).sessionId;
  const control = await db.prisma.traceSessionControl.findFirstOrThrow({
    where: { id },
  });
  await native.projection.process(control.organizationId, id);
  return envelope.harnessSessionId;
}
beforeAll(async () => {
  db = await startTraceDatabase();
  defer(() => db.close());
  native = traceServices(db);
  defer(() => native.close());
  owner = await provisionOrganization(db, "recall-primary");
  other = await provisionOrganization(db, "recall-other");
  const started = await startApp(db, {}, { listen: true });
  defer(() => started.close());
  app = started.app;
  if (!started.address) throw new Error("The test server has no address.");
  address = started.address;
});
afterAll(release);

// @req R-CAP-19
it("the uploader's refresh indexes the caller-visible sessions of the session's repository through the list endpoint", async () => {
  await db.prisma.user.update({
    where: { id: requireCaller(owner.owner).userId },
    data: { name: "Sam Example" },
  });
  const nativeIds = [
    await ingest(owner.key, GIT),
    await ingest(owner.key, GIT),
  ];
  await ingest(owner.key, {
    ...GIT,
    remoteUrl: "https://github.com/acme/other.git",
  });
  await ingest(other.key, GIT);
  const directory = mkdtempSync(join(tmpdir(), "agentcommons-recall-api-"));
  const config = configSchema.parse({
    server: address,
    key: owner.key,
    installationId: randomUUID(),
    node: process.execPath,
  });
  expect(
    await refreshRecallIndex(directory, config, checkout(GIT.remoteUrl)),
  ).toBe("refreshed");
  // The index holds the count and the newest root sessions the same key can list (§6.2),
  // each under the id its harness gave it and with the name of the member who ran it.
  const index = readRecallIndex(directory, config, REPO);
  expect(index?.sessions).toBe(2);
  expect(index?.recent.map((session) => session.nativeId).sort()).toEqual(
    nativeIds.sort(),
  );
  for (const session of index?.recent ?? [])
    expect(session).toMatchObject({
      title: "Recall hint fixture",
      person: "Sam Example",
      branches: ["main"],
    });
  // The other organization's session is invisible to this key, and the refresh is one audited read.
  expect(
    await db.prisma.auditEvent.count({
      where: {
        organizationId: requireCaller(owner.owner).organizationId,
        action: "sessions.list",
      },
    }),
  ).toBe(1);
  // A repository nobody indexed stores zero, so the hook stays silent there.
  const unknown = checkout("git@github.com:acme/empty.git");
  expect(await refreshRecallIndex(directory, config, unknown)).toBe(
    "refreshed",
  );
  expect(
    readRecallIndex(directory, config, "github.com/acme/empty"),
  ).toMatchObject({
    sessions: 0,
    recent: [],
  });
});
