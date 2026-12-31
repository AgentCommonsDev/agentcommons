import { describe, expect, it } from "vitest";
import { excerpt, queryTerms } from "../src/services/search-excerpt.js";

const shown = (text: string, query: string) => excerpt(text, queryTerms(query));
const filler = (length: number) => "x ".repeat(length / 2);

// @req R-SRCH-15 @req R-SRCH-23
describe("search excerpt", () => {
  it("shows a short message whole", () => {
    expect(shown("payments retry", "retry")).toEqual({
      content: "payments retry",
      truncated: false,
      content_range: null,
    });
  });

  it("shows the passage with the most distinct words, not the first match", () => {
    const text = `retry retry retry ${filler(600)}the payments client retries on timeout ${filler(600)}`;
    const { content, content_range } = shown(text, "payments retry timeouts");
    expect(content).toContain("payments client retries on timeout");
    expect(Array.from(content)).toHaveLength(300);
    expect(content_range).toEqual({
      start: text.indexOf("payments") - 100,
      end: text.indexOf("payments") + 200,
      total: text.length,
    });
  });

  it("takes the earliest of equal passages and keeps words that need the whole width together", () => {
    const text = `${filler(200)}alpha beta ${filler(600)}alpha beta ${filler(400)}`;
    expect(shown(text, "alpha beta").content_range?.start).toBe(
      text.indexOf("alpha") - 100,
    );
    const wide = `${filler(400)}alpha ${filler(280)}beta ${filler(400)}`;
    const { content } = shown(wide, "alpha beta");
    expect(content).toContain("alpha");
    expect(content).toContain("beta");
  });

  it("matches words as the index does: inflected, in any case, and as parts of an identifier", () => {
    const text = `${filler(800)}the File path, then its Prefixes ${filler(400)}`;
    expect(shown(text, "file_prefix").content).toContain("File path");
    expect(shown(text, "prefixed").content).toContain("Prefixes");
  });

  it("reads a word of a million letters in linear time", () => {
    // Zero bytes in base64 are such a word. Backtracking takes minutes here, not milliseconds.
    for (const ending of ["", "ing", "1"]) {
      const text = `${"A".repeat(1_000_000)}${ending} stopped payments`;
      const started = performance.now();
      expect(shown(text, "stop").content).toContain("stopped");
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it("counts characters and bytes apart", () => {
    const text = `${"é ".repeat(300)}needle ${"é ".repeat(300)}`;
    const { content, content_range } = shown(text, "needle");
    expect(Array.from(content)).toHaveLength(300);
    expect(
      Buffer.from(text)
        .subarray(content_range?.start, content_range?.end)
        .toString(),
    ).toBe(content);
  });

  it("opens a message that holds none of the words at its start", () => {
    expect(shown(filler(600), "absent").content_range?.start).toBe(0);
  });
});
