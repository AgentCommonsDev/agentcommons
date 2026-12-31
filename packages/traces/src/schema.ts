/** Canonical ClickHouse storage columns. JSON values use canonical UTF-8 JSON text. */
export const sessionColumns = {
  session_id: "UUID",
  organization_id: "String",
  harness: "LowCardinality(String)",
  harness_session_id: "String",
  harness_version: "Nullable(String)",
  entrypoint: "Nullable(String)",
  user_id: "String",
  ingest_api_key_id: "String",
  installation_id: "UUID",
  cwd: "String",
  repo_root: "Nullable(String)",
  cwd_relative: "Nullable(String)",
  repo_url: "Nullable(String)",
  repo_name: "Nullable(String)",
  branch: "Nullable(String)",
  observed_branches: "Array(String)",
  start_commit: "Nullable(String)",
  end_commit: "Nullable(String)",
  observed_commits: "String",
  observed_diff_stat: "String",
  dirty_file_count: "Nullable(Int32)",
  model: "Nullable(String)",
  models_used: "Array(String)",
  started_at: "DateTime64(6, 'UTC')",
  ended_at: "Nullable(DateTime64(6, 'UTC'))",
  last_activity_at: "DateTime64(6, 'UTC')",
  status: "LowCardinality(String)",
  end_reason: "Nullable(String)",
  title: "Nullable(String)",
  first_prompt: "Nullable(String)",
  parent_session_id: "Nullable(UUID)",
  parent_relation: "Nullable(String)",
  parent_native_ref: "Nullable(String)",
  agent_type: "Nullable(String)",
  message_count: "UInt32",
  // Messages the model wrote (role ASSISTANT). Null on a row projected before the column
  // existed, unless the migration found no such message and wrote 0 (ADR 0109); readers
  // do not judge a null.
  assistant_message_count: "Nullable(UInt32)",
  tool_call_count: "UInt32",
  input_tokens: "Int64",
  output_tokens: "Int64",
  tools_used: "Array(String)",
  // Pull requests the transcript links, as `org/repo#number`, first seen first (ADR 0114).
  pull_requests: "Array(String)",
  // Equal for copies of one session; null when the transcript cannot tell (ADR 0114). Not
  // an `api_ro.sessions` column: search groups copies by it through `session_authors`.
  copy_key: "Nullable(String)",
} as const;
export const messageColumns = {
  message_id: "UUID",
  organization_id: "String",
  session_id: "UUID",
  raw_record_id: "Nullable(UUID)",
  ingest_batch_id: "Nullable(UUID)",
  seq: "UInt32",
  block_index: "UInt32",
  role: "LowCardinality(String)",
  kind: "LowCardinality(String)",
  // Who wrote a USER TEXT message; null elsewhere, and on a row not yet rebuilt (ADR 0114).
  author: "LowCardinality(Nullable(String))",
  content: "String",
  tool_name: "Nullable(String)",
  tool_use_id: "Nullable(String)",
  tool_input: "String",
  model: "Nullable(String)",
  timestamp: "Nullable(DateTime64(6, 'UTC'))",
  received_at: "DateTime64(6, 'UTC')",
  input_tokens: "Nullable(Int64)",
  output_tokens: "Nullable(Int64)",
  agent_id: "Nullable(String)",
  native_id: "Nullable(String)",
  parent_native_id: "Nullable(String)",
  searchable: "Bool",
  search_text: "String",
} as const;
/**
 * Message metadata the search corpus carries so that every search filter except a payload
 * condition (`content`, `tool_input`) is evaluated on the corpus alone (ADR 0098).
 * `message_time` is the message's time, `coalesce(timestamp, received_at)`. It is null only
 * on a row written before these columns existed, until the worker's corpus reconcile copies
 * them from the row's own `messages` revision.
 */
export const messagesCurrentMetadataColumns = {
  message_time: "Nullable(DateTime64(6, 'UTC'))",
  tool_name: "Nullable(String)",
  tool_use_id: "Nullable(String)",
  model: "Nullable(String)",
  author: "LowCardinality(Nullable(String))",
} as const;
/**
 * The published-only search corpus (`messages_current`, ADR 0092): the message fields a
 * search reads, no payload. One row per `(organization_id, session_id, message_id)`, versioned
 * by `revision` with a `deleted` tombstone, so a single `FINAL` scan resolves the latest
 * published content without the cross-revision `latest` GROUP-BY that `messages` needs. Its
 * `search_terms` is the value copied from a `messages` row's materialized column, so the
 * corpus stores no raw searchable text. Written only at publish, so no pending (revision >
 * published) row ever enters it; the row policy fences it by live control.
 */
export const messagesCurrentColumns = {
  organization_id: "String",
  session_id: "UUID",
  message_id: "UUID",
  seq: "UInt32",
  role: "LowCardinality(String)",
  kind: "LowCardinality(String)",
  searchable: "Bool",
  search_terms: "String",
  ...messagesCurrentMetadataColumns,
} as const;
/** Name of the published-only search corpus table and its text index over `search_terms`. */
export const MESSAGES_CURRENT_TABLE = "messages_current";
export const MESSAGES_CURRENT_INDEX = "message_terms";
export const rawColumns = {
  raw_record_id: "UUID",
  organization_id: "String",
  session_id: "UUID",
  ingest_batch_id: "UUID",
  pos: "Int64",
  source_version: "UInt32",
  key: "Nullable(String)",
  record_type: "String",
  payload: "String",
  redaction_context: "String",
  received_at: "DateTime64(6, 'UTC')",
} as const;
export const fileColumns = {
  organization_id: "String",
  session_id: "UUID",
  file_id: "String",
  path: "String",
  ops: "Array(String)",
} as const;
export const auditColumns = {
  audit_id: "UUID",
  organization_id: "String",
  ts: "DateTime64(6, 'UTC')",
  user_id: "Nullable(String)",
  user_email: "Nullable(String)",
  api_key_id: "Nullable(String)",
  installation_id: "Nullable(UUID)",
  auth_method: "String",
  transport: "String",
  action: "String",
  resource_ids: "Array(String)",
  status_code: "UInt16",
  duration_ms: "UInt32",
  detail: "String",
} as const;
/**
 * One API read credited to a session active on the calling installation (ADR 0060). The
 * audit projection writes these; `api_ro.reuse_edges` and its aggregates read them.
 * `target_session_id` is the zero UUID when the call named no session.
 */
export const sessionReadColumns = {
  organization_id: "String",
  session_id: "UUID",
  audit_id: "UUID",
  read_at: "DateTime64(6, 'UTC')",
  action: "LowCardinality(String)",
  target_session_id: "UUID",
  reader_user_id: "Nullable(String)",
  reader_email: "Nullable(String)",
  reader_harness: "LowCardinality(String)",
} as const;
export const chunkColumns = {
  organization_id: "String",
  session_id: "UUID",
  chunk_id: "UUID",
  message_id: "UUID",
  ordinal: "UInt32",
  content: "String",
  content_hash: "String",
  token_count: "UInt32",
  model: "String",
  embedding: "Array(Float32)",
} as const;
export const sessionEmbeddingColumns = {
  organization_id: "String",
  session_id: "UUID",
  model: "String",
  token_count: "UInt32",
  updated_at: "DateTime64(6, 'UTC')",
  embedding: "Array(Float32)",
} as const;
export const receiptColumns = {
  organization_id: "String",
  session_id: "UUID",
  receipt_id: "UUID",
  installation_id: "UUID",
  api_key_id: "String",
  user_id: "String",
  source_pos: "Int64",
  sent_at: "DateTime64(6,'UTC')",
  received_at: "DateTime64(6,'UTC')",
  behavior: "String",
  native_event: "String",
  start_resume: "Bool",
  lifecycle_applied: "Bool",
  accepted_count: "UInt32",
  duplicate_count: "UInt32",
  record_count: "UInt32",
  byte_count: "Int64",
  redaction_count: "UInt32",
  duration_ms: "UInt32",
} as const;
export const receiptRedactionColumns = {
  organization_id: "String",
  session_id: "UUID",
  redaction_id: "String",
  receipt_id: "UUID",
  policy_id: "UUID",
  count: "UInt32",
} as const;
/** Vector width of every stored embedding; the provider, the HNSW index and the row validators share it. */
export const EMBEDDING_DIMENSIONS = 1024;
/** Byte budget of one native page: read pages and insert batches both stay under it. */
export const TRACE_PAGE_BYTES = 8 * 1024 * 1024;

export interface TraceTableDefinition<
  Columns extends Record<string, string> = Record<string, string>,
> {
  readonly columns: Columns;
  /** Column that identifies a row within its session; the highest revision per identity is current. */
  readonly identity: keyof Columns & string;
  /** Declared ClickHouse type of `identity`; keyset cursors over it carry the same type so comparison and ORDER BY agree. */
  readonly identityType: string;
  /** Vector tables publish per embedding epoch and need the embeddings entitlement to read. */
  readonly vector: boolean;
  /** ReplacingMergeTree sorting key: the identity within a session, then generation and revision. */
  readonly keys: readonly string[];
}
function table<Columns extends Record<string, string>>(
  columns: Columns,
  identity: keyof Columns & string,
  options: { vector?: boolean } = {},
): TraceTableDefinition<Columns> {
  const identityType = columns[identity];
  if (identityType === undefined)
    throw new Error(`Unknown identity column ${identity}.`);
  return {
    columns,
    identity,
    identityType,
    vector: options.vector ?? false,
    keys: [
      ...new Set([
        "organization_id",
        "session_id",
        identity,
        "generation",
        "revision",
      ]),
    ],
  };
}
export const traceTables = {
  ingest_receipts: table(receiptColumns, "receipt_id"),
  receipt_redactions: table(receiptRedactionColumns, "redaction_id"),
  sessions: table(sessionColumns, "session_id"),
  messages: table(messageColumns, "message_id"),
  raw_records: table(rawColumns, "raw_record_id"),
  session_files: table(fileColumns, "file_id"),
  message_chunks: table(chunkColumns, "chunk_id", { vector: true }),
  session_embeddings: table(sessionEmbeddingColumns, "session_id", {
    vector: true,
  }),
};
export type TraceTable = keyof typeof traceTables;
