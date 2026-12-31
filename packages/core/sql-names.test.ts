import { expect, it } from "vitest";
import {
  describeUnknownColumn,
  describeUnknownFunction,
  guardTraceSql,
  parseTraceSql,
  TraceSqlError,
  UnknownNameError,
} from "./sql.js";

const executed = (sql: string, embeddings = false) => {
  const text = guardTraceSql(sql, embeddings);
  // What runs is a fixed point: vetting it again changes nothing.
  expect(guardTraceSql(text, embeddings), sql).toBe(text);
  return text.replaceAll(/\s+/g, " ");
};
const rejection = (sql: string, embeddings = false): TraceSqlError => {
  try {
    guardTraceSql(sql, embeddings);
  } catch (error) {
    if (error instanceof TraceSqlError) return error;
    throw error;
  }
  throw new Error(`Expected a rejection: ${sql}`);
};

// @req R-SQL-08
it.each([
  [
    "SELECT created_at FROM sessions WHERE created_at > now() ORDER BY created_at DESC",
    "SELECT started_at AS created_at FROM sessions WHERE started_at > now() ORDER BY started_at DESC",
  ],
  [
    "SELECT message_time, m.created_at AS t FROM api_ro.messages m",
    "SELECT timestamp AS message_time, m.timestamp AS t FROM api_ro.messages AS m",
  ],
  [
    "SELECT file_path, operation FROM session_files WHERE file_path LIKE '%.ts'",
    "SELECT path AS file_path, ops AS operation FROM session_files WHERE path LIKE '%.ts'",
  ],
  // Two sources that need their qualifier keep it in the result, as ClickHouse names them.
  [
    "SELECT s.created_at, m.created_at FROM sessions s JOIN messages m ON m.session_id = s.session_id AND m.created_at > s.created_at",
    "SELECT s.started_at AS created_at, m.timestamp AS `m.created_at` FROM sessions AS s INNER JOIN messages AS m ON m.session_id = s.session_id AND m.timestamp > s.started_at",
  ],
  // The alias an expression defines is not the column it reads.
  [
    "SELECT max(created_at) AS created_at FROM sessions",
    "SELECT max(started_at) AS created_at FROM sessions",
  ],
  // Through a subquery, a CTE and `*`.
  [
    "SELECT created_at FROM (SELECT created_at FROM sessions)",
    "SELECT created_at FROM ( SELECT started_at AS created_at FROM sessions )",
  ],
  [
    "WITH x AS (SELECT * FROM sessions) SELECT created_at FROM x",
    "WITH x AS ( SELECT * FROM sessions ) SELECT started_at AS created_at FROM x",
  ],
  // Another source has a column of the real name, so the replacement says whose it is.
  [
    "SELECT message_time FROM messages m JOIN session_observed_commits c ON m.session_id = c.session_id WHERE message_time > now()",
    "SELECT m.timestamp AS message_time FROM messages AS m INNER JOIN session_observed_commits AS c ON m.session_id = c.session_id WHERE m.timestamp > now()",
  ],
  [
    "SELECT seq FROM messages m WHERE EXISTS (SELECT 1 FROM session_observed_commits WHERE timestamp > message_time)",
    "SELECT seq FROM messages AS m WHERE exists(( SELECT 1 FROM session_observed_commits WHERE timestamp > m.timestamp ))",
  ],
  // A name the query gives another expression, or uses bare for either source, is not taken.
  [
    "SELECT s.created_at, toStartOfDay(s.started_at) AS created_at FROM sessions s",
    "SELECT s.started_at AS `s.created_at`, toStartOfDay(s.started_at) AS created_at FROM sessions AS s",
  ],
  [
    "SELECT s.created_at FROM sessions s JOIN messages m ON m.session_id = s.session_id WHERE created_at > now()",
    "SELECT s.started_at AS `s.created_at` FROM sessions AS s INNER JOIN messages AS m ON m.session_id = s.session_id WHERE created_at > now()",
  ],
  [
    "SELECT title FROM sessions s WHERE EXISTS (SELECT 1 FROM sessions x JOIN messages m ON m.session_id = x.session_id WHERE created_at > now())",
    "SELECT title FROM sessions AS s WHERE exists(( SELECT 1 FROM sessions AS x INNER JOIN messages AS m ON m.session_id = x.session_id WHERE created_at > now() ))",
  ],
  // A correlated subquery reads the outer relation by its alias.
  [
    "SELECT title FROM sessions s WHERE EXISTS (SELECT 1 FROM messages WHERE created_at > s.created_at)",
    "SELECT title FROM sessions AS s WHERE exists(( SELECT 1 FROM messages WHERE timestamp > s.started_at ))",
  ],
])("reads a second name as its column: %s", (sql, expected) => {
  expect(executed(sql)).toBe(expected);
});

// @req R-SQL-08
it("asks a file's operation list whether it holds the compared operation", () => {
  const where = (condition: string) =>
    executed(`SELECT count() FROM session_files WHERE ${condition}`).split(
      "WHERE ",
    )[1];
  expect(where("operation = 'edit'")).toBe("has(ops, 'edit')");
  expect(where("'edit' = operation")).toBe("has(ops, 'edit')");
  expect(where("operation IN ('edit')")).toBe("has(ops, 'edit')");
  expect(where("operation IN ('edit', 'write')")).toBe(
    "hasAny(ops, ['edit', 'write'])",
  );
  // "Not read" could mean "never read" or "something besides read", so it is not guessed.
  expect(where("operation != 'read'")).toBe("ops != 'read'");
  // Two lists compared as one operation have no single reading.
  expect(
    rejection(
      "SELECT count() FROM session_files f JOIN session_files g ON f.operation = g.operation",
    ).message,
  ).toContain("Use hasAny(a.ops, b.ops)");
  // The real column keeps its own meaning.
  expect(where("ops = ['edit']")).toBe("ops = ['edit']");
});

// @req R-SQL-08
it("leaves a name alone when a real column, an alias or a parameter already has it", () => {
  for (const sql of [
    "SELECT created_at FROM metrics_redaction",
    "SELECT started_at AS created_at FROM sessions WHERE created_at > now()",
    "SELECT arrayMap((created_at -> created_at + 1), [1]) FROM sessions",
    "SELECT message_time FROM search_messages(q = 'words')",
    // Both views could answer it.
    "SELECT created_at FROM sessions INNER JOIN messages USING (session_id)",
    "SELECT message_time FROM users",
  ])
    expect(executed(sql)).toBe(sql);
});

// @req R-SQL-09
it.each([
  [
    "SELECT last_message_at FROM sessions",
    'sessions has no column "last_message_at". Closest: last_activity_at.',
  ],
  [
    "SELECT s.session_title FROM sessions AS s JOIN messages AS m ON m.session_id = s.session_id",
    'sessions has no column "session_title". Closest: title.',
  ],
  [
    "SELECT created_at FROM sessions s JOIN messages m USING (session_id)",
    'sessions and messages have no column "created_at". Closest: s.started_at, m.timestamp.',
  ],
  [
    "SELECT title FROM sessions s WHERE exists(SELECT 1 FROM messages m WHERE m.session_id = s.sesion_id)",
    'sessions has no column "sesion_id". Closest: session_id.',
  ],
  [
    "WITH recent AS (SELECT title FROM sessions) SELECT titel FROM recent",
    'recent has no column "titel". Closest: title.',
  ],
  [
    "SELECT user_mail FROM (SELECT user_email FROM sessions)",
    'The subquery has no column "user_mail". Closest: user_email.',
  ],
  [
    "SELECT zzz FROM messages",
    "messages has no column \"zzz\". List its columns with SELECT column_name, data_type FROM schema_columns WHERE view_name = 'messages'.",
  ],
  [
    "SELECT zzz FROM search_messages(q='words')",
    'search_messages has no column "zzz". List its columns with SELECT * FROM schema_functions.',
  ],
])("names the unknown column of %s", (sql, message) => {
  guardTraceSql(sql);
  expect(describeUnknownColumn(sql)).toBe(message);
});

// @req R-SQL-09
it("says nothing when it is unsure or the name could be a value", () => {
  for (const sql of [
    'SELECT title FROM sessions WHERE user_email = "someone@example.com"',
    'SELECT title FROM sessions WHERE title = "customer"',
    "SELECT title FROM sessions WHERE title = `customer`",
    "SELECT customer FROM sessions WHERE title = 'customer'",
    `SELECT ${"x".repeat(65)} FROM sessions`,
    // Not a missing column: a qualifier nothing in scope has, or columns not known here.
    "SELECT other.title FROM sessions",
    "WITH RECURSIVE t AS (SELECT 1 AS n UNION ALL SELECT m FROM t) SELECT n FROM t",
    // Every name here exists.
    "SELECT s.*, count() OVER (PARTITION BY s.branch) AS n FROM sessions AS s WHERE s.created_at IS NOT NULL AND n > 1",
    "SELECT title FROM sessions WHERE session_id IN sessions",
    "WITH 5 AS few SELECT arrayMap((x, y) -> x + y + few, [1], [2])",
  ]) {
    guardTraceSql(sql);
    expect(describeUnknownColumn(sql), sql).toBeNull();
  }
});

// @req R-SQL-09
it("never repeats a literal of the failing query", () => {
  const literal = "customer_secret";
  for (const condition of [
    `title = '${literal}'`,
    `title = "${literal}"`,
    `title IN ('${literal}', "${literal}")`,
    `title LIKE '%${literal}%'`,
  ]) {
    const sql = `SELECT nonsense FROM sessions WHERE ${condition}`;
    expect(describeUnknownColumn(sql), sql).toMatch(/no column "nonsense"/);
    expect(describeUnknownColumn(sql), sql).not.toContain(literal);
    for (const bad of [
      sql.replace("sessions", "sesions"),
      sql.replace("nonsense", `nonsense('${literal}')`),
      sql.replace("nonsense", `"${literal}"(1)`),
      sql.replace("sessions", `"${literal}"`),
    ])
      expect(rejection(bad).message, bad).not.toContain(literal);
  }
});

// @req R-SQL-02 @req R-SQL-09
it("names an unknown view or function and its position", () => {
  const view = rejection("SELECT title FROM session");
  expect(view).toBeInstanceOf(UnknownNameError);
  expect(view.message).toBe('There is no view "session". Closest: sessions.');
  expect(view.position).toBe(19);
  expect(rejection("SELECT 1 FROM zzz").message).toBe(
    'There is no view "zzz". List the views with SELECT DISTINCT view_name FROM schema_columns.',
  );
  expect(rejection("SELECT sleep(1)").message).toBe(
    'The function "sleep" is not available. Use the functions listed in the schema browser.',
  );
  expect(rejection("SELECT splitByChars(',', title)").message).toBe(
    'The function "splitByChars" is not available. Closest: splitByChar.',
  );
  // The guard ignores case, ClickHouse mostly does not.
  expect(
    describeUnknownFunction("SELECT count(), splitbychar(',', title)"),
  ).toBe('The function "splitbychar" is not available. Closest: splitByChar.');
  expect(
    describeUnknownFunction("SELECT COUNT(), splitbychar(',', title)"),
  ).toBeNull();
});

// @req R-SQL-02
it("admits the reviewed text functions and refuses their unbounded or reaching relatives", () => {
  for (const call of [
    "extract(content, 'a+')",
    "extractAll(content, 'a+')",
    "extractGroups(content, '(a)(b)')",
    "extractAllGroupsVertical(content, '(a)(b)')",
    "regexpExtract(content, '(a)(b)', 2)",
    "splitByChar(',', content)",
    "splitByString(', ', content)",
    "splitByRegexp('a+', content)",
    "splitByWhitespace(content)",
    "splitByNonAlpha(content)",
    "replaceOne(content, 'a', 'b')",
    "replaceRegexpOne(content, 'a+', 'b')",
    "replaceRegexpAll(content, 'a+', 'b')",
    "countSubstrings(content, 'a')",
    "countSubstringsCaseInsensitive(content, 'a')",
    "countMatches(content, 'a+')",
    "countMatchesCaseInsensitive(content, 'a+')",
    "multiSearchAny(content, ['a', 'b'])",
    "multiSearchAnyCaseInsensitive(content, ['a', 'b'])",
    "arrayStringConcat(splitByChar(',', content), ';')",
    "substringIndex(content, '/', 2)",
    "trimLeft(content)",
    "trimRight(content)",
    "groupArray(10)(content)",
  ])
    expect(
      parseTraceSql(executed(`SELECT ${call} FROM messages`)),
    ).toHaveLength(1);
  for (const call of [
    "multiMatchAny(content, ['a+'])",
    "ngrams(content, 3)",
    "extractKeyValuePairs(content)",
    "format('{}', content)",
    "leftPad(content, 1000000)",
    "groupConcat(content)",
    "sleepEachRow(1)",
    "file('/etc/hostname')",
  ])
    expect(rejection(`SELECT ${call} FROM messages`)).toBeInstanceOf(
      UnknownNameError,
    );
});
