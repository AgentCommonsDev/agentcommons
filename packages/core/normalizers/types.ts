import type { z } from "zod";
import type { RedactionStructure } from "../redaction/structure.js";
import type { redactionContextSchema } from "../redaction/tool-results.js";
import type {
  Harness,
  JsonValue,
  MessageAuthor,
  MessageKind,
  MessageRole,
  NormalizerContext,
  ParentRelation,
} from "../schemas/common.js";
export type {
  Harness,
  JsonValue,
  MessageAuthor,
  NormalizerContext,
  ParentRelation,
} from "../schemas/common.js";
export interface SourceRecord {
  id: string;
  pos: bigint;
  key: string | null;
  sourceVersion: number;
  payload: Record<string, unknown>;
  receivedAt: Date;
  redactionContext?: z.infer<typeof redactionContextSchema>;
}
export interface NormalizedMessage {
  rawRecordId: string;
  blockIndex: number;
  role: MessageRole;
  kind: MessageKind;
  /**
   * Who wrote a USER TEXT message; null for every other message. An adapter sets it where
   * the record itself says so, and the shared pass labels the rest (ADR 0114).
   */
  author: MessageAuthor | null;
  content: string;
  toolName: string | null;
  toolUseId: string | null;
  toolInput: JsonValue;
  model: string | null;
  timestamp: Date | null;
  inputTokens: bigint | null;
  outputTokens: bigint | null;
  agentId: string | null;
  nativeId: string | null;
  parentId: string | null;
  files?: { path: string; ops: string[] }[];
}
export interface SessionDelta {
  harnessSessionId?: string;
  harnessVersion?: string;
  entrypoint?: string;
  cwd?: string;
  branch?: string;
  /** Every distinct branch the transcript records, in first-seen order; the last is `branch`. */
  branchesObserved?: string[];
  repoUrl?: string;
  startCommit?: string;
  model?: string;
  modelsUsed?: string[];
  title?: string;
  /** Every distinct pull request the transcript names, as `org/repo#number`, first seen first. */
  pullRequests?: string[];
  firstPrompt?: string;
  startedAt?: Date;
  /**
   * The times that open the transcript, which a copy of the session keeps and another
   * session does not share; absent when the transcript states too few to tell (ADR 0114).
   */
  openingTimes?: Date[];
  agentType?: string;
}
/**
 * A parent the transcript itself names. `SPAWNED` is a session another session launched as
 * its own process, as the child's transcript records it.
 */
export interface NativeLink {
  relation: ParentRelation;
  parentNativeRef: string;
}
/** A parent transcript's record of the tool call that started one child session. */
export interface NativeSpawn {
  /** The spawning call's native tool-use id, as the parent's `TOOL_USE` message records it. */
  toolUseId: string;
  /** The child's native session reference in the form the child's own upload uses. */
  childNativeRef: string;
}
export interface ResultSource {
  toolUseId: string | null;
  locations: { path: (string | number)[]; replacement: JsonValue }[];
}
export interface Normalizer {
  harness: Harness;
  redactionStructure: RedactionStructure;
  nativeIdentities(
    record: SourceRecord,
  ): { id: string; path: (string | number)[] }[];
  /**
   * Messages and the session delta from one ordering and projection pass over the records.
   * `parentRelation` is how the session relates to a parent the transcript does not name.
   */
  normalize(
    records: readonly SourceRecord[],
    context?: NormalizerContext,
    parentRelation?: ParentRelation | null,
  ): { messages: NormalizedMessage[]; delta: SessionDelta };
  toMessages(
    records: readonly SourceRecord[],
    context?: NormalizerContext,
  ): NormalizedMessage[];
  sessionDelta(
    records: readonly SourceRecord[],
    context?: NormalizerContext,
  ): SessionDelta;
  links(records: readonly SourceRecord[]): NativeLink[];
  /** Child sessions this transcript started, keyed by the spawning tool call (§5.5). */
  spawns(records: readonly SourceRecord[]): NativeSpawn[];
  toolUses(records: readonly SourceRecord[]): NormalizedMessage[];
  toolResults(record: SourceRecord): ResultSource[];
  toolIdentities(
    record: SourceRecord,
  ): { id: string; path: (string | number)[] }[];
}
