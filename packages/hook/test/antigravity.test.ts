import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HARNESSES, nativeHookSchema } from "../src/harnesses.js";
import { recordHook } from "../src/hook.js";
import {
  detectHarnesses,
  doctor,
  install,
  instructionFiles,
} from "../src/install.js";
import { readSource, initialCursor } from "../src/readers.js";
import { intents, loadState } from "../src/state.js";
import { upload } from "../src/upload.js";
import { fixture, SHIM } from "./fixture.js";

const definition = HARNESSES.antigravity;
/** Records one Antigravity hook event for the fixture's installation. */
const record = (f: ReturnType<typeof fixture>, input: unknown) =>
  recordHook(f.directory, SHIM, f.config, "antigravity", input);
const fixtures = new URL("../../../fixtures/hooks/", import.meta.url);
const captured = (file: string): unknown[] =>
  readFileSync(new URL(file, fixtures), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Antigravity hook contract", () => {
  // @req R-HRN-09
  it("translates every captured desktop and agy payload into the shared hook shape", () => {
    const cli = captured("antigravity-1.5.19-hook-events.jsonl");
    const app = captured("antigravity-app-2.36.0-hook-events.jsonl");
    const events = new Set<string>();
    for (const [payloads, surface] of [
      [cli, "cli"],
      [app, "app"],
    ] as const)
      for (const payload of payloads) {
        const native = payload as Record<string, unknown>;
        const event = nativeHookSchema.parse(definition.hookInput(payload));
        events.add(event.hook_event_name);
        expect(event.session_id).toBe(native.conversationId);
        expect(event.transcript_path).toBe(native.transcriptPath);
        expect(event.transcript_metadata).toEqual({ entrypoint: surface });
        // A desktop conversation without a workspace reports an empty cwd.
        expect(event.cwd).toBe(
          surface === "app"
            ? "/"
            : "/tmp/agentcommons-live-capture/antigravity/repo",
        );
      }
    // Every captured event is wired except PostInvocation, which Stop and the next
    // PreInvocation already cover.
    expect([...events].sort()).toEqual(
      [...Object.keys(definition.events), "PostInvocation"].sort(),
    );
    const tool = nativeHookSchema.parse(
      definition.hookInput(
        cli.find(
          (payload) =>
            (payload as { hookEventName?: string }).hookEventName ===
            "PostToolUse",
        ),
      ),
    );
    expect(tool).toMatchObject({
      tool_name: "read_file",
      step_index: 2,
      tool_use_id: "call_11389781709463316996",
    });
    // A payload that is not Antigravity's is left for the shared parse to reject.
    expect(definition.hookInput({ session_id: "x" })).toEqual({
      session_id: "x",
    });
  });

  // @req R-HRN-09
  it("keys each step by its index and creation time, so a rewound step index is a new record", () => {
    const f = fixture({
      harness: "antigravity",
      initial: [
        '{"step_index":0,"created_at":"2026-11-28T14:33:34Z","type":"USER_INPUT"}',
        '{"step_index":1,"created_at":"2026-11-28T14:33:35Z","type":"PLANNER_RESPONSE"}',
        "",
      ].join("\n"),
    });
    const read = readSource(
      f.transcript,
      initialCursor(definition),
      definition,
      0,
    );
    expect(read.records.map((record) => record.key)).toEqual([
      "0@2026-11-28T14:33:34Z",
      "1@2026-11-28T14:33:35Z",
    ]);
  });
});

/** A parent conversation directory laid out as Antigravity writes it, with one subagent. */
function conversations(root: string) {
  const brain = join(root, ".gemini", "antigravity-cli", "brain");
  const parentId = randomUUID();
  const childId = randomUUID();
  const logs = (id: string) => join(brain, id, ".system_generated", "logs");
  for (const id of [parentId, childId])
    mkdirSync(logs(id), { recursive: true });
  const parentTranscript = join(logs(parentId), "transcript_full.jsonl");
  const childTranscript = join(logs(childId), "transcript_full.jsonl");
  writeFileSync(
    parentTranscript,
    '{"step_index":0,"created_at":"2026-11-28T14:33:34Z","type":"USER_INPUT","content":"go"}\n',
  );
  writeFileSync(
    childTranscript,
    '{"step_index":0,"created_at":"2026-11-28T14:33:53Z","type":"SYSTEM_MESSAGE","content":"task"}\n',
  );
  const subagents = join(brain, parentId, ".system_generated", "subagents");
  mkdirSync(subagents);
  const childDescriptor = join(subagents, `${childId}.json`);
  writeFileSync(
    childDescriptor,
    JSON.stringify({
      conversationId: childId,
      subagentDescriptor: { typeName: "research", role: "File Reader" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 8,
    }),
  );
  const payload = (
    conversationId: string,
    transcriptPath: string,
    hookEventName: string,
    extra: Record<string, unknown> = {},
  ) =>
    definition.hookInput({
      conversationId,
      transcriptPath,
      cwd: root,
      workspacePaths: [root],
      hookEventName,
      ...extra,
    });
  return {
    parentId,
    childId,
    parentTranscript,
    childTranscript,
    childDescriptor,
    payload,
  };
}

describe("Antigravity subagents", () => {
  // @req R-HRN-11
  it("registers the conversation an invoke_subagent call created, from the parent's descriptor, and throttles other tool events", async () => {
    const f = fixture({ harness: "antigravity" });
    const c = conversations(f.directory);
    // A rewind reuses step 8: an older descriptor for it stays beside the current one, and a
    // descriptor still being written is not JSON yet. Neither is this call's child, and both
    // list before it.
    const subagents = dirname(c.childDescriptor);
    const stale = join(subagents, "0-stale.json");
    writeFileSync(
      stale,
      JSON.stringify({ conversationId: randomUUID(), spawnStepIndex: 8 }),
    );
    utimesSync(
      stale,
      new Date(Date.now() - 60_000),
      new Date(Date.now() - 60_000),
    );
    writeFileSync(join(subagents, "0-partial.json"), '{"conversationId":');
    const tool = (name: string, stepIdx: number) =>
      c.payload(c.parentId, c.parentTranscript, "PostToolUse", {
        stepIdx,
        toolCall: { id: `call-${String(stepIdx)}`, name, args: {} },
      });
    const path = record(
      f,
      c.payload(c.parentId, c.parentTranscript, "SessionStart"),
    );
    if (!path) throw new Error("Missing state.");
    await upload(f.directory, SHIM, path, f.config, {
      fetch: f.fetcher,
      sweep: false,
    });
    record(f, tool("read_file", 2));
    // An ordinary tool event within the sync interval publishes nothing.
    expect(intents(path, loadState(path))).toEqual([]);
    record(f, tool("invoke_subagent", 8));
    const spawned = intents(path, loadState(path)).at(-1);
    expect(spawned?.children).toEqual([
      expect.objectContaining({
        sessionId: c.childId,
        transcriptPath: c.childTranscript,
        agentType: "research",
      }),
    ]);
    // A spawn whose descriptor is not there yet registers nothing and is throttled.
    expect(
      definition.child(
        nativeHookSchema.parse(tool("invoke_subagent", 99)),
        c.parentTranscript,
      ),
    ).toBeNull();
  });

  // @req R-HRN-11
  it("links the subagent whichever of its own start and the parent's registration is drained first", async () => {
    for (const childFirst of [true, false]) {
      const f = fixture({ harness: "antigravity" });
      const c = conversations(f.directory);
      const parent = record(
        f,
        c.payload(c.parentId, c.parentTranscript, "PostToolUse", {
          stepIdx: 8,
          toolCall: { id: "call-8", name: "invoke_subagent", args: {} },
        }),
      );
      // The child's own SessionStart runs after the parent's post-tool hook.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const child = record(
        f,
        c.payload(c.childId, c.childTranscript, "SessionStart"),
      );
      if (!parent || !child) throw new Error("Missing state.");
      const drain = (path: string) =>
        upload(f.directory, SHIM, path, f.config, {
          fetch: f.fetcher,
          sweep: false,
        });
      if (childFirst) await drain(child);
      await drain(parent);
      if (!childFirst) await drain(child);
      const hints = f.received
        .filter((body) => body.harnessSessionId === c.childId)
        .map((body) => body.context.parentHint);
      expect(hints.at(-1)).toEqual({
        harnessSessionId: c.parentId,
        relation: "SUBAGENT",
        agentType: "research",
      });
      expect(loadState(child).context.parentHint?.harnessSessionId).toBe(
        c.parentId,
      );
    }
  });
});

describe("Antigravity installation", () => {
  /** An isolated home where only the desktop app has run: no agy on PATH. */
  function machine() {
    const key = "ac_literal_test_key";
    const f = fixture({
      harness: "antigravity",
      config: { server: "https://example.test", key },
    });
    const home = join(f.directory, "home");
    mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    vi.stubEnv("PATH", join(f.directory, "empty-bin"));
    vi.stubEnv("HOME", home);
    writeFileSync(join(f.directory, "hook.js"), "");
    return { ...f, home, key };
  }
  const read = (path: string): Record<string, unknown> =>
    JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

  // @req R-INST-02 @req R-INST-03
  it("wires the desktop app without agy: one named hook beside the user's, and the MCP entry in the empty file Antigravity creates", async () => {
    const m = machine();
    const hooksPath = join(m.home, ".gemini", "config", "hooks.json");
    const mcpPath = join(m.home, ".gemini", "config", "mcp_config.json");
    const userHook = {
      "my-linter": {
        PostToolUse: [
          { matcher: "run_command", hooks: [{ command: "./lint.sh" }] },
        ],
      },
    };
    writeFileSync(hooksPath, JSON.stringify(userHook));
    writeFileSync(mcpPath, "");
    expect(detectHarnesses(m.home)).toEqual(["antigravity"]);
    const result = install(m.directory, m.config, { configHome: m.home });
    expect(result.failures).toEqual([]);
    const hooks = read(hooksPath);
    expect(hooks["my-linter"]).toEqual(userHook["my-linter"]);
    const ours = hooks["agentcommons-hook"] as Record<string, unknown[]>;
    expect(Object.keys(ours)).toEqual(Object.keys(definition.events));
    const command = (ours.SessionStart?.[0] as { command: string }).command;
    expect(command).toContain(" antigravity agentcommons-hook");
    // Tool events take Antigravity's matcher groups; the others take handlers directly.
    expect(ours.PostToolUse).toEqual([
      { matcher: "", hooks: [{ type: "command", command, timeout: 3 }] },
    ]);
    expect(ours.Stop).toEqual([{ type: "command", command, timeout: 3 }]);
    expect(read(mcpPath).mcpServers).toEqual({
      agentcommons: {
        serverUrl: "https://example.test/mcp",
        headers: { Authorization: `Bearer ${m.key}` },
      },
    });
    expect(statSync(mcpPath).mode & 0o777).toBe(0o600);
    expect(
      readFileSync(join(m.home, ".gemini", "GEMINI.md"), "utf8"),
    ).toContain("AgentCommons");
    // A re-run replaces the named hook in place.
    install(m.directory, m.config, { configHome: m.home });
    expect(Object.keys(read(hooksPath))).toEqual([
      "my-linter",
      "agentcommons-hook",
    ]);
    vi.stubGlobal("fetch", m.fetcher);
    await doctor(m.directory, m.config, { configHome: m.home });
    vi.unstubAllGlobals();
    install(m.directory, m.config, { configHome: m.home }, true);
    expect(read(hooksPath)).toEqual(userHook);
    expect(read(mcpPath).mcpServers).toEqual({});
  });

  // @req R-INST-02
  it("detects Antigravity from any surface's data directory without agy on PATH", () => {
    const root = mkdtempSync(join(tmpdir(), "agentcommons-antigravity-"));
    vi.stubEnv("PATH", join(root, "empty-bin"));
    for (const surface of [
      "antigravity",
      "antigravity-cli",
      "antigravity-ide",
    ]) {
      const home = join(root, surface);
      mkdirSync(join(home, ".gemini", surface), { recursive: true });
      expect(detectHarnesses(home)).toEqual(["antigravity"]);
    }
    // Gemini CLI's own files under ~/.gemini do not select Antigravity.
    const gemini = join(root, "gemini-only");
    mkdirSync(join(gemini, ".gemini", "tmp"), { recursive: true });
    writeFileSync(join(gemini, ".gemini", "settings.json"), "{}");
    expect(detectHarnesses(gemini)).toEqual([]);
  });

  it("names the GEMINI.md that Gemini CLI and Antigravity share once", () => {
    expect(instructionFiles("/home/user", ["gemini", "antigravity"])).toEqual([
      join("/home/user", ".gemini", "GEMINI.md"),
    ]);
  });
});
