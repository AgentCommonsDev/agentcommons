import {
  embeddingAvailability,
  type EmbeddingAvailability,
} from "../embeddings/settings.js";
import type { TraceParameters } from "@agentcommons/traces";
import {
  jsonByteLength,
  sqlInputSchema,
  sqlLimits,
  sqlOutputSchema,
  type CallerContext,
  type SqlOutput,
} from "@agentcommons/core";
import type { Prisma } from "@agentcommons/db";
import { guardSql, queryFailure, sqlError } from "../repositories/sql-guard.js";
import type { ServiceContext } from "./context.js";
import { wireValue } from "./read-budget.js";
import { fitRows } from "./sql-cells.js";
import { readOperation, type ReadDependencies } from "./read-operation.js";

interface QueryRun {
  sql: string;
  /** Values for declared `{name:Type}` parameters; dashboards derive them from variables. */
  parameters?: TraceParameters;
  /** Declared parameter names and ClickHouse types the guard must accept. */
  parameterTypes?: Readonly<Record<string, string>>;
  /** Availability a caller running several queries resolved once; resolved here when absent. */
  embeddings?: EmbeddingAvailability;
}
interface GuardOptions {
  parameterTypes?: Readonly<Record<string, string>> | undefined;
  /** Resolve availability inside this transaction instead of the pool. */
  client?: Prisma.TransactionClient | undefined;
  embeddings?: EmbeddingAvailability | undefined;
}
/** Room kept for `row_count`, `capped` and `duration_ms` in the serialized result. */
const RESULT_SLACK_BYTES = 100;

export class QueryService {
  constructor(
    private readonly dependencies: ReadDependencies,
    private readonly embeddings = false,
  ) {}
  /** Whether vector functions are available to this caller right now, and if not, why. */
  async embeddingsEnabled(
    caller: CallerContext,
    client: Prisma.TransactionClient = this.dependencies.prisma,
  ): Promise<EmbeddingAvailability> {
    return embeddingAvailability(
      client,
      caller.organizationId,
      this.embeddings,
      Boolean(this.dependencies.saas),
    );
  }
  /** Validate one SELECT with the guard under the caller's current capabilities. */
  async guard(
    caller: CallerContext,
    sql: string,
    options: GuardOptions = {},
  ): Promise<string> {
    return guardSql(
      sql,
      options.embeddings ??
        (await this.embeddingsEnabled(caller, options.client)),
      options.parameterTypes ?? {},
    );
  }
  /** Guard and execute one bounded SELECT under the caller's authority; the SQL tool and dashboards share it. */
  async run(caller: CallerContext, input: QueryRun): Promise<SqlOutput> {
    const validated = await this.guard(caller, input.sql, {
      parameterTypes: input.parameterTypes,
      embeddings: input.embeddings,
    });
    const started = performance.now();
    try {
      return await this.dependencies.readers.read(caller, async (client) => {
        const result = await client.query(
          `SELECT * FROM (
${validated}
) q LIMIT ${String(sqlLimits.rows + 1)}`,
          input.parameters ?? {},
        );
        const source = result.data
          .slice(0, sqlLimits.rows)
          .map((row) => row.map(wireValue));
        const envelope: SqlOutput = {
          columns: result.fields,
          rows: [],
          row_count: 0,
          capped: false,
          truncated_cells: [],
          duration_ms: 0,
        };
        const fitted = fitRows(
          source,
          sqlLimits.responseBytes -
            RESULT_SLACK_BYTES -
            jsonByteLength(envelope),
        );
        const output: SqlOutput = {
          ...envelope,
          ...fitted,
          row_count: fitted.rows.length,
          capped: fitted.rows.length < result.data.length,
        };
        output.duration_ms =
          Math.round((performance.now() - started) * 1000) / 1000;
        if (jsonByteLength(output) > sqlLimits.responseBytes)
          throw sqlError(
            400,
            "SQL_RESULT_TOO_WIDE",
            "Select fewer columns. The column metadata exceeds the response limit.",
          );
        return sqlOutputSchema.parse(output);
      });
    } catch (error) {
      throw queryFailure(error, input.sql);
    }
  }
  execute(context: ServiceContext, input: unknown) {
    return readOperation(
      this.dependencies.audit,
      context,
      { action: "sql", resourceType: "query", detail: input ?? null },
      async (caller) => {
        const request = sqlInputSchema.parse(input);
        return this.run(caller, { sql: request.sql });
      },
      {
        describeResult: (result) => ({
          row_count: result.row_count,
          capped: result.capped,
          duration_ms: result.duration_ms,
        }),
      },
    );
  }
}
