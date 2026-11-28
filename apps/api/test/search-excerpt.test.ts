import { describe, expect, it } from "vitest";
import { firstMatch } from "../src/services/search.js";

// @req R-SRCH-23
describe("search excerpt anchor", () => {
  it("finds the first query word as written", () => {
    expect(
      firstMatch("x".repeat(500) + " payments retry", "retry payments"),
    ).toBe(501);
  });

  it("falls back to an identifier's parts when the content never holds it whole", () => {
    // The text index matched `file` and `prefix` separately; the excerpt must land on them.
    const content = `${"x".repeat(800)} the file path, then a prefix`;
    expect(firstMatch(content, "file_prefix")).toBe(content.indexOf("file"));
  });

  it("prefers the identifier whole over an earlier part of it", () => {
    const content = `${"x".repeat(100)} file ${"y".repeat(100)} file_prefix`;
    expect(firstMatch(content, "file_prefix")).toBe(
      content.indexOf("file_prefix"),
    );
  });

  it("ignores the `or` connective and reports no anchor when nothing occurs", () => {
    expect(firstMatch("or nothing here", "or absent")).toBeUndefined();
  });
});
