import {
  traceColumnDescriptions,
  traceEmbeddingViews,
  traceFunctionCatalog,
  traceViews,
} from "@agentcommons/core/sql";
import { sqlIdentifier, sqlString } from "../client.js";
import { traceScopeSql, traceView, type TraceViewDefinition } from "./base.js";

/** Reads `system.columns`; the migration grants the view owner that table. */
export function catalogViews(database: string): TraceViewDefinition[] {
  const enabled = `${traceScopeSql.embeddings} AND EXISTS(SELECT 1 FROM ${sqlIdentifier(database)}.control_organization_settings WHERE organization_id=${traceScopeSql.organization} AND embeddings_enabled=1 AND (NOT ${traceScopeSql.saas} OR paid_embeddings=1))`;
  // A native column comment wins, then the shared catalog, then the readable column name,
  // so a migration-added column still appears without rebuilding the catalog.
  const descriptions = traceColumnDescriptions();
  const catalog = `transform(concat(table,'.',name),[${descriptions
    .map(({ view, column }) => sqlString(`${view}.${column}`))
    .join(",")}],[${descriptions
    .map(({ description }) => sqlString(description))
    .join(",")}],'')`;
  const functions = Object.entries(traceFunctionCatalog)
    .map(([name, { arguments: parameters, columns, description }]) => {
      const typed = (types: Readonly<Record<string, string>>, sign: string) =>
        Object.entries(types)
          .map(([key, type]) => `${key}${sign}${type}`)
          .join(", ");
      const row = `SELECT ${sqlString(name)} AS function_name,${sqlString(typed(parameters, "="))} AS arguments,${sqlString(typed(columns, " "))} AS result_type,${sqlString(description)} AS description`;
      return name === "similar_sessions" ? `${row} WHERE ${enabled}` : row;
    })
    .join(" UNION ALL ");
  return [
    traceView(
      "schema_columns",
      `SELECT table AS view_name,name AS column_name,type AS data_type,toUInt32(position) AS ordinal_position,
        coalesce(nullIf(comment,''),nullIf(${catalog},''),replaceAll(name,'_',' ')) AS description
      FROM system.columns WHERE database='api_ro' AND (table IN (${traceViews.map(sqlString).join(",")})
        OR (table IN (${traceEmbeddingViews.map(sqlString).join(",")}) AND (${enabled})))`,
    ),
    traceView("schema_functions", functions),
  ];
}
