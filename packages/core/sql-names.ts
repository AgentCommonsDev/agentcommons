import type {
  Expression,
  FunctionNode,
  IdentifierNode,
  SelectIntersectExceptQueryNode,
  SelectQueryNode,
  SelectWithUnionQueryNode,
  Statement,
  TableExpressionNode,
} from "@clickhouse/parser";
import { closestNames } from "./closest-names.js";
import { traceFunctionCatalog, traceViewCatalog } from "./schema-catalog.js";
import { TraceSqlError } from "./sql-error.js";

/**
 * What the column names in a vetted query refer to. One walk over the statement's scopes
 * answers two questions: which guessed names stand for a real column (`applySecondNames`),
 * and which name refers to nothing (`unknownColumn`). It reads the caller's statement and
 * the static catalog, never a database error, so nothing but a name can come out of it.
 * Whenever a scope cannot be known for certain the walk says nothing.
 */

/** Names agents guess for a column that has another name: `view → guess → column`. */
const secondNames: Readonly<Record<string, Readonly<Record<string, string>>>> =
  {
    sessions: { created_at: "started_at" },
    messages: { created_at: "timestamp", message_time: "timestamp" },
    session_files: { file_path: "path", operation: "ops" },
  };
/** Second names of a list column whose name asks about one member: `operation = 'edit'`. */
const memberNames = new Set(["operation"]);

/** The columns a relation offers; `open` when the walk cannot know them all. */
interface Columns {
  names: ReadonlySet<string>;
  seconds: ReadonlyMap<string, string>;
  open: boolean;
}
interface Relation extends Columns {
  /** The view, function or WITH name; null for an unnamed subquery. */
  source: string | null;
  /** What qualifies its columns: the alias, else the source. */
  qualifier: string | null;
}
interface Scope {
  relations: readonly Relation[];
  /** Expression aliases, visible throughout the scope. */
  aliases: ReadonlySet<string>;
  bindings: ReadonlyMap<string, Columns>;
  parent: Scope | null;
}
/** Where an identifier sits in its scope. */
interface Position {
  scope: Scope;
  /** The aliases whose expressions contain it. */
  defining: ReadonlySet<string>;
  /** The parameters of the lambdas around it. */
  parameters: ReadonlySet<string>;
}
/** One use of a second name that resolves to exactly one relation. */
interface SecondNameUse {
  identifier: IdentifierNode;
  name: string;
  column: string;
  qualifier: string | null;
}
/** A comparison that asks whether a list column contains the compared value. */
interface MembershipTest {
  comparison: FunctionNode;
  list: IdentifierNode;
  value: Expression;
}
/** The columns one SELECT returns and the relations they come from. */
interface Projection {
  items: readonly Expression[];
  relations: readonly Relation[];
}
interface UnknownUse {
  name: string;
  relations: readonly Relation[];
}
/** What the walk has to say about a name; null when it is a real column or it cannot tell. */
type Resolution =
  | null
  | {
      state: "second";
      name: string;
      column: string;
      /** What a bare name needs in front of its column; null when the column is enough. */
      qualifier: string | null;
    }
  | ({ state: "unknown" } & UnknownUse);
type Query =
  SelectQueryNode | SelectWithUnionQueryNode | SelectIntersectExceptQueryNode;

const openColumns: Columns = {
  names: new Set(),
  seconds: new Map(),
  open: true,
};

function catalogColumns(source: string): Columns {
  const relation =
    source in traceViewCatalog
      ? traceViewCatalog[source as keyof typeof traceViewCatalog]
      : traceFunctionCatalog[source];
  if (!relation) return openColumns;
  return {
    names: new Set(Object.keys(relation.columns)),
    seconds: new Map(Object.entries(secondNames[source] ?? {})),
    open: false,
  };
}
const nameParts = (identifier: IdentifierNode) =>
  identifier.name_parts ?? [identifier.name];

/** Resolve a bare name outward through the scopes, the way ClickHouse does. */
function resolveBare(name: string, position: Position): Resolution {
  if (position.parameters.has(name)) return null;
  const nearer: Relation[] = [];
  for (let scope: Scope | null = position.scope; scope; scope = scope.parent) {
    // `max(x) AS x` reads the column x, not the alias it defines.
    const defining = scope === position.scope && position.defining.has(name);
    if (scope.aliases.has(name) && !defining) return null;
    if (scope.relations.some(({ names, open }) => open || names.has(name)))
      return null;
    const [found, ...others] = scope.relations.flatMap((relation) => {
      const column = relation.seconds.get(name);
      return column === undefined ? [] : [{ relation, column }];
    });
    // A name two relations answer is ambiguous here, whatever an outer query offers.
    if (others.length)
      return { state: "unknown", name, relations: scope.relations };
    nearer.push(...scope.relations);
    if (found) {
      const { relation, column } = found;
      // Another relation's column of that name would answer first or make it ambiguous.
      const shared = nearer.some(
        (other) => other !== relation && other.names.has(column),
      );
      const qualifier = shared ? relation.qualifier : null;
      return { state: "second", name, column, qualifier };
    }
  }
  const { relations } = position.scope;
  return relations.length ? { state: "unknown", name, relations } : null;
}
function resolve(identifier: IdentifierNode, position: Position): Resolution {
  const parts: string[] = [];
  for (const part of nameParts(identifier)) {
    if (typeof part !== "string") return null;
    parts.push(part);
  }
  if (parts.length > 2 && parts[0] === "api_ro") parts.shift();
  const [first = "", name] = parts;
  if (name === undefined) return resolveBare(first, position);
  for (let scope: Scope | null = position.scope; scope; scope = scope.parent) {
    const relation = scope.relations.find(
      ({ qualifier }) => qualifier === first,
    );
    if (!relation) continue;
    if (relation.names.has(name) || relation.open || parts.length > 2)
      return null;
    const column = relation.seconds.get(name);
    return column === undefined
      ? { state: "unknown", name, relations: [relation] }
      : { state: "second", name, column, qualifier: null };
  }
  return null;
}

const isQuery = (value: { type: string }): value is Query =>
  [
    "SelectQuery",
    "SelectWithUnionQuery",
    "SelectIntersectExceptQuery",
  ].includes(value.type);
/** The AST nodes directly under a value, without parser metadata. */
function children(value: object): { type: string }[] {
  return Object.entries(value).flatMap(([key, entry]: [string, unknown]) =>
    ["location", "leadingComments", "trailingComments", "parent"].includes(key)
      ? []
      : nodesIn(entry),
  );
}
function nodesIn(value: unknown): { type: string }[] {
  if (Array.isArray(value)) return value.flatMap(nodesIn);
  if (value === null || typeof value !== "object") return [];
  return "type" in value && typeof value.type === "string"
    ? [value as { type: string }]
    : children(value);
}
/** Every alias defined in an expression, without entering its subqueries. */
function aliasesIn(node: { type: string; alias?: unknown }): string[] {
  const own = typeof node.alias === "string" ? [node.alias] : [];
  return isQuery(node) ? own : [...own, ...children(node).flatMap(aliasesIn)];
}

/** The columns a SELECT list offers to the query around it. */
function selectedColumns({ items, relations }: Projection): Columns {
  const names = new Set<string>();
  const seconds = new Map<string, string>();
  const shared = new Set<string>();
  let open = false;
  const addAll = (relation: Columns) => {
    open ||= relation.open;
    for (const name of relation.names) names.add(name);
    for (const [name, column] of relation.seconds)
      if (seconds.has(name)) shared.add(name);
      else seconds.set(name, column);
  };
  for (const item of items) {
    if (item.type === "Asterisk") relations.forEach(addAll);
    else if (item.type === "QualifiedAsterisk")
      addAll(
        relations.find(({ qualifier }) => qualifier === item.qualifier.name) ??
          openColumns,
      );
    else {
      const name = selectedName(item);
      if (name !== null) names.add(name);
    }
  }
  // A guess that two joined relations could answer answers neither.
  for (const name of shared) seconds.delete(name);
  return { names, seconds, open };
}
/** The name a selected expression can be read by; null when it has only its own text. */
function selectedName(item: Expression): string | null {
  if ("alias" in item) return item.alias;
  const last = item.type === "Identifier" ? nameParts(item).at(-1) : null;
  return typeof last === "string" ? last : null;
}
function queryOf(statement: Statement): Query {
  if (isQuery(statement)) return statement;
  throw new Error("A vetted query contains only SELECT statements.");
}
const lambdaParameters = (first: Expression): string[] =>
  (first.type === "Function" ? first.arguments : [first]).flatMap((entry) =>
    entry.type === "Identifier" ? [entry.name] : [],
  );

class NameWalk {
  readonly seconds: SecondNameUse[] = [];
  readonly memberships: MembershipTest[] = [];
  readonly projections: Projection[] = [];
  readonly unknown: UnknownUse[] = [];

  constructor(statements: readonly Statement[]) {
    for (const statement of statements) this.query(queryOf(statement), null);
  }
  /** Walk a query and return the columns it offers to the query around it. */
  private query(query: Query, parent: Scope | null): Columns {
    if (query.type === "SelectQuery") return this.select(query, parent);
    // A set operation takes its column names from its first branch.
    const [first = openColumns] = query.selects.map((branch) =>
      this.query(branch, parent),
    );
    return first;
  }
  private select(select: SelectQueryNode, parent: Scope | null): Columns {
    const { from, with: withItems = [], ...clauses } = select;
    const tables = from?.children ?? [];
    const expressions = [
      ...withItems.filter((item) => item.type !== "WithElement"),
      ...children(clauses),
      ...tables.flatMap(({ table_join }) => table_join?.on ?? []),
    ];
    const bindings = new Map(parent?.bindings);
    // A WITH or FROM subquery sees this query's aliases but none of its relations.
    const before: Scope = {
      relations: [],
      aliases: new Set(expressions.flatMap(aliasesIn)),
      bindings,
      parent,
    };
    for (const item of withItems) {
      if (item.type !== "WithElement") continue;
      if (select.recursive_with) bindings.set(item.name, openColumns);
      const columns = this.query(queryOf(item.subquery.query), before);
      bindings.set(item.name, item.aliases ? openColumns : columns);
    }
    const relations = tables.flatMap(({ table_expression }) =>
      table_expression ? [this.relation(table_expression, before)] : [],
    );
    const position: Position = {
      scope: { ...before, relations },
      defining: new Set(),
      parameters: new Set(),
    };
    for (const expression of expressions) this.expression(expression, position);
    const projection = { items: select.select, relations };
    this.projections.push(projection);
    return selectedColumns(projection);
  }
  private relation(table: TableExpressionNode, scope: Scope): Relation {
    const {
      database_and_table_name: named,
      table_function: fn,
      subquery,
    } = table;
    const relation = (
      source: string | null,
      alias: string | undefined,
      columns: Columns,
    ): Relation => ({
      ...(table.column_aliases ? openColumns : columns),
      source,
      qualifier: alias ?? source,
    });
    if (subquery)
      return relation(
        null,
        subquery.alias,
        this.query(queryOf(subquery.query), scope),
      );
    if (fn) return relation(fn.name, fn.alias, catalogColumns(fn.name));
    if (typeof named?.name !== "string")
      return relation(null, undefined, openColumns);
    const binding =
      named.database === undefined ? scope.bindings.get(named.name) : undefined;
    return relation(
      named.name,
      named.alias,
      binding ?? catalogColumns(named.name),
    );
  }
  private expression(node: { type: string }, position: Position): void {
    if (isQuery(node)) {
      const { scope, parameters } = position;
      this.query(node, {
        ...scope,
        aliases: new Set([...scope.aliases, ...parameters]),
      });
      return;
    }
    const expression = node as Expression;
    // The qualifier of `s.*` names a relation, not a column.
    if (expression.type === "QualifiedAsterisk") return;
    const alias = "alias" in expression ? expression.alias : undefined;
    const inside =
      alias === undefined
        ? position
        : { ...position, defining: new Set([...position.defining, alias]) };
    if (expression.type === "Identifier") this.identifier(expression, inside);
    else if (expression.type === "Function") this.call(expression, inside);
    else
      for (const child of children(expression)) this.expression(child, inside);
  }
  private call(call: FunctionNode, position: Position): void {
    const [first, second] = call.arguments;
    if (call.is_lambda_function && first && second) {
      const parameters = [...position.parameters, ...lambdaParameters(first)];
      this.expression(second, { ...position, parameters: new Set(parameters) });
      return;
    }
    const isIn = ["in", "notin"].includes(call.name.toLowerCase());
    for (const child of children(call))
      // A bare name right of IN is a relation, which the guard has checked.
      if (!(isIn && child === second && child.type === "Identifier"))
        this.expression(child, position);
    if (!first || !second) return;
    if (call.name === "equals") {
      this.membership(call, first, second, position);
      this.membership(call, second, first, position);
    } else if (call.name === "in")
      this.membership(call, first, second, position);
  }
  private membership(
    comparison: FunctionNode,
    list: Expression,
    value: Expression,
    position: Position,
  ): void {
    if (list.type !== "Identifier") return;
    const resolution = resolve(list, position);
    if (resolution?.state === "second" && memberNames.has(resolution.name))
      this.memberships.push({ comparison, list, value });
  }
  private identifier(identifier: IdentifierNode, position: Position): void {
    const resolution = resolve(identifier, position);
    if (resolution?.state === "second")
      this.seconds.push({ identifier, ...resolution });
    if (resolution?.state === "unknown") this.unknown.push(resolution);
  }
}

const comparedLists = ({ comparison }: MembershipTest) =>
  new TraceSqlError(
    "Both sides of this comparison are the list column ops of session_files. Use hasAny(a.ops, b.ops) for files with an operation in common.",
    comparison.location.start.offset + 1,
  );
/** `operation = 'edit'` becomes `has(ops, 'edit')`, and `IN` a list `hasAny(ops, […])`. */
function testMembership({ comparison, list, value }: MembershipTest): void {
  const several =
    value.type === "Literal" && ["Tuple", "Array"].includes(value.value_type);
  if (comparison.name === "in" && value.type !== "Literal") return;
  comparison.name = several ? "hasAny" : "has";
  comparison.arguments = [
    list,
    several ? { ...value, value_type: "Array" } : value,
  ];
  delete comparison.is_operator;
}
/**
 * Replace every second name in a vetted statement with the column it stands for, in place.
 * A selected one keeps the caller's name as its alias, so results and outer queries read it
 * by the name they were written with.
 */
export function applySecondNames(statements: readonly Statement[]): void {
  const walk = new NameWalk(statements);
  const uses = new Map(walk.seconds.map((use) => [use.identifier, use]));
  const unresolved = new Set(walk.unknown.map(({ name }) => name));
  for (const { items, relations } of walk.projections) {
    const taken = new Set<string | null>(
      items.flatMap((item) => ("alias" in item ? [item.alias] : [])),
    );
    for (const item of items) {
      const use = item.type === "Identifier" ? uses.get(item) : undefined;
      if (use && use.identifier.alias === undefined) {
        const ambiguous =
          taken.has(use.name) ||
          // As an alias it would answer a bare use of the name that is ambiguous.
          unresolved.has(use.name) ||
          relations.some(({ names }) => names.has(use.name));
        // The qualified text is the name ClickHouse gives a column that needs its qualifier.
        use.identifier.alias = ambiguous ? use.identifier.name : use.name;
      }
      taken.add(selectedName(item));
    }
  }
  for (const { identifier, column, qualifier } of uses.values()) {
    const written = nameParts(identifier)
      .slice(0, -1)
      .filter((part) => typeof part === "string");
    const parts = [...(qualifier === null ? written : [qualifier]), column];
    identifier.name = parts.join(".");
    if (parts.length > 1) identifier.name_parts = parts;
  }
  const compared = new Set<FunctionNode>();
  for (const membership of walk.memberships) {
    // Seen from both sides: neither of two lists is a member the other could hold.
    if (compared.has(membership.comparison)) throw comparedLists(membership);
    compared.add(membership.comparison);
  }
  walk.memberships.forEach(testMembership);
}

/** The quotes ClickHouse accepts around a value or a name. */
const quotes = ["'", '"', "`", "\u201c", "\u201d"];
/**
 * Whether an error may repeat a name from the caller's statement: a plain identifier the
 * statement never puts in quotes, where it could be a value (`title = "a customer"`).
 */
export const isRepeatable = (name: string, sql: string): boolean =>
  /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) &&
  !quotes.some(
    (quote) => sql.includes(quote + name) || sql.includes(name + quote),
  );
export const closestSentence = (closest: readonly string[]): string =>
  closest.length ? ` Closest: ${closest.join(", ")}.` : "";

const listed = (names: readonly string[]) =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
/** Real columns to suggest for a name no relation in scope has. */
function closestColumns(
  { name, relations }: UnknownUse,
  repeatable: (name: string) => boolean,
): string[] {
  const label = ({ qualifier }: Relation, column: string) =>
    relations.length > 1 && qualifier !== null && repeatable(qualifier)
      ? `${qualifier}.${column}`
      : column;
  const meant = relations.flatMap((relation) => {
    const column = relation.seconds.get(name);
    return column === undefined ? [] : [label(relation, column)];
  });
  if (meant.length) return meant;
  return closestNames(
    name,
    relations.flatMap((relation) =>
      [...relation.names]
        .filter(repeatable)
        .map((column) => [label(relation, column), column] as const),
    ),
  );
}
/**
 * Says which column name in a guarded query refers to nothing, where it was looked for and
 * the closest real name; null when the walk is not sure of one.
 */
export function unknownColumnMessage(
  sql: string,
  statements: readonly Statement[],
  columnsQuery: (view: string) => string,
): string | null {
  const repeatable = (name: string) => isRepeatable(name, sql);
  const use = new NameWalk(statements).unknown.find(
    ({ name, relations }) =>
      repeatable(name) &&
      relations.every(({ source }) => source === null || repeatable(source)),
  );
  if (!use) return null;
  const sources = [
    ...new Set(use.relations.map(({ source }) => source ?? "a subquery")),
  ];
  const problem = `${listed(sources).replace(/^a subquery$/, "The subquery")} ${sources.length > 1 ? "have" : "has"} no column "${use.name}".`;
  const closest = closestColumns(use, repeatable);
  if (closest.length) return problem + closestSentence(closest);
  const [source = ""] = sources;
  if (source in traceViewCatalog)
    return `${problem} List its columns with ${columnsQuery(source)}.`;
  return source in traceFunctionCatalog
    ? `${problem} List its columns with SELECT * FROM schema_functions.`
    : problem;
}
