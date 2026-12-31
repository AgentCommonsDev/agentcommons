import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
  authorOfText,
  guessAuthor,
  HARNESS_TAGS,
  personText,
  TURN_TAGS,
  typedText,
} from "../metadata/author.js";
import { redactSourceRecord, Redactor } from "../redaction/index.js";
import { claudeCode, codex, pi } from "./index.js";
import type { SourceRecord } from "./types.js";

const SESSION = "5f0c4f1e-0000-4000-8000-000000000001";
const PARENT = "5f0c4f1e-0000-4000-8000-000000000002";
/** Synthetic transcript records in file order. */
const transcript = (payloads: Record<string, unknown>[]): SourceRecord[] =>
  payloads.map((payload, index) => ({
    id: `raw-${String(index)}`,
    pos: BigInt(index),
    key: null,
    sourceVersion: 0,
    payload: {
      sessionId: SESSION,
      timestamp: new Date(Date.UTC(2026, 10, 1, 9, 0, index)).toISOString(),
      ...payload,
    },
    receivedAt: new Date("2026-11-02T00:00:00Z"),
  }));
const user = (content: unknown, fields: Record<string, unknown> = {}) => ({
  type: "user",
  message: { role: "user", content },
  ...fields,
});
const human = { origin: { kind: "human" }, promptSource: "typed" };
const authors = (records: SourceRecord[], context = {}) =>
  claudeCode.toMessages(records, context).map((message) => message.author);

describe("message authors (ADR 0114)", () => {
  // @req R-ING-22
  it("reads the author a Claude Code record states, strongest evidence first", () => {
    const cases: [string, ReturnType<typeof user>, string][] = [
      ["typed", user("Fix the retry test", human), "PERSON"],
      [
        "peer, which the harness also flags as meta",
        user("Please rebase", { origin: { kind: "peer" }, isMeta: true }),
        "AGENT",
      ],
      [
        "the agent that coordinates a subagent, also flagged as meta",
        user("Stop after the tests", {
          origin: { kind: "coordinator" },
          isMeta: true,
        }),
        "AGENT",
      ],
      [
        "a turn the desktop app starts",
        user("<side-sessions-event>x</side-sessions-event>", {
          promptSource: "sdk",
        }),
        "HARNESS",
      ],
      [
        "compaction summary",
        user("Earlier we fixed the parser.", { isCompactSummary: true }),
        "SUMMARY",
      ],
      [
        "notification",
        user("A task finished.", { origin: { kind: "task-notification" } }),
        "HARNESS",
      ],
      ["injected context", user("Skill body", { isMeta: true }), "HARNESS"],
      [
        "shell command entered at the prompt",
        user("<bash-input>git status</bash-input>", human),
        "HARNESS",
      ],
      [
        "a person's words after a harness block",
        user(
          "<system-reminder>Note</system-reminder>\nUse the new client",
          human,
        ),
        "PERSON",
      ],
      [
        "a person's text that resembles an opening is still theirs only without the block",
        user("<system-reminder>Only a note</system-reminder>", human),
        "HARNESS",
      ],
      [
        "unknown origin",
        user("Hello", { origin: { kind: "later" } }),
        "PERSON",
      ],
    ];
    for (const [name, record, expected] of cases)
      expect(authors(transcript([record])), name).toEqual([expected]);
  });

  // @req R-ING-22
  it("labels only USER TEXT and each block of a turn by itself", () => {
    const messages = claudeCode.toMessages(
      transcript([
        user(
          [
            { type: "text", text: "<system-reminder>Note</system-reminder>" },
            { type: "text", text: "Ship it" },
            { type: "tool_result", tool_use_id: "t1", content: "done" },
          ],
          human,
        ),
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Ok" }],
          },
        },
        { type: "summary", summary: "Earlier" },
      ]),
    );
    expect(messages.map(({ kind, author }) => [kind, author])).toEqual([
      ["TEXT", "HARNESS"],
      ["TEXT", "PERSON"],
      ["TOOL_RESULT", null],
      ["TEXT", null],
      ["TEXT", null],
    ]);
  });

  // @req R-ING-22
  it("gives a child session's prompts to the agent that started it", () => {
    const sidechain = { isSidechain: true, agentId: "a1" };
    expect(
      authors(
        transcript([
          user("<system-reminder>Env</system-reminder>", sidechain),
          user("Review the parser", sidechain),
          user("Also check the tests", sidechain),
          user("Stop, use the other file", { ...sidechain, ...human }),
        ]),
      ),
    ).toEqual(["HARNESS", "AGENT", "AGENT", "PERSON"]);
    // A headless run stamps its prompt as typed; the launching session wrote it.
    const launched = {
      type: "derived-from",
      sessions: [
        {
          type: "claude_code_session",
          id: PARENT,
          via: "subprocess",
          started: SESSION,
        },
      ],
    };
    expect(
      authors(
        transcript([launched, user("Do the task", human), user("More", human)]),
      ),
    ).toEqual(["AGENT", "PERSON"]);
    // The prompt is a record, so every text block of it is the launching session's.
    const parts = transcript([
      launched,
      user(
        [
          { type: "text", text: "Review this change" },
          { type: "text", text: "diff --git a b" },
        ],
        human,
      ),
      user("Thanks", human),
    ]);
    expect(authors(parts)).toEqual(["AGENT", "AGENT", "PERSON"]);
    expect(claudeCode.sessionDelta(parts).title).toBe("Thanks");
    // Control names the parent when the transcript cannot. A fork copies typed prompts.
    const prompt = transcript([
      { type: "message", id: "m1", message: { role: "user", content: "Go" } },
    ]);
    const label = (relation: "SUBAGENT" | "FORK" | "SPAWNED" | null) =>
      pi.normalize(prompt, {}, relation).messages.map((item) => item.author);
    expect(label("SUBAGENT")).toEqual(["AGENT"]);
    expect(label("SPAWNED")).toEqual(["AGENT"]);
    expect(label("FORK")).toEqual(["PERSON"]);
    expect(label(null)).toEqual(["PERSON"]);
  });

  // @req R-ING-22
  it("guesses from how the text opens when nothing else is known", () => {
    for (const tag of HARNESS_TAGS) {
      expect(authorOfText(`<${tag}>x</${tag}>`), tag).toBe("HARNESS");
      expect(authorOfText(`<${tag} id="1"/>\n`), tag).toBe("HARNESS");
      expect(authorOfText(`<${tag}>cut short`), tag).toBe("HARNESS");
    }
    for (const [tag, author] of Object.entries(TURN_TAGS)) {
      expect(authorOfText(`<${tag} from="x">y</${tag}>\nRead #7`), tag).toBe(
        author,
      );
      expect(authorOfText(`<${tag}-list> renders twice`), tag).toBe("PERSON");
    }
    expect(
      authorOfText(
        "This session is being continued from a previous conversation that ran out of context. Summary:",
      ),
    ).toBe("SUMMARY");
    expect(authorOfText("Another Claude session sent a message:\nhi")).toBe(
      "AGENT",
    );
    for (const heading of ["Background", "Task"])
      expect(
        authorOfText(
          `${heading} (from the session that started this one): the retry test`,
        ),
      ).toBe("AGENT");
    expect(authorOfText('<teammate-message teammate_id="b">hi')).toBe("AGENT");
    expect(authorOfText("[Request interrupted by user for tool use]")).toBe(
      "HARNESS",
    );
    expect(authorOfText("")).toBe("HARNESS");
    expect(authorOfText("<div> renders twice, why?")).toBe("PERSON");
    expect(authorOfText("a <system-reminder> in the middle")).toBe("PERSON");
    const spawned = { parentRelation: "SPAWNED" as const, first: true };
    expect(guessAuthor("Do it", spawned)).toBe("AGENT");
    expect(guessAuthor("Do it", { ...spawned, first: false })).toBe("PERSON");
    expect(guessAuthor("<bash-stdout>x</bash-stdout>", spawned)).toBe(
      "HARNESS",
    );
  });

  // @req R-CAP-34
  it("leaves a hint only what a person typed", () => {
    const captured = readFileSync(
      "fixtures/hooks/claude-code-2.1.263-hook-events.jsonl",
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) =>
        z
          .looseObject({ prompt: z.string().optional() })
          .parse(JSON.parse(line) as unknown),
      )
      .flatMap((event) => (event.prompt === undefined ? [] : [event.prompt]));
    expect(captured).toHaveLength(2);
    expect(typedText(captured[0] ?? "")).toBe(captured[0]);
    expect(captured[1]).toMatch(/^<task-notification>/);
    expect(typedText(captured[1] ?? "")).toBe("");
    const note = "<system-reminder>src/a.ts #12</system-reminder>";
    expect(typedText(`${note}\nmerge #7\n${note}`)).toBe("merge #7");
    expect(typedText("<system-reminder>never closed, #12")).toBe("");
    expect(typedText("Why is <task-notification> shown twice?")).toBe(
      "Why is <task-notification> shown twice?",
    );
    // An unclosed tag stays as typed, beside one that is closed.
    expect(
      typedText(
        "a <bash-input>b <system-reminder>c <bash-input></system-reminder>d <bash-input>e",
      ),
    ).toBe("a <bash-input>b  d <bash-input>e");
    // Linear in the text: a pasted transcript of 2 MB with tags that never close.
    const started = performance.now();
    typedText(`look: ${"<system-reminder>some log text ".repeat(64_000)}`);
    typedText(`look: ${"<bash-stdout>x</bash-stdout> ".repeat(64_000)}`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("reads a slash command as the person entered it @req R-ING-22", () => {
    const command = (words: string) =>
      `<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>${words}</command-args>`;
    expect(personText(command("the parser"))).toBe("/review the parser");
    expect(authorOfText(command("the parser"))).toBe("PERSON");
    expect(personText(command(""))).toBe("");
    expect(authorOfText(command(""))).toBe("HARNESS");
    // Linear in the text: a long run of blocks and a long unclosed tag stay cheap.
    const started = performance.now();
    personText("<system-reminder>x</system-reminder> ".repeat(50_000));
    personText(`<${"a ".repeat(500_000)}`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("saved titles and pull requests (ADR 0114)", () => {
  // @req R-ING-23
  it("prefers the latest saved name, then the generated title, then the first typed prompt", () => {
    const saved = (customTitle: string) => ({
      type: "custom-title",
      customTitle,
    });
    const generated = { type: "ai-title", aiTitle: "Generated" };
    const prompt = user("<system-reminder>x</system-reminder> Fix it", human);
    const titleOf = (...records: Record<string, unknown>[]) =>
      claudeCode.sessionDelta(transcript(records)).title;
    expect(titleOf(saved("One"), prompt, saved("Two"), generated)).toBe("Two");
    expect(titleOf(prompt, generated)).toBe("Generated");
    expect(titleOf(saved("One"), saved(""), generated)).toBe("Generated");
    const notice = user("<task-notification>done</task-notification>");
    expect(titleOf(notice, prompt)).toBe("Fix it");
    // Nobody typed anything: the first user text names the session, as before.
    expect(titleOf(notice)).toBe("<task-notification>done</task-notification>");
    // The first prompt stays the first user text, whoever wrote it.
    expect(
      claudeCode.sessionDelta(transcript([notice, prompt])).firstPrompt,
    ).toBe("<task-notification>done</task-notification>");
    expect(
      codex.sessionDelta(transcript([{ type: "future_record" }])).title,
    ).toBeUndefined();
  });

  // @req R-ING-23
  it("collects distinct pull requests in first-seen order as org/repo#number", () => {
    const link = (fields: Record<string, unknown>) => ({
      type: "pr-link",
      ...fields,
    });
    const url = "https://github.com/acme/api/pull/7";
    expect(
      claudeCode.sessionDelta(
        transcript([
          link({ prUrl: url, prNumber: 7, prRepository: "acme/api" }),
          link({ prUrl: "https://GitHub.com/acme/web/pull/12/" }),
          link({ prUrl: url, prNumber: 7, prRepository: "acme/api" }),
          link({ prNumber: 3, prRepository: "acme/docs" }),
          link({ prUrl: "https://github.com/acme/api/issues/9" }),
          link({ prNumber: 4, prRepository: "not a repository" }),
          link({ prUrl: "https://git.example.com/acme/tools/cli/pull/5" }),
        ]),
      ).pullRequests,
    ).toEqual(["acme/api#7", "acme/web#12", "acme/docs#3", "acme/tools/cli#5"]);
    expect(
      claudeCode.sessionDelta(transcript([user("Hi", human)])).pullRequests,
    ).toBeUndefined();
    const malformed = [
      "https://github.com/acme/pull/123",
      "https://github.com/acme/api/pull/0",
      "https://github.com/acme/api/pull/007",
      "https://github.com/acme/api/pull/12345678901",
    ];
    expect(
      claudeCode.sessionDelta(
        transcript([
          ...malformed.map((prUrl) => link({ prUrl })),
          link({ prNumber: 0, prRepository: "acme/api" }),
          link({ prNumber: 12345678901, prRepository: "acme/api" }),
        ]),
      ).pullRequests,
    ).toBeUndefined();
  });

  // @req R-ING-23
  it("reads a long malformed pull request link in linear time", () => {
    const started = performance.now();
    for (const path of ["/pull/1".repeat(100_000), "/".repeat(500_000)])
      expect(
        claudeCode.sessionDelta(
          transcript([
            { type: "pr-link", prUrl: `https://github.com/acme${path}x` },
          ]),
        ).pullRequests,
      ).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  // @req R-RED-01 @req R-ING-23
  it("redacts a secret in a saved title before it can become the title", async () => {
    const secret = `ghp_${"A1b2C3d4E5f6".repeat(3)}`;
    const [record] = transcript([
      { type: "custom-title", customTitle: `Rotate ${secret} today` },
    ]);
    if (!record) throw new Error("The fixture has one record.");
    const redacted = await redactSourceRecord(
      claudeCode,
      record,
      new Redactor(),
    );
    const title = claudeCode.sessionDelta([redacted.value]).title;
    expect(title).toMatch(/^Rotate /);
    expect(title).not.toContain(secret);
  });
});
