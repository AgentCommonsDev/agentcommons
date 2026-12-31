import type { TraceReadClient } from "@agentcommons/traces";
import { messageContent } from "@agentcommons/core/format";
import { traceJson } from "./read-model.js";

/** Raw payload bytes one batch may pull from ClickHouse, under the reader's 32 MB result cap. */
const RAW_BATCH_BYTES = 8 * 1024 * 1024;
/**
 * Keep payload transfers bounded; one oversized row still makes forward progress. `weigh`
 * says what a row costs against `byteBudget`: its whole payload by default, or the slice
 * a page will actually carry, so a page of bounded previews reads every row it needs at
 * once while the raw bytes fetched stay under `RAW_BATCH_BYTES`.
 */
export function* messagePayloadBatches<Row extends Record<string, unknown>>(
  metadata: readonly Row[],
  byteBudget: number,
  weigh: (row: Row) => number = (row) => Number(row.payload_bytes),
): Generator<Row[], void> {
  let batch: Row[] = [];
  let weight = 0;
  let raw = 0;
  for (const row of new Map(
    metadata.map((value) => [value.message_id, value]),
  ).values()) {
    const size = Number(row.payload_bytes);
    const cost = weigh(row);
    if (
      batch.length &&
      (weight + cost > byteBudget || raw + size > RAW_BATCH_BYTES)
    ) {
      yield batch;
      batch = [];
      weight = 0;
      raw = 0;
    }
    batch.push(row);
    weight += cost;
    raw += size;
  }
  if (batch.length) yield batch;
}

export async function readMessagePayloads(
  client: TraceReadClient,
  metadata: readonly Record<string, unknown>[],
) {
  if (!metadata.length) return [];
  const result = await client.query(
    "SELECT message_id,content,tool_input FROM api_ro.message_payloads(session_ids={sessions:Array(UUID)},message_ids={ids:Array(UUID)})",
    {
      sessions: [...new Set(metadata.map((row) => String(row.session_id)))],
      ids: metadata.map((row) => String(row.message_id)),
    },
  );
  if (result.rows.length !== metadata.length)
    throw new Error("The published message payload is unavailable.");
  return result.rows;
}

/** The first characters of a message's text, and how many characters the whole text has. */
interface MessagePreview {
  content: string;
  length: number;
}
/**
 * The start of each message's text, by message id. The store cuts the payloads, so
 * `characters` bounds what is transferred whatever the messages hold.
 */
export async function readMessagePreviews(
  client: TraceReadClient,
  sessionId: string,
  messageIds: readonly string[],
  characters: number,
): Promise<Map<string, MessagePreview>> {
  if (!messageIds.length) return new Map();
  const result = await client.query(
    "SELECT * FROM api_ro.message_previews(session_ids={sessions:Array(UUID)},message_ids={ids:Array(UUID)},characters={characters:UInt32})",
    { sessions: [sessionId], ids: [...messageIds], characters },
  );
  if (result.rows.length !== messageIds.length)
    throw new Error("The published message payload is unavailable.");
  return new Map(
    result.rows.map((row) => {
      // The input of a TOOL_USE follows its content, as in `messageText`.
      const input =
        row.kind === "TOOL_USE" && row.tool_input !== "null"
          ? `\n${String(row.tool_input)}`
          : "";
      return [
        String(row.message_id),
        {
          content: firstCharacters(
            `${String(row.content)}${Number(row.content_length) > characters ? "" : input}`,
            characters,
          ),
          length:
            Number(row.content_length) +
            (input ? 1 + Number(row.tool_input_length) : 0),
        },
      ];
    }),
  );
}
/** The start of a text, counted in characters as ClickHouse counts them, never splitting one. */
function firstCharacters(text: string, characters: number): string {
  // No prefix of `characters` characters is longer than twice as many UTF-16 units.
  return Array.from(text.slice(0, characters * 2))
    .slice(0, characters)
    .join("");
}
export const characterCount = (text: string): number => Array.from(text).length;

/** The text a reader sees for one message row: its content, plus the tool input of a TOOL_USE. */
export function messageText(row: Record<string, unknown>): string {
  return messageContent(
    String(row.content),
    String(row.kind),
    row.tool_input === undefined ? undefined : traceJson(row.tool_input),
  );
}
