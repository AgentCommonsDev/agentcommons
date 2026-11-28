import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hash, writeAtomic } from "../src/files.js";
import { HARNESSES, nativeHookSchema } from "../src/harnesses.js";
import { enforcePreTool, recordHook } from "../src/hook.js";
import {
  configure,
  detectHarnesses,
  doctor,
  install,
  instructionFiles,
} from "../src/install.js";
import { policyCachePath } from "../src/policy.js";
import { readSource, initialCursor } from "../src/readers.js";
import { intents, loadState } from "../src/state.js";
import { upload } from "../src/upload.js";
import { fixture, SHIM } from "./fixture.js";

const definition = HARNESSES.antigravity;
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
  writeFileSync(
    join(subagents, `${childId}.json`),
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
  return { parentId, childId, parentTranscript, childTranscript, payload };
}

describe("Antigravity subagents", () => {
  // @req R-HRN-11
  it("registers the conversation an invoke_subagent call created, from the parent's descriptor, and throttles other tool events", async () => {
    const f = fixture({ harness: "antigravity" });
    const c = conversations(f.directory);
    const tool = (name: string, stepIdx: number) =>
      c.payload(c.parentId, c.parentTranscript, "PostToolUse", {
        stepIdx,
        toolCall: { id: `call-${String(stepIdx)}`, name, args: {} },
      });
    const path = recordHook(f.directory, SHIM, f.config, "antigravity", {
      ...(c.payload(c.parentId, c.parentTranscript, "SessionStart") as object),
    });
    if (!path) throw new Error("Missing state.");
    await upload(f.directory, SHIM, path, f.config, {
      fetch: f.fetcher,
      sweep: false,
    });
    recordHook(
      f.directory,
      SHIM,
      f.config,
      "antigravity",
      tool("read_file", 2),
    );
    // An ordinary tool event within the sync interval publishes nothing.
    expect(intents(path, loadState(path))).toEqual([]);
    recordHook(
      f.directory,
      SHIM,
      f.config,
      "antigravity",
      tool("invoke_subagent", 8),
    );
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
      const parent = recordHook(
        f.directory,
        SHIM,
        f.config,
        "antigravity",
        c.payload(c.parentId, c.parentTranscript, "PostToolUse", {
          stepIdx: 8,
          toolCall: { id: "call-8", name: "invoke_subagent", args: {} },
        }),
      );
      // The child's own SessionStart runs after the parent's post-tool hook.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const child = recordHook(
        f.directory,
        SHIM,
        f.config,
        "antigravity",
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

describe("Antigravity pre-tool policy", () => {
  // @req R-POL-09
  it("denies with Antigravity's decision shape and reads run_command's CommandLine", () => {
    const f = fixture({ harness: "antigravity" });
    writeAtomic(policyCachePath(f.directory), {
      v: 1,
      fetchedAt: Date.now(),
      revision: 1,
      policy: {
        enabled: true,
        rules: [
          {
            id: "deny-me",
            description: "Denied by test policy.",
            harnesses: ["ANTIGRAVITY"],
            tool: "run_command",
            command_patterns: [{ kind: "substring", value: "DENYME" }],
            action: "deny",
            severity: "critical",
          },
        ],
      },
    });
    const run = (command: string): string => {
      const chunks: string[] = [];
      const spy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation((chunk: string | Uint8Array) => {
          chunks.push(String(chunk));
          return true;
        });
      try {
        expect(
          enforcePreTool(
            f.directory,
            SHIM,
            f.config,
            "antigravity",
            definition.hookInput({
              conversationId: randomUUID(),
              hookEventName: "PreToolUse",
              cwd: f.directory,
              stepIdx: 4,
              toolCall: {
                id: "call-4",
                name: "run_command",
                args: { CommandLine: command, WaitMsBeforeAsync: 5000 },
              },
            }),
          ),
        ).toBe(true);
      } finally {
        spy.mockRestore();
      }
      return chunks.join("");
    };
    expect(JSON.parse(run("echo DENYME")) as unknown).toEqual({
      decision: "deny",
      reason: "Denied by test policy.",
    });
    expect(run("echo fine")).toBe("");
  });
});

describe("Antigravity installation", () => {
  /** An isolated home where only the desktop app has run: no agy on PATH. */
  function machine() {
    const directory = mkdtempSync(join(tmpdir(), "agentcommons-antigravity-"));
    const home = join(directory, "home");
    mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    vi.stubEnv("PATH", join(directory, "empty-bin"));
    vi.stubEnv("HOME", home);
    const key = "ac_literal_test_key";
    const config = configure(directory, {
      server: "https://example.test",
      key,
      organizationId: "019939c0-0000-7000-8000-000000000001",
      credentialHash: hash(key),
    });
    writeFileSync(join(directory, "hook.js"), "");
    return { directory, home, config, key };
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
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            organization: { id: "019939c0-0000-7000-8000-000000000001" },
          }),
        ),
      ),
    );
    await doctor(m.directory, m.config, { configHome: m.home });
    vi.unstubAllGlobals();
    install(m.directory, m.config, { configHome: m.home }, true);
    expect(read(hooksPath)).toEqual(userHook);
    expect(read(mcpPath).mcpServers).toEqual({});
  });

  it("names the GEMINI.md that Gemini CLI and Antigravity share once", () => {
    expect(instructionFiles("/home/user", ["gemini", "antigravity"])).toEqual([
      join("/home/user", ".gemini", "GEMINI.md"),
    ]);
  });
});
