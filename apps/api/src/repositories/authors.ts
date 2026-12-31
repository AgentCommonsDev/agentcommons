import {
  authorOfText,
  guessAuthor,
  parentRelationSchema,
  type CallerContext,
  type MessageAuthor,
  type ParentRelation,
} from "@agentcommons/core";
import { Prisma } from "@agentcommons/db";
import type { TraceReadClient } from "@agentcommons/traces";
import { z } from "zod";
import { wireValue } from "../services/read-budget.js";
import { readMessagePreviews } from "./message-payload.js";

/** A user turn whose author the projection has not recorded. */
export const unjudgedTurnSchema = z.object({
  message_id: z.uuid(),
  session_id: z.uuid(),
  seq: z.coerce.number().int().nonnegative(),
});
export type UnjudgedTurn = z.infer<typeof unjudgedTurnSchema>;
/** How a session's parent started it, by session id; null for one without a parent. */
type ParentRelations = ReadonlyMap<string, ParentRelation | null>;

/** How much of a turn says who wrote it: harness blocks open a turn, so they come first. */
const OPENING_CHARACTERS = 8192;
/** How many opening user turns are searched for a spawned session's first prompt. */
const OPENING_TURNS = 20;
/** Turns one statement reads the start of, inside the reader's 32 MB result limit. */
const TURNS_PER_READ = 500;

async function openingTexts(
  client: TraceReadClient,
  turns: readonly UnjudgedTurn[],
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (let start = 0; start < turns.length; start += TURNS_PER_READ) {
    const previews = await readMessagePreviews(
      client,
      turns.slice(start, start + TURNS_PER_READ),
      OPENING_CHARACTERS,
    );
    for (const [id, preview] of previews) texts.set(id, preview.content);
  }
  return texts;
}
/** A user turn and the record it came from; one record can hold a prompt in several turns. */
const openingTurnSchema = unjudgedTurnSchema.extend({
  raw_record_id: z.uuid().nullable(),
});
type OpeningTurn = z.infer<typeof openingTurnSchema>;
/** The first user turns of each session, in seq order. */
async function openingTurns(
  client: TraceReadClient,
  sessions: readonly string[],
): Promise<OpeningTurn[]> {
  if (!sessions.length) return [];
  const { rows } = await client.query(
    `SELECT message_id,session_id,seq,raw_record_id FROM api_ro.message_metadata WHERE session_id IN {ids:Array(UUID)} AND role='USER' AND kind='TEXT' ORDER BY session_id,seq LIMIT ${String(OPENING_TURNS)} BY session_id`,
    { ids: [...sessions] },
  );
  return rows.map((row) => openingTurnSchema.parse(wireValue(row)));
}
/**
 * Who wrote user turns no author is recorded for, by how their text starts (ADR 0114). In a
 * session another one spawned, the first record that reads as a person's is the agent's
 * prompt and nothing in its text says so, so those sessions' opening turns are read too. A
 * turn the caller can no longer read has no entry.
 */
export async function guessedAuthors(
  client: TraceReadClient,
  turns: readonly UnjudgedTurn[],
  relations: ParentRelations,
): Promise<Map<string, MessageAuthor>> {
  const spawned = new Set(
    turns
      .map((turn) => turn.session_id)
      .filter((id) => relations.get(id) === "SPAWNED"),
  );
  const opening = await openingTurns(client, [...spawned]);
  const texts = await openingTexts(client, [
    ...new Map(
      [...turns, ...opening].map((turn) => [turn.message_id, turn]),
    ).values(),
  ]);
  /** The record of each spawned session's first prompt, and the turns it holds. */
  const recordOf = (turn: OpeningTurn) => turn.raw_record_id ?? turn.message_id;
  const firstRecords = new Map<string, string>();
  const firstPrompts = new Set<string>();
  for (const turn of opening)
    if (
      !firstRecords.has(turn.session_id) &&
      authorOfText(texts.get(turn.message_id) ?? "") === "PERSON"
    )
      firstRecords.set(turn.session_id, recordOf(turn));
  for (const turn of opening)
    if (firstRecords.get(turn.session_id) === recordOf(turn))
      firstPrompts.add(turn.message_id);
  return new Map(
    turns.flatMap((turn) => {
      const text = texts.get(turn.message_id);
      if (text === undefined) return [];
      const author = guessAuthor(text, {
        parentRelation: relations.get(turn.session_id) ?? null,
        first: firstPrompts.has(turn.message_id),
      });
      return [[turn.message_id, author] as const];
    }),
  );
}
const relationRowsSchema = z.array(
  z.object({ id: z.uuid(), parent_relation: parentRelationSchema.nullable() }),
);
/** The same guess for turns of any sessions, whose relations are read from control. */
export async function guessedAuthorsAcross(
  client: TraceReadClient,
  caller: CallerContext,
  turns: readonly UnjudgedTurn[],
): Promise<Map<string, MessageAuthor>> {
  if (!turns.length) return new Map();
  const ids = [...new Set(turns.map((turn) => turn.session_id))];
  const relations = relationRowsSchema.parse(
    await client.control.$queryRaw`
      SELECT s.id,s.parent_relation::text AS parent_relation FROM public.trace_session_control s
      WHERE s.organization_id=${caller.organizationId} AND s.id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`,
  );
  return guessedAuthors(
    client,
    turns,
    new Map(relations.map((row) => [row.id, row.parent_relation])),
  );
}
