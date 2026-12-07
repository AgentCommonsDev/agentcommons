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
