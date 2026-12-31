import { format, parse, ParseError, type Statement } from "@clickhouse/parser";
import { closestNames } from "./closest-names.js";
import {
  applySecondNames,
  closestSentence,
  isRepeatable,
  unknownColumnMessage,
} from "./sql-names.js";
import { utf8ByteLength } from "./schemas/common.js";
import { sqlLimits } from "./schemas/sql.js";
export {
  parse as parseTraceSql,
  ParseError as TraceSqlParseError,
} from "@clickhouse/parser";
export { traceFunctionColumns } from "./sql-names.js";

export const traceViews = [
  "sessions",
  "messages",
  "session_files",
  "session_observed_commits",
  "session_observed_branches",
  "session_tools",
  "users",
  "installations",
  "repos",
  "schema_columns",
  "schema_functions",
  "reuse_edges",
  "session_reuse",
  "member_impact",
  "metrics_active_windows",
  "metrics_reads",
  "metrics_reuse_sessions",
  "metrics_search_sessions",
  "metrics_reuse_weekly",
  "metrics_reuse_outcomes",
  "metrics_health",
  "metrics_capture",
  "metrics_activity",
  "metrics_redaction",
  "metrics_members",
  "metrics_usage",
  "metrics_mcp_calls",
  "metrics_dashboard",
  "metrics_outcomes",
  "metrics_own_zero_results",
] as const;
/** Vector views that exist for every caller but are visible only with embeddings enabled. */
export const traceEmbeddingViews = [
  "message_chunks",
  "session_embeddings",
] as const;
/** Vector distance functions the guard admits only with embeddings enabled. */
export const traceVectorFunctions = ["cosineDistance", "L2Distance"] as const;
const vectorFunctions = new Set<string>(
  traceVectorFunctions.map((name) => name.toLowerCase()),
);
/** The guard's rejection when a query needs embeddings the caller does not have; adapters add who can change that. */
export const embeddingsRequiredMessage = (capability: string) =>
  `${capability} needs embeddings, which are not enabled for this organization. Use search_messages(q='words') for keyword search.`;
export {
  traceViewCatalog,
  traceColumnDescriptions,
  sessionReadAggregateColumns,
  type TraceViewName,
  type TraceViewDescription,
} from "./schema-catalog.js";

/** Lists one view's columns: the query invalid-query errors and the `sql` description name (ADR 0108). */
export const columnsQuery = (view: string) =>
  `SELECT column_name, data_type FROM schema_columns WHERE view_name = '${view}'`;

/**
 * Reviewed scalar/aggregate functions; never table, network or file functions, nor one whose
 * memory or time the reader's limits do not bound (ADR 0116).
 */
export const traceSqlFunctions = [
  "count",
  "countDistinct",
  "countIf",
  "sum",
  "sumIf",
  "min",
  "minIf",
  "max",
  "maxIf",
  "avg",
  "avgIf",
  "uniq",
  "uniqExact",
  "uniqIf",
  "uniqExactIf",
  "argMax",
  "argMin",
  "any",
  "anyLast",
  "groupArray",
  "groupUniqArray",
  "quantile",
  "quantileExact",
  "quantileExactIf",
  "median",
  "medianExact",
  "stddevPop",
  "stddevSamp",
  "coalesce",
  "ifNull",
  "nullIf",
  "if",
  "multiIf",
  "isNull",
  "isNotNull",
  "assumeNotNull",
  "lower",
  "lowerUTF8",
  "upper",
  "upperUTF8",
  "length",
  "lengthUTF8",
  "empty",
  "notEmpty",
  "substring",
  "substringUTF8",
  "left",
  "right",
  "concat",
  "substringIndex",
  "replaceAll",
  "replaceOne",
  "replaceRegexpAll",
  "replaceRegexpOne",
  "extract",
  "extractAll",
  "extractGroups",
  "extractAllGroupsVertical",
  "regexpExtract",
  "splitByChar",
  "splitByString",
  "splitByRegexp",
  "splitByWhitespace",
  "splitByNonAlpha",
  "arrayStringConcat",
  "repeat",
  "trim",
  "trimBoth",
  "trimLeft",
  "trimRight",
  "startsWith",
  "endsWith",
  "position",
  "positionCaseInsensitive",
  "positionCaseInsensitiveUTF8",
  "countSubstrings",
  "countSubstringsCaseInsensitive",
  "countMatches",
  "countMatchesCaseInsensitive",
  "multiSearchAny",
  "multiSearchAnyCaseInsensitive",
  "match",
  "hasToken",
  "hasTokenCaseInsensitive",
  "hasAllTokens",
  "hasAnyTokens",
  "tokens",
  "array",
  "range",
  "arrayJoin",
  "tuple",
  "tupleElement",
  "arrayElement",
  "arrayDistinct",
  "arraySort",
  "arraySlice",
  "arrayConcat",
  "arrayFilter",
  "arrayMap",
  "arrayExists",
  "arrayCount",
  "arraySum",
  "has",
  "hasAny",
  "hasAll",
  "indexOf",
  "mapKeys",
  "mapValues",
  "mapContains",
  "map",
  "JSONExtract",
  "JSONExtractString",
  "JSONExtractRaw",
  "JSONExtractInt",
  "JSONExtractUInt",
  "JSONExtractFloat",
  "JSONExtractBool",
  "JSONExtractArrayRaw",
  "JSONExtractKeysAndValuesRaw",
  "JSONHas",
  "JSONType",
  "JSONLength",
  "toJSONString",
  "isValidJSON",
  "now",
  "now64",
  "today",
  "toDate",
  "toDateTime",
  "toDateTime64",
  "toStartOfDay",
  "toStartOfWeek",
  "toStartOfMonth",
  "toStartOfHour",
  "toMonday",
  "dateTrunc",
  "dateDiff",
  "dateAdd",
  "dateSub",
  "formatDateTime",
  "toUnixTimestamp",
  "toUnixTimestamp64Milli",
  "toYear",
  "toMonth",
  "toDayOfMonth",
  "toDayOfWeek",
  "toHour",
  "toIntervalSecond",
  "toIntervalMinute",
  "toIntervalHour",
  "toIntervalDay",
  "toIntervalWeek",
  "toIntervalMonth",
  "toIntervalYear",
  "parseDateTimeBestEffort",
  "toString",
  "toUUID",
  "toUInt8",
  "toUInt32",
  "toUInt64",
  "toInt32",
  "toInt64",
  "toFloat32",
  "toFloat64",
  "toDecimal64",
  "toDecimal128",
  "CAST",
  "accurateCast",
  "round",
  "floor",
  "ceil",
  "abs",
  "greatest",
  "least",
  "intDiv",
  "modulo",
  "plus",
  "minus",
  "multiply",
  "divide",
  "negate",
  "equals",
  "notEquals",
  "less",
  "lessOrEquals",
  "greater",
  "greaterOrEquals",
  "and",
  "or",
  "not",
  "in",
  "notIn",
  "like",
  "notLike",
  "ilike",
  "notILike",
  "exists",
  "between",
  "notBetween",
  "lambda",
  "row_number",
  "rank",
  "dense_rank",
  "lagInFrame",
  "leadInFrame",
  "first_value",
  "last_value",
] as const;
const allowedFunctions = new Map<string, string>(
  traceSqlFunctions.map((name) => [name.toLowerCase(), name]),
);
/**
 * Allowlisted functions whose second argument ClickHouse resolves as a table when it is a
 * bare name (`x IN view`), so the guard checks that name like a FROM clause. A function added
 * to the allowlist with the same behaviour (`globalIn`, `nullIn`) belongs here too.
 */
const relationOperandFunctions = new Set(["in", "notin"]);
const allowedViews = new Set<string>(traceViews);
const embeddingViews = new Set<string>(traceEmbeddingViews);
const nodes = new Set([
  "SelectWithUnionQuery",
  "SelectIntersectExceptQuery",
  "SelectQuery",
  "WithElement",
  "Subquery",
  "TablesInSelectQuery",
  "TablesInSelectQueryElement",
  "TableExpression",
  "TableIdentifier",
  "TableJoin",
  "Identifier",
  "Literal",
  "Function",
  "Asterisk",
  "QualifiedAsterisk",
  "ExpressionList",
  "OrderByElement",
  "WindowDefinition",
  "WindowListElement",
  "Unbounded",
  "Current",
  "Offset",
  "DataType",
  "QueryParameter",
]);
/** ClickHouse spells parameter types with optional whitespace; compare a canonical form. */
const canonicalType = (value: string) =>
  value.replaceAll(/\s+/g, "").toLowerCase();
export class TraceSqlError extends Error {
  /**
   * @param capability the vector view, table function or function the query used while
   * embeddings were off, so the server can say why they are off; null for every other rejection.
   */
  constructor(
    message: string,
    readonly position: number | null = null,
    readonly capability: string | null = null,
  ) {
    super(message);
  }
}
/** A rejection that names what does not exist and what to use, so nothing need be added. */
export class UnknownNameError extends TraceSqlError {}
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
function visit(
  value: unknown,
  callback: (value: Record<string, unknown>) => void,
) {
  if (Array.isArray(value)) {
    for (const entry of value) visit(entry, callback);
    return;
  }
  const node = object(value);
  if (!node) return;
  callback(node);
  for (const [key, entry] of Object.entries(node))
    if (
      !["location", "leadingComments", "trailingComments", "parent"].includes(
        key,
      )
    )
      visit(entry, callback);
}
function positionOf(node: Record<string, unknown>): number | null {
  const offset = object(object(node.location)?.start)?.offset;
  return typeof offset === "number" ? offset + 1 : null;
}
function fail(
  node: Record<string, unknown>,
  message: string,
  capability: string | null = null,
): never {
  throw new TraceSqlError(message, positionOf(node), capability);
}
/** The rejection of a relation that is neither a view nor a WITH name. */
function unknownViewMessage(name: string, embeddings: boolean): string {
  const views = [...traceViews, ...(embeddings ? traceEmbeddingViews : [])];
  const closest = closestNames(name, views.map(sameName));
  return `There is no view "${name}".${closestSentence(closest) || " List the views with SELECT DISTINCT view_name FROM schema_columns."}`;
}
const sameName = (name: string) => [name, name] as const;
/** The rejection of a function outside the allowlist, or spelled in a case ClickHouse refuses. */
function unknownFunctionMessage(name: string): string {
  const closest = closestNames(name, traceSqlFunctions.map(sameName));
  return `The function "${name}" is not available.${closestSentence(closest) || " Use the functions listed in the schema browser."}`;
}
/** A vector capability was used without embeddings: name it instead of a generic rejection. */
function failEmbeddings(
  node: Record<string, unknown>,
  capability: string,
): never {
  fail(node, embeddingsRequiredMessage(capability), capability);
}

/**
 * Vet a caller's query and return the text the server runs. `parameters` maps declared
 * ClickHouse query parameters (dashboard variables) to their required types; every other
 * `{name:Type}` reference is rejected.
 *
 * The server parses the formatter's output, not the caller's text, and the formatter writes
 * some node text back verbatim (CAST type names, lambda parameters), so a vetted tree can
 * format into SQL that parses as a different query. The output is therefore vetted again and
 * must format to itself: what runs is exactly what was checked.
 */
export function guardTraceSql(
  sql: string,
  embeddings = false,
  parameters: Readonly<Record<string, string>> = {},
): string {
  if (utf8ByteLength(sql) > sqlLimits.sqlBytes)
    throw new TraceSqlError(
      `Keep the query within ${String(sqlLimits.sqlBytes / 1024)} KB.`,
    );
  const executed = vet(sql, embeddings, parameters);
  try {
    if (vet(executed, embeddings, parameters) === executed) return executed;
  } catch (error) {
    if (!(error instanceof TraceSqlError)) throw error;
  }
  throw new TraceSqlError(
    "This query would run differently from how it was checked. Write CAST types and lambda parameters without backquotes.",
  );
}

/** One vetting pass: parse, check every node, and serialize the vetted AST without comments. */
function vet(
  sql: string,
  embeddings: boolean,
  parameters: Readonly<Record<string, string>>,
): string {
  let ast: Statement[];
  try {
    ast = parse(sql);
  } catch (error) {
    if (error instanceof ParseError)
      throw new TraceSqlError(
        "The query has invalid ClickHouse SQL syntax.",
        error.location.start.offset + 1,
      );
    throw error;
  }
  if (
    ast.length !== 1 ||
    !["SelectWithUnionQuery", "SelectIntersectExceptQuery"].includes(
      ast[0]?.type ?? "",
    )
  )
    throw new TraceSqlError("Run one SELECT query over the available views.");
  const bindings = new Set<string>();
  const parameterizedViews = new Set<Record<string, unknown>>();
  visit(ast, (node) => {
    if (node.type === "WithElement" && typeof node.name === "string")
      bindings.add(node.name);
  });
  /**
   * A relation the query reads: a canonical view, an enabled vector view, or a WITH binding.
   * `database` is the parsed node's value as given; anything but absent or `api_ro` (another
   * database, a query parameter) is rejected.
   */
  const checkRelation = (
    node: Record<string, unknown>,
    database: unknown,
    name: string,
    message?: string,
  ) => {
    const local = database === undefined || database === "api_ro";
    if (!embeddings && local && embeddingViews.has(name) && !bindings.has(name))
      failEmbeddings(node, name);
    if (
      !local ||
      (!allowedViews.has(name) &&
        !(embeddings && embeddingViews.has(name)) &&
        !(database === undefined && bindings.has(name)))
    ) {
      if (message === undefined && local && isRepeatable(name, sql))
        throw new UnknownNameError(
          unknownViewMessage(name, embeddings),
          positionOf(node),
        );
      fail(
        node,
        message ?? "Select from the views listed in the schema browser.",
      );
    }
  };
  /**
   * A bare name right of IN. ClickHouse resolves it as a table before anything else, so a WITH
   * expression alias there is refused too: a view of the same name would win over it.
   */
  const checkRelationOperand = (operand: Record<string, unknown>) => {
    const message =
      "Use a list, a subquery or a view from the schema browser after IN.";
    const parts: unknown[] = Array.isArray(operand.name_parts)
      ? operand.name_parts
      : [operand.name];
    if (parts.length > 2) fail(operand, message);
    const [database, table] =
      parts.length === 2 ? parts : [undefined, parts[0]];
    checkRelation(
      operand,
      database,
      typeof table === "string" ? table : "",
      message,
    );
  };
  visit(ast, (node) => {
    // SQL is embedded in a bounded SELECT. Comments cannot carry a terminal delimiter into it.
    delete node.leadingComments;
    delete node.trailingComments;
    if (typeof node.type === "string" && !nodes.has(node.type))
      fail(
        node,
        "This SQL construct is unavailable. Use the schema browser for supported queries.",
      );
    if (
      node.settings !== undefined ||
      node.out_file !== undefined ||
      node.format !== undefined ||
      node.outfile_truncate !== undefined
    )
      fail(
        node,
        "Query settings and output destinations are managed by the server.",
      );
    if (node.type === "TableExpression" && node.table_function !== undefined) {
      const fn = object(node.table_function);
      const name = fn?.name;
      if (!embeddings && name === "similar_sessions")
        failEmbeddings(node, "similar_sessions");
      const expected =
        name === "search_messages"
          ? ["q"]
          : embeddings && name === "similar_sessions"
            ? ["source", "max_rows"]
            : null;
      if (
        !fn ||
        !expected ||
        !Array.isArray(fn.arguments) ||
        fn.arguments.length !== expected.length
      )
        fail(
          node,
          "Use search_messages(q='text') or an available view from the schema browser.",
        );
      const provided = new Set<string>();
      for (const argument of fn.arguments) {
        const assignment = object(argument);
        const pair = assignment?.arguments;
        const left = Array.isArray(pair) ? object(pair[0]) : null;
        const right = Array.isArray(pair) ? object(pair[1]) : null;
        const key = left?.name;
        if (
          assignment?.name !== "equals" ||
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          left?.type !== "Identifier" ||
          typeof key !== "string" ||
          !expected.includes(key) ||
          provided.has(key) ||
          right?.type !== "Literal"
        )
          fail(node, "Pass named, literal parameters to the search view.");
        provided.add(key);
      }
      parameterizedViews.add(fn);
    }
    if (node.type === "TableIdentifier")
      checkRelation(
        node,
        node.database,
        typeof node.name === "string" ? node.name : "",
      );
    if (node.type === "QueryParameter") {
      const name = typeof node.name === "string" ? node.name : "";
      const declared = parameters[name];
      if (declared === undefined)
        fail(
          node,
          `Parameter {${name}} is not declared. Declare a dashboard variable with that name or remove it.`,
        );
      else if (
        canonicalType(
          typeof node.param_type === "string" ? node.param_type : "",
        ) !== canonicalType(declared)
      )
        fail(node, `Parameter {${name}} must use the type ${declared}.`);
    }
    if (node.type === "Function") {
      const name = typeof node.name === "string" ? node.name.toLowerCase() : "";
      if (relationOperandFunctions.has(name) && Array.isArray(node.arguments)) {
        const operand = object(node.arguments[1]);
        if (operand?.type === "Identifier") checkRelationOperand(operand);
      }
      if (!embeddings && vectorFunctions.has(name))
        failEmbeddings(node, typeof node.name === "string" ? node.name : name);
      if (
        !parameterizedViews.has(node) &&
        !allowedFunctions.has(name) &&
        !(embeddings && vectorFunctions.has(name))
      ) {
        if (typeof node.name === "string" && isRepeatable(node.name, sql))
          throw new UnknownNameError(
            unknownFunctionMessage(node.name),
            positionOf(node),
          );
        fail(
          node,
          "This SQL function is unavailable. Use the functions listed in the schema browser.",
        );
      }
    }
  });
  applySecondNames(ast);
  return format(ast).trim().replace(/;$/, "");
}

/**
 * Which column of a guarded query ClickHouse could not find, in words; null when unsure.
 * The name comes from the caller's statement, never from the database's message.
 */
export const describeUnknownColumn = (sql: string): string | null =>
  unknownColumnMessage(sql, parse(sql), columnsQuery);
/**
 * Which function of a guarded query ClickHouse could not find. The guard ignores case and
 * ClickHouse mostly does not, so it is one written in another case than the allowlist's;
 * null unless exactly one is.
 */
export function describeUnknownFunction(sql: string): string | null {
  const misspelled = new Set<string>();
  visit(parse(sql), ({ type, name }) => {
    if (type !== "Function" || typeof name !== "string") return;
    const known = allowedFunctions.get(name.toLowerCase());
    if (known !== undefined && known !== name) misspelled.add(name);
  });
  const [name, ...others] = misspelled;
  return name !== undefined && !others.length && isRepeatable(name, sql)
    ? unknownFunctionMessage(name)
    : null;
}
