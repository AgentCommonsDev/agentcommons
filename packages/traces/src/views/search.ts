import { sqlIdentifier, sqlString } from "../client.js";
import {
  MESSAGES_CURRENT_TABLE,
  messagesCurrentMetadataColumns,
} from "../schema.js";
import { traceScopeSql, traceView, type TraceViewDefinition } from "./base.js";

/**
 * English inflection rules applied in order to every lowercase token, identically on the
 * indexed and the query side. They cover number, tense and aspect (plural `-s`/`-es`/`-ies`,
 * `-ed`/`-ing` with a doubled consonant, consonant + `-y`, a final `-e`) with standard string
 * functions only, so the same DDL runs on every ClickHouse deployment: `stem()` is an
 * experimental function and ClickHouse Cloud locks `allow_experimental_nlp_functions` off.
 * Every pattern is anchored on ASCII letters, so identifiers with digits or non-ASCII text
 * stay literal. ADR 0056 records the measurement behind this table.
 */
const englishInflectionRules: ReadonlyArray<
  readonly [pattern: string, replacement: string]
> = [
  ["^([a-z]{2,})sses$", "\\1ss"],
  ["^([a-z]{2,})ies$", "\\1i"],
  ["^([a-z]{2,}[a-rt-z])s$", "\\1"],
  ["^([a-z]+)eed$", "\\1ee"],
  [
    "^([a-z]*[aeiou][a-z]*)(?:(b)b|(g)g|(m)m|(n)n|(p)p|(r)r|(t)t)(?:ing|ed)$",
    "\\1\\2\\3\\4\\5\\6\\7\\8",
  ],
  ["^([a-z]*[aeiou][a-z]*)(?:ing|ed)$", "\\1"],
  ["^([a-z]*[b-df-hj-np-tv-z])y$", "\\1i"],
  ["^([a-z]+[a-df-z])e$", "\\1"],
];

/** The per-token normalization as one nested standard-function expression. */
function normalizeTokenSql(token: string): string {
  return englishInflectionRules.reduce<string>(
    (expression, [pattern, replacement]) =>
      `replaceRegexpOne(${expression},${sqlString(pattern)},${sqlString(replacement)})`,
    token,
  );
}

/** What ClickHouse's `tokens()` splits text into: runs of ASCII letters, digits and non-ASCII. */
const SEARCH_TOKEN = /[A-Za-z0-9\u0080-\uffff]+/g;
/**
 * The rules for JavaScript. Its engine backtracks, so "letters, a vowel, letters" costs the
 * square of a long word's length, where ClickHouse's RE2 is linear. "Consonants, the first
 * vowel, letters" matches the same words with the same groups and splits a word one way.
 */
const inflectionPatterns = englishInflectionRules.map(
  ([pattern, replacement]) =>
    [
      new RegExp(pattern.replace("[a-z]*[aeiou]", "[b-df-hj-np-tv-z]*[aeiou]")),
      replacement.replaceAll("\\", "$"),
    ] as const,
);
/**
 * The tokens of a text as the index holds them, each with its place in the text, so an
 * excerpt finds the words that matched and not only the words as the query spelled them.
 */
export function* searchTokens(
  text: string,
): Generator<{ term: string; start: number; end: number }, void> {
  const terms = new Map<string, string>();
  for (const match of text.matchAll(SEARCH_TOKEN)) {
    const [token] = match;
    let term = terms.get(token);
    if (term === undefined) {
      term = inflectionPatterns.reduce(
        (value, [pattern, replacement]) => value.replace(pattern, replacement),
        token.toLowerCase(),
      );
      terms.set(token, term);
    }
    yield { term, start: match.index, end: match.index + token.length };
  }
}

/** Lowercase tokens with their inflections normalized, joined for the text index. */
export function searchTermsSql(expression: string): string {
  return `arrayStringConcat(arrayMap(token -> ${normalizeTokenSql("token")},tokens(lowerUTF8(${expression}))),' ')`;
}

export function searchViews(database: string): TraceViewDefinition[] {
  const db = sqlIdentifier(database);
  // Search reads the published-only corpus `messages_current` (ADR 0092), not `messages`.
  // The corpus holds one row per message keyed by `(organization_id, session_id, message_id)`
  // and versioned by `revision`, so a single `FINAL` scan resolves the latest published
  // content and drops tombstones — no cross-revision `latest` GROUP-BY, no generation fan-out.
  // Its row policy fences organization, publication, visibility and purge from live control.
  const corpus = `${db}.${sqlIdentifier(MESSAGES_CURRENT_TABLE)}`;
  // The normalized tokens of every row are the stored `search_terms` column (copied at publish
  // from the `messages` row's materialized column, computed once at write time by the shared
  // expression), so a search costs one tokenization per row, never the inflection regexes.
  const terms = "search_terms";
  // The scalar subquery makes the normalized needle a native constant for the text index;
  // assumeNotNull strips the Nullable wrapper every release gives scalar subqueries, which
  // tokens() rejects on ClickHouse 26.2 (ClickHouse Cloud) and tolerates on 26.8.
  const query = `assumeNotNull((SELECT ${searchTermsSql("{q:String}")}))`;
  // A message's lexical rank: its role weight times how many of its tokens the query names,
  // damped by the message length so a long message does not outrank a focused one. Shared by
  // both matchers so the two views rank a hit identically.
  const rank = `multiIf(role='USER',1.0,kind='TEXT',0.4,kind='TOOL_USE',0.2,0.1)
        * arrayCount(token -> has(tokens(${query}),token),tokens(${terms}))
        / (1 + log(1 + length(tokens(${terms}))))`;
  // The live messages that `match` the query, each with `value`, which reads their terms
  // (ADR 0120). `FINAL` reads every row whose key lies between those of a part it must merge,
  // so a few rewritten sessions make it read the whole corpus, and the terms are most of the
  // corpus. The left side therefore resolves the live revision without the terms, which the
  // text index answers alone, and the right side reads the terms of the matching rows as
  // stored. ANY keeps one of the equal copies a republished revision leaves until a merge.
  const matching = (match: string, value: string, columns: string) =>
    `SELECT ${columns},value FROM (
        SELECT ${columns},revision FROM ${corpus} FINAL WHERE ${match}
      ) live ANY INNER JOIN (
        SELECT session_id,message_id,revision,${value} AS value FROM ${corpus} WHERE ${match}
      ) stored USING (session_id,message_id,revision)`;
  const matches = (test: string) =>
    `organization_id=${traceScopeSql.organization} AND searchable AND NOT deleted AND notEmpty(tokens(${query})) AND ${test}(${terms},${query})`;
  // The session-level matcher; `asOf` bounds the messages that let a session match.
  const sessionMatcher = (asOf: string) =>
    `SELECT session_id,seq,value AS rank,${metadata}
      FROM (${matching(matches("hasAnyTokens"), rank, `session_id,seq,${metadata}`)})
      WHERE session_id IN (
        SELECT session_id FROM (${matching(
          `${matches("hasAnyTokens")}${asOf}`,
          `arrayDistinct(arrayFilter(token -> has(tokens(${query}),token),tokens(${terms})))`,
          "session_id,message_id",
        )})
        GROUP BY session_id
        HAVING length(groupUniqArrayArray(value)) = length(arrayDistinct(tokens(${query})))
      )`;
  // Every corpus relation returns the message identity and each field a search filter tests,
  // so a search is filtered and ranked on the corpus alone (ADR 0098).
  const metadata = `message_id,role,kind,${Object.keys(messagesCurrentMetadataColumns).join(",")}`;
  // Match through the text index over the corpus. `FINAL` resolves the latest published
  // revision of each message intrinsically (revision is the ReplacingMergeTree version and
  // is not in the sort key), so a previous edit that still contains the query cannot
  // resurrect. The organization predicate narrows the scan to the caller's primary-key
  // range; the row policy fences everything else.
  return [
    traceView(
      "search_messages",
      `SELECT session_id,seq,value AS rank,${metadata}
      FROM (${matching(matches("hasAllTokens"), rank, `session_id,seq,${metadata}`)})`,
    ),
    // Every live corpus message with no text predicate: the candidates of a search without a
    // query, the embedding path's searchable eligibility and the message side of
    // session-list filters. Not in the SQL catalog.
    traceView(
      "search_corpus",
      `SELECT session_id,seq,searchable,${metadata}
      FROM ${corpus} FINAL
      WHERE organization_id=${traceScopeSql.organization} AND NOT deleted`,
    ),
    // The relaxation fallback (ADR 0081): a session matches when its messages together carry
    // every query token, not one message alone, so a natural-language query whose words are
    // spread across a session still finds it. The service runs this only when the strict
    // matcher above returns nothing, so a search that already works is untouched. Every
    // message carrying at least one query token is returned and ranked like a strict hit, so
    // the block assembly, per-session cap and highlighting are identical.
    // The session's distinct matched tokens are kept per session, not per message, so the
    // check holds memory proportional to sessions however many messages carry a token. They
    // are compared with the query's distinct tokens: "retry retries" stems to one token twice,
    // and a raw count could never be met.
    // The message's tokens are filtered by the query's, never the reverse: a lambda copies what it
    // captures once per element, which for long messages met the reader's memory limit.
    traceView("search_messages_session", sessionMatcher("")),
    // The same as it was at `as_of`, for the later pages of a search (ADR 0119): a session
    // that gained its missing word since the first page must not join the result.
    traceView(
      "search_messages_session_as_of",
      sessionMatcher(
        " AND (message_time IS NULL OR message_time<={as_of:DateTime64(6,'UTC')})",
      ),
    ),
    traceView(
      "similar_sessions",
      `SELECT candidate.session_id,cosineDistance(candidate.embedding,source.embedding) AS distance
      FROM api_ro.session_embeddings candidate
      CROSS JOIN (SELECT embedding FROM api_ro.session_embeddings WHERE session_id={source:UUID}) source
      WHERE candidate.session_id!={source:UUID}
      ORDER BY distance,session_id LIMIT {max_rows:UInt32}`,
      "vector",
    ),
  ];
}
