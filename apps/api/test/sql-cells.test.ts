import { jsonByteLength, sqlLimits, type JsonValue } from "@agentcommons/core";
import { describe, expect, it } from "vitest";
import { fitRows } from "../src/services/sql-cells.js";

const BUDGET = sqlLimits.responseBytes;
const used = (fitted: ReturnType<typeof fitRows>) =>
  jsonByteLength(fitted.rows) + jsonByteLength(fitted.truncated_cells) - 4;
const text = (value: JsonValue | undefined) => {
  if (typeof value !== "string") throw new Error("Expected a text cell.");
  return Buffer.byteLength(value);
};

// @req R-SQL-03
describe("sharing the response budget between cells", () => {
  it("returns long cells whole when the rows leave room", () => {
    const rows = [
      ["a".repeat(50_000), 1],
      ["b".repeat(90_000), null],
    ];
    expect(fitRows(rows, BUDGET)).toEqual({ rows, truncated_cells: [] });
  });
  it("gives one cell the whole budget and lists it as cut", () => {
    const fitted = fitRows([["é\n".repeat(400_000)]], BUDGET);
    expect(fitted.truncated_cells).toEqual([[0, 0]]);
    expect(used(fitted)).toBeLessThanOrEqual(BUDGET);
    expect(used(fitted)).toBeGreaterThan(BUDGET - 200);
  });
  it("lengthens cut cells alike and leaves short ones whole", () => {
    const fitted = fitRows(
      [
        ["short", "x".repeat(300_000)],
        ["y".repeat(20_000), "z".repeat(300_000)],
      ],
      BUDGET,
    );
    expect(fitted.truncated_cells).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(fitted.rows[0]?.[0]).toBe("short");
    expect(text(fitted.rows[1]?.[0])).toBe(20_000);
    expect(text(fitted.rows[0]?.[1])).toBe(text(fitted.rows[1]?.[1]));
    expect(text(fitted.rows[0]?.[1])).toBeGreaterThan(115_000);
    expect(used(fitted)).toBeLessThanOrEqual(BUDGET);
  });
  it("keeps every row a 2 KB cell limit keeps", () => {
    // 100 rows of 2 KB cells fit; with their full 10 KB they would not.
    const hundred = fitRows(
      Array.from({ length: 100 }, () => ["x".repeat(10_000)]),
      BUDGET,
    );
    expect(hundred.rows).toHaveLength(100);
    expect(hundred.truncated_cells).toHaveLength(100);
    expect(text(hundred.rows[99]?.[0])).toBeGreaterThan(sqlLimits.cellBytes);
    // Every row's cell takes 2 KB, two quotes, two brackets and a comma, plus its listing.
    const many = fitRows(
      Array.from({ length: 500 }, () => ["x".repeat(10_000)]),
      BUDGET,
    );
    expect(many.rows).toHaveLength(127);
    expect(text(many.rows[0]?.[0])).toBeGreaterThanOrEqual(sqlLimits.cellBytes);
    expect(used(many)).toBeLessThanOrEqual(BUDGET);
  });
  it("returns a list whole that would take more room cut, as text", () => {
    const rows = [[['"'.repeat(100_000)]]];
    expect(fitRows(rows, BUDGET)).toEqual({ rows, truncated_cells: [] });
  });
  it("cuts a long list as JSON text and returns one that fits as a list", () => {
    const list = Array.from({ length: 1_000 }, () => "word");
    expect(fitRows([[list]], BUDGET).rows).toEqual([[list]]);
    const cut = fitRows([[list]], 3_000);
    expect(cut.truncated_cells).toEqual([[0, 0]]);
    expect(cut.rows[0]?.[0]).toMatch(/^\["word","word"/);
  });
});
