import type { EmbeddingService } from "../embeddings/service.js";
import {
  agentListOutput,
  agentSearchOutput,
  searchNextStep,
  type AgentListing,
  type AgentPageDetails,
  type AgentSearchDetails,
} from "@agentcommons/core/format";
import type {
  AgentSearchInput,
  AgentSearchOutput,
  CallerContext,
  JsonValue,
  SearchFilters,
  SearchOutput,
} from "@agentcommons/core";
import { hasAdminAuthority } from "@agentcommons/db";
import {
  protocolArray,
  protocolLiterals,
  protocolObject,
} from "@agentcommons/core/redaction";
import { jsonByteLength, responseBytes } from "@agentcommons/core";
import {
  agentSearchInputSchema,
  createSearchInputSchema,
  LISTED_SESSIONS,
  PERSON_ROLE,
  searchConditionFields,
  searchConditionSchema,
  searchFilterKeys,
  searchInputSchema,
} from "@agentcommons/core/schemas";
import type { TraceReadClient } from "@agentcommons/traces";
import { array, filterSql, Parameters } from "../repositories/read-model.js";
import {
  activeSessions,
  browsePageSql,
  listPageSql,
  searchPositionSchema,
  sessionRuns,
  textPageSql,
  visibleMembers,
  type FoundRow,
  type ListScan,
  type ListScope,
  type SearchPosition,
  type SearchRows,
  type TextScan,
} from "../repositories/search.js";
import {
  ServiceError,
  type ServiceContext,
  type ServiceResult,
} from "./context.js";
import { wireValue } from "./read-budget.js";
import { readOperation, type ReadDependencies } from "./read-operation.js";
import { queryTerms } from "./search-excerpt.js";
import {
  hitAuthors,
  readBlocks,
  readHeaders,
  readMessages,
} from "./search-page.js";
import { runSearch, type SearchTask } from "./search-run.js";

/** Search protocol syntax (filter keys, condition fields and operators) is not free text. */
const conditionStructure = protocolObject(
  [
    ...new Set(
      searchConditionSchema.options.flatMap((option) =>
        Object.keys(option.shape),
      ),
    ),
  ],
  {
    field: protocolLiterals(...Object.keys(searchConditionFields)),
    op: protocolLiterals(
      ...searchConditionSchema.options.flatMap((option) => [
        ...option.shape.op.values,
      ]),
    ),
  },
);
/** Passed as the search audit `structure`; tests that write search rows directly reuse it. */
export const searchAuditStructure = protocolObject(["input", "result"], {
  input: protocolObject(
    [
      ...Object.keys(searchInputSchema.shape),
      ...Object.keys(agentSearchInputSchema.shape),
    ],
    {
      filters: protocolObject(searchFilterKeys, {
        where: protocolArray(conditionStructure),
      }),
    },
  ),
  result: protocolObject(["hits", "truncated_response"], {
    total: protocolObject(["sessions", "hits"]),
    partial: protocolObject(["sessions_searched"]),
  }),
});
/** The matches one session adds to a dashboard page, best first. */
const HITS_PER_SESSION = 3;
/** More matches than any session has messages, so paging a named session reaches them all. */
const EVERY_HIT = 1_000_000;
/** Other active sessions a result names. */
const ACTIVE_SESSIONS = 5;
/**
 * Most runs of named sessions one list covers. Their ids travel in one query parameter,
 * which ClickHouse takes up to 128 KB of, some 3,400 ids.
 */
const LISTED_RUNS = 3_000;
/** Members an ambiguous or unknown name lists. */
const NAMED_CANDIDATES = 20;

/** What one search asks for, whoever asks: the dashboard, or an agent once its words are resolved. */
interface SearchRequest {
  query: string;
  filters: SearchFilters;
  context: number;
  limit: number;
  /** Read only what people typed, beside messages with one of `filters.role`. */
  person: boolean;
  rows: SearchRows;
}
/** The shape of a call its cursors belong to, and the place one of them names. */
interface Paging {
  binding: JsonValue;
  after: SearchPosition | null;
}
interface QueryResult {
  output: SearchOutput;
  details: AgentSearchDetails;
}
/** What the audit records of one search beside its input. */
interface SearchSummary extends Pick<
  SearchOutput,
  "truncated_response" | "total" | "partial"
> {
  sessionIds: readonly string[];
  hits: number;
}
const outputSummary = ({
  blocks,
  truncated_response,
  total,
  partial,
}: SearchOutput): SearchSummary => ({
  sessionIds: [...new Set(blocks.map((block) => block.session_id))],
  hits: blocks.flatMap((block) => block.messages.filter(({ hit }) => hit))
    .length,
  truncated_response,
  total,
  partial,
});
/** The words of a query as its writer counts them: letters, digits, `_`. */
const words = (query: string): number =>
  query.match(/[\p{L}\p{N}_]+/gu)?.length ?? 0;
const splitPerson = (role: AgentSearchInput["filters"]["role"]) => {
  const roles = role === undefined ? [] : [...array(role)];
  const others = roles.filter((value) => value !== PERSON_ROLE);
  // USER already holds everything a person typed.
  const person = roles.length > others.length && !others.includes("USER");
  return { person, role: others.length ? others : undefined };
};
/** The place of a row, for the page after it. */
function positionOf(
  row: FoundRow,
  scan: TextScan | ListScan,
  asOf: string | null,
): SearchPosition {
  const place = {
    session_id: row.session_id,
    as_of: scan.after ? scan.after.as_of : asOf,
  };
  if (row.rank === null || !("query" in scan)) {
    if (row.time === null) throw new Error("A listed session has no time.");
    return { strategy: "time", time: row.time, ...place };
  }
  return {
    strategy: scan.vector ? "rrf" : "lexical",
    relaxed: scan.relaxed,
    rank: row.rank,
    seq: row.seq,
    ...place,
  };
}
/** The address of the one member a first name means; an address is taken as written. */
function memberEmail(
  value: string,
  members: Awaited<ReturnType<typeof visibleMembers>>,
): string {
  if (value.includes("@")) return value;
  const name = value.toLowerCase();
  const found = members.filter((member) =>
    [member.name, member.name.split(/\s+/)[0], member.email.split("@")[0]].some(
      (form) => form?.toLowerCase() === name,
    ),
  );
  const [member] = found;
  if (member && found.length === 1) return member.email;
  const candidates = (found.length ? found : members).map(
    ({ name, email }) => `${name} <${email}>`,
  );
  const listed = `${candidates.slice(0, NAMED_CANDIDATES).join(", ")}${candidates.length > NAMED_CANDIDATES ? ` and ${String(candidates.length - NAMED_CANDIDATES)} more` : ""}`;
  throw found.length
    ? new ServiceError(
        400,
        "AMBIGUOUS_MEMBER",
        `Several members match "${value}": ${listed}. Use an email address.`,
      )
    : new ServiceError(
        400,
        "UNKNOWN_MEMBER",
        `No member with a session you can see is called "${value}". Members: ${listed || "none"}.`,
      );
}
export class SearchService {
  private readonly inputSchema: ReturnType<typeof createSearchInputSchema>;
  constructor(
    private readonly dependencies: ReadDependencies,
    private readonly defaults = { context: 1, limit: 5 },
    private readonly embeddings?: Pick<EmbeddingService, "query">,
  ) {
    this.inputSchema = createSearchInputSchema(defaults);
  }
  /** The dashboard's and the API's search: transcript windows, session by session. */
  async execute(
    context: ServiceContext,
    input: unknown,
  ): Promise<ServiceResult<SearchOutput>> {
    return this.audited(
      context,
      input,
      async (caller) => {
        const { cursor, ...request } = this.inputSchema.parse(input);
        const { output } = await this.query(context, caller, {
          request: {
            ...request,
            person: false,
            rows: { of: "session", hits: HITS_PER_SESSION },
          },
          paging: this.paging(caller, request, cursor),
          agent: false,
        });
        return output;
      },
      outputSummary,
    );
  }
  /**
   * The `search` tool (ADR 0119): rows of work for a query, every match of the sessions a
   * query names, or a list of sessions without a query.
   */
  async forAgent(
    context: ServiceContext,
    input: unknown,
    options: { publicUrl: string },
  ): Promise<ServiceResult<AgentSearchOutput>> {
    const answered = await this.audited(
      context,
      input,
      async (caller) => {
        const parsed = agentSearchInputSchema.parse(input);
        const { cursor, ...bound } = parsed;
        const paging = this.paging(caller, { ...bound, agent: true }, cursor);
        return parsed.query.trim()
          ? this.agentQuery(context, caller, parsed, paging, options)
          : this.list(caller, parsed, paging, options);
      },
      (answer) => answer.summary,
    );
    return { ...answered, result: answered.result.output };
  }
  private audited<T>(
    context: ServiceContext,
    input: unknown,
    execute: (caller: CallerContext) => Promise<T>,
    summary: (result: T) => SearchSummary,
  ): Promise<ServiceResult<T>> {
    return readOperation(
      this.dependencies.audit,
      context,
      {
        action: "search",
        resourceType: "session",
        detail: input ?? null,
        structure: searchAuditStructure,
      },
      execute,
      {
        describeResult: (result) => {
          const { hits, truncated_response, total, partial } = summary(result);
          return { hits, truncated_response, total, partial };
        },
        describeResources: (result) => [...summary(result).sessionIds],
      },
    );
  }
  private paging(
    caller: CallerContext,
    request: object,
    cursor: string | null | undefined,
  ): Paging {
    const binding = wireValue({
      organization: caller.organizationId,
      admin: hasAdminAuthority(caller),
      ...request,
    });
    return {
      binding,
      after: cursor
        ? this.dependencies.cursors.decode(
            cursor,
            binding,
            searchPositionSchema,
          )
        : null,
    };
  }
  /** The query's vector, when the page ranks by one. */
  private async vector(
    context: ServiceContext,
    query: string,
    after: SearchPosition | null,
  ): Promise<number[] | null> {
    const vector =
      query.trim() && this.embeddings && (!after || after.strategy === "rrf")
        ? await this.embeddings.query(context, query)
        : null;
    if (after?.strategy === "rrf" && !vector)
      throw new ServiceError(
        503,
        "SEARCH_RANKING_UNAVAILABLE",
        "The ranking provider is unavailable. Retry this page later.",
      );
    return vector;
  }
  private async agentQuery(
    context: ServiceContext,
    caller: CallerContext,
    input: AgentSearchInput,
    paging: Paging,
    options: { publicUrl: string },
  ) {
    const namedSessions = input.filters.session_id !== undefined;
    const { person, role } = splitPerson(input.filters.role);
    const { output, details } = await this.query(context, caller, {
      request: {
        query: input.query,
        filters: { ...input.filters, role },
        context: 0,
        limit: input.limit ?? this.defaults.limit,
        person,
        rows: namedSessions
          ? { of: "session", hits: EVERY_HIT }
          : { of: "work" },
      },
      paging,
      agent: true,
    });
    return {
      summary: outputSummary(output),
      output: agentSearchOutput(output, details, {
        publicUrl: options.publicUrl,
        namedSessions,
      }),
    };
  }
  /** The filters with first names resolved, their SQL and the scan fields every page shares. */
  private async scan(
    client: TraceReadClient,
    caller: CallerContext,
    request: Pick<SearchRequest, "filters" | "limit" | "person">,
    after: SearchPosition | null,
  ) {
    const { role, ...filters } = request.filters;
    const names = filters.user_email;
    if (
      names !== undefined &&
      array(names).some((name) => !name.includes("@"))
    ) {
      const members = await visibleMembers(client.control, caller);
      filters.user_email = array(names).map((name) =>
        memberEmail(name, members),
      );
    }
    const params = new Parameters();
    return {
      filter: await filterSql(
        client,
        request.person ? filters : { ...filters, role },
        params,
      ),
      params,
      person: request.person
        ? {
            roles: role === undefined ? [] : array(role),
            judged: [],
            guessed: [],
          }
        : null,
      after,
      limit: request.limit,
      callerId: caller.userId,
    };
  }
  private async query(
    context: ServiceContext,
    caller: CallerContext,
    call: { request: SearchRequest; paging: Paging; agent: boolean },
  ): Promise<QueryResult> {
    const { request, paging } = call;
    const { after } = paging;
    const vector = await this.vector(context, request.query, after);
    return this.dependencies.readers.read(caller, async (client) => {
      const shared = await this.scan(client, caller, request, after);
      const text: TextScan = {
        ...shared,
        query: request.query,
        vector,
        relaxed: after?.strategy !== "time" && after?.relaxed === true,
        rows: request.rows,
      };
      const lexical = request.query.trim().length > 0;
      const { run, headers, beside, details } = await pageSessions(
        client,
        caller,
        {
          scan: text,
          statement: lexical ? textPageSql : browsePageSql,
          dates: request.filters,
          // The session-level matcher recovers words spread over a session (ADR 0081). A
          // cursor stays on the matcher that opened its page, and one word matches the same
          // sessions either way.
          ...(!after && words(request.query) >= 2
            ? { relaxed: { ...text, relaxed: true } }
            : {}),
        },
        {
          active: call.agent,
          beside: (hits) =>
            readMessages(
              client,
              hits,
              request.context,
              queryTerms(request.query),
            ),
        },
      );
      const { totals, rows } = run.found;
      const page = await readBlocks(
        {
          hits: rows,
          limit: request.limit,
          context: request.context,
          headers,
          messages: beside,
          cursorAfter: (row) =>
            this.dependencies.cursors.encode(
              paging.binding,
              positionOf(row, run.scan, totals.as_of),
            ),
        },
        {
          total: { sessions: totals.rows, hits: totals.hits },
          partial: run.coverage
            ? { sessions_searched: run.coverage.searched }
            : null,
          // Matches role PERSON left out are the reason for an empty page, not the words.
          next:
            run.coverage || totals.others > 0
              ? null
              : searchNextStep(request, totals.hits),
        },
      );
      return {
        output: page.output,
        details: {
          ...details,
          authors: call.agent
            ? await hitAuthors(client, caller, page.rows)
            : new Map(),
          copies: new Map(
            rows.map((row) => [row.session_id, row.copies.length - 1]),
          ),
        },
      };
    });
  }
  /** Sessions with messages the filters match, latest first, a row for each piece of work. */
  private list(
    caller: CallerContext,
    input: AgentSearchInput,
    paging: Paging,
    options: { publicUrl: string },
  ) {
    const { person, role } = splitPerson(input.filters.role);
    const named = input.filters.session_id;
    const limit = input.limit ?? LISTED_SESSIONS;
    const scope: ListScope =
      named !== undefined
        ? "named"
        : input.include_subagents
          ? "work_and_runs"
          : "work";
    return this.dependencies.readers.read(caller, async (client) => {
      const filters: SearchFilters = { ...input.filters, role };
      const runs =
        named !== undefined && input.include_subagents
          ? await sessionRuns(
              client.control,
              caller,
              array(named),
              LISTED_RUNS + 1,
            )
          : null;
      if (runs) filters.session_id = runs.slice(0, LISTED_RUNS);
      const scan: ListScan = {
        ...(await this.scan(
          client,
          caller,
          { filters, limit, person },
          paging.after,
        )),
        scope,
      };
      const { run, page, headers, details } = await pageSessions(
        client,
        caller,
        { scan, statement: listPageSql, dates: filters },
        { active: true, beside: () => null },
      );
      const { totals, rows } = run.found;
      const listing = (count: number): AgentListing => {
        const last = page[count - 1];
        return {
          ...details,
          sessions: page.slice(0, count).flatMap((row) => {
            const header = headers.get(row.session_id);
            return header && row.first !== null && row.time !== null
              ? [
                  {
                    ...header,
                    first: row.first,
                    last: row.time,
                    message_count: row.hits,
                    copies: row.copies.length - 1,
                  },
                ]
              : [];
          }),
          total: totals.rows,
          hidden: {
            subagent_runs: totals.runs,
            empty_sessions: totals.empty,
          },
          newestRuns: runs && runs.length > LISTED_RUNS ? LISTED_RUNS : null,
          next:
            run.coverage || totals.runs + totals.empty + totals.others > 0
              ? null
              : searchNextStep(input, totals.rows),
          cursor:
            last && count < rows.length && !run.coverage
              ? this.dependencies.cursors.encode(
                  paging.binding,
                  positionOf(last, run.scan, totals.as_of),
                )
              : null,
        };
      };
      const { count, output } = fullest(page.length, (rowCount) =>
        agentListOutput(listing(rowCount), options),
      );
      return {
        output,
        summary: {
          sessionIds: page.slice(0, count).map((row) => row.session_id),
          hits: count,
          truncated_response: count < page.length,
          total: { sessions: totals.rows, hits: totals.hits },
          partial: run.coverage
            ? { sessions_searched: run.coverage.searched }
            : null,
        },
      };
    });
  }
}
/**
 * Runs a search and reads what every page says about its sessions, `beside` the statement
 * the page needs for its own rows. The caller's other active sessions are asked for while
 * the search runs: enough of them that those on the page can be left out afterwards.
 */
async function pageSessions<Scan extends TextScan | ListScan, Beside>(
  client: TraceReadClient,
  caller: CallerContext,
  task: SearchTask<Scan>,
  options: {
    /** Whether to name the sessions active on the machine of the caller's key. */
    active: boolean;
    beside: (page: readonly FoundRow[]) => Promise<Beside> | Beside;
  },
) {
  const { after, limit } = task.scan;
  const [run, active] = await Promise.all([
    runSearch(client, caller, task),
    options.active && !after && caller.installationId
      ? activeSessions(
          client.control,
          caller,
          caller.installationId,
          ACTIVE_SESSIONS + limit,
        )
      : [],
  ]);
  const page = run.found.rows.slice(0, limit);
  const shown = page.map((row) => row.session_id);
  const [headers, beside] = await Promise.all([
    readHeaders(client, caller, [...new Set([...shown, ...active])]),
    options.beside(page),
  ]);
  const listed = new Set(
    shown.flatMap((id) => [id, headers.get(id)?.root_session_id ?? id]),
  );
  const details: AgentPageDetails = {
    coverage: run.coverage,
    notByPerson: {
      left_out: run.found.totals.others,
      unknown: run.found.totals.unjudged,
    },
    activeHere: active
      .filter((id) => !listed.has(id))
      .slice(0, ACTIVE_SESSIONS)
      .map((id) => ({
        title: headers.get(id)?.title ?? null,
        session_id: id,
      })),
  };
  return { run, page, headers, beside, details };
}
/** The result with the most rows, of at most `rows`, that one response may carry. */
function fullest(
  rows: number,
  output: (count: number) => AgentSearchOutput,
): { count: number; output: AgentSearchOutput } {
  for (let count = rows; ; count -= 1) {
    const candidate = output(count);
    if (count === 0 || jsonByteLength(candidate) <= responseBytes.read)
      return { count, output: candidate };
  }
}
