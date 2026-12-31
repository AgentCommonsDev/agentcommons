import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { harnessBlockTags, typedText } from "./harness-blocks.js";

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

describe("harness-written prompt blocks", () => {
  // @req R-CAP-34
  it("finds a person's text in the captured prompt and none in the captured notification", () => {
    expect(captured).toHaveLength(2);
    expect(typedText(captured[0] ?? "")).toBe(captured[0]);
    expect(captured[1]).toMatch(/^<task-notification>/);
    expect(typedText(captured[1] ?? "")).toBe("");
  });

  // @req R-CAP-34
  it("reads every tag of the table by its role", () => {
    for (const [tag, role] of Object.entries(harnessBlockTags)) {
      const block = `<${tag} name="x">\nsrc/a.ts #12\n</${tag}>`;
      expect(typedText(block)).toBe("");
      expect(typedText(`\n${block}\nmerge #7`)).toBe(
        role === "turn" ? "" : "merge #7",
      );
      expect(typedText(`<${tag}>never closed, #12`)).toBe("");
      // A longer tag that starts the same is not the harness's.
      expect(typedText(`<${tag}-list> #12`)).toBe(`<${tag}-list> #12`);
    }
    expect(typedText("Why is <task-notification> shown twice?")).toBe(
      "Why is <task-notification> shown twice?",
    );
  });
});
