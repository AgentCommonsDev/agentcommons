import { vi } from "vitest";
import type * as ProcessModule from "./packages/hook/src/process.js";
// Git hooks export GIT_DIR and friends to their children (a push from a linked worktree
// exports an absolute path), so a test that runs git in a temp directory would operate
// on the real repository instead. Scrub them before any test file loads.
delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;
delete process.env.GIT_COMMON_DIR;
delete process.env.GIT_OBJECT_DIRECTORY;
delete process.env.GIT_PREFIX;
delete process.env.GIT_NAMESPACE;
// The installer exports the developer's own AgentCommons server and key from their shell rc,
// and both override a test installation's config.json: a hook a test spawns would upload to
// that server and self-update the built bundle from it. Tests name their own server.
delete process.env.AGENTCOMMONS_SERVER;
delete process.env.AGENTCOMMONS_API_KEY;
delete process.env.AGENTCOMMONS_DIR;
delete process.env.AGENTCOMMONS_DISABLE;
// A launcher marks the agent sessions it starts (§6.4), and such a session may be the one
// running these tests: the shim under test would forward the mark and the parent as its own.
delete process.env.AGENTCOMMONS_AUTOMATED;
delete process.env.AGENTCOMMONS_PARENT_SESSION_ID;
// A test worker is one launch. The hook finds its launch by a lookup it gives up on after
// 40 ms (hook mode has 150 ms in all, §6.2), so on a busy machine two events of one test
// could name different launches and a test of how duplicates coalesce would fail on the
// machine's load. Each worker resolves its launch once per harness; the lookup itself is
// tested in packages/hook/test/process.test.ts, which unmocks it.
vi.mock("./packages/hook/src/process.js", async (original) => {
  const actual = await original<typeof ProcessModule>();
  const launches = new Map<unknown, ProcessModule.ProcessIdentity>();
  return {
    ...actual,
    harnessIdentity: (
      ...parameters: Parameters<typeof actual.harnessIdentity>
    ) => {
      const launch =
        launches.get(parameters[0]) ?? actual.harnessIdentity(...parameters);
      launches.set(parameters[0], launch);
      return launch;
    },
  };
});
