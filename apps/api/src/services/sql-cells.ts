import {
  jsonByteLength,
  sqlLimits,
  truncateUtf8,
  type JsonValue,
} from "@agentcommons/core";

/** The rows of one result as they are sent, and the `[row, column]` of every cut cell. */
interface FittedRows {
  rows: JsonValue[][];
  truncated_cells: [row: number, column: number][];
}
/** How finely the longest cell length is searched for; a smaller step frees too little text to matter. */
const CELL_STEP_BYTES = 64;

interface Cell {
  value: JsonValue;
  /** The text a long cell is cut from: a list or map as JSON, any other value as it prints. */
  text: string;
  bytes: number;
}
function measured(value: JsonValue): Cell {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { value, text, bytes: Buffer.byteLength(text) };
}
/** A comma-separated JSON list that grows one item at a time. */
const listBytes = (item: unknown, first: boolean) =>
  jsonByteLength(item) + (first ? 0 : 1);

/** Cut every cell over `cellBytes`, keeping as many leading rows as fit in `budget`. */
function cutRows(
  source: readonly Cell[][],
  budget: number,
  cellBytes: number,
): FittedRows {
  const fitted: FittedRows = { rows: [], truncated_cells: [] };
  let bytes = 0;
  for (const [index, cells] of source.entries()) {
    const cut: [number, number][] = [];
    const row = cells.map(({ value, text, bytes: length }, column) => {
      if (length <= cellBytes) return value;
      cut.push([index, column]);
      return truncateUtf8(text, cellBytes);
    });
    bytes += listBytes(row, index === 0);
    for (const [position, cell] of cut.entries())
      bytes += listBytes(cell, fitted.truncated_cells.length + position === 0);
    if (bytes > budget) break;
    fitted.rows.push(row);
    fitted.truncated_cells.push(...cut);
  }
  return fitted;
}
/**
 * Fit rows into `budget` bytes of JSON. How many rows are kept is settled first, with cells
 * cut at `sqlLimits.cellBytes`; what those rows leave over then lengthens the cut cells
 * alike, so a single long value may take the whole budget and no row is dropped for one.
 */
export function fitRows(
  rows: readonly JsonValue[][],
  budget: number,
): FittedRows {
  const source = rows.map((row) => row.map(measured));
  let fitted = cutRows(source, budget, sqlLimits.cellBytes);
  if (!fitted.truncated_cells.length) return fitted;
  const kept = source.slice(0, fitted.rows.length);
  // A cut list is sent as JSON text, whose quotes are escaped again, so it can take more
  // room than the whole list. The search below would then never try it whole.
  const whole = cutRows(kept, budget, Infinity);
  if (whole.rows.length === kept.length) return whole;
  let shortest: number = sqlLimits.cellBytes;
  let tooLong = budget;
  while (tooLong - shortest > CELL_STEP_BYTES) {
    const cellBytes = Math.floor((shortest + tooLong) / 2);
    const longer = cutRows(kept, budget, cellBytes);
    if (longer.rows.length === kept.length) {
      fitted = longer;
      shortest = cellBytes;
    } else tooLong = cellBytes;
  }
  return fitted;
}
