import {
  CatalogError,
  Compute,
  PlanningError,
} from "@effective-analytics/query";
import { Effect, Option } from "effect";
import { dataset } from "@effective-analytics/workbench-core";
import type { Filters } from "@effective-analytics/taxi-contracts/filters";
import { unavailable } from "../errors.js";
import type { Warehouse } from "../warehouse.js";
import { tripInput, tripPredicates } from "./selection.js";

const taxiQueryUnavailable = (cause?: unknown) => {
  if (cause instanceof CatalogError)
    return unavailable(
      "warehouse",
      "The trip snapshot schema does not match the report. Check the configured table and column types.",
      cause,
    );
  if (cause instanceof PlanningError)
    return unavailable(
      "warehouse",
      "The trip report could not be planned. Check the report configuration.",
      cause,
    );
  if (
    cause instanceof Compute.ExecutionError ||
    cause instanceof Compute.CardinalityError
  )
    return unavailable(
      "warehouse",
      cause instanceof Compute.ExecutionError && cause.reason === "Input"
        ? "The trip report could not encode its filters."
        : "The warehouse returned unexpected trip report data.",
      cause,
    );
  return unavailable(
    "warehouse",
    "The NYC taxi query failed. Check warehouse access and SELECT permission on the configured trip snapshot.",
    cause,
  );
};

export const makeTaxiSnapshot = (
  warehouse: typeof Warehouse.Service,
  tripSnapshotTable: string,
) => {
  const [catalog, schema, table] = tripSnapshotTable.split(".");
  if (Option.isNone(warehouse) || !catalog || !schema || !table)
    return Effect.fail(
      unavailable(
        "warehouse",
        "Set DATABRICKS_WAREHOUSE_ID and TRIP_SNAPSHOT_TABLE to connect the NYC taxi dataset.",
      ),
    );

  const { sql, queries } = warehouse.value;
  // Databricks can parse WHERE (predicate) as a column alias list on an unaliased table.
  const snapshot = sql`${sql(catalog)}.${sql(schema)}.${sql(table)} AS snapshot`;
  const source = dataset(sql, {
    table: snapshot,
    predicates: (filters: Filters) => {
      const input = tripInput(filters);
      return tripPredicates.map(([key, field, op]) => {
        const value = input[key];
        if (value === null) return false;
        const column = sql(field);
        if (op === "eq") return sql`${column} = ${value}`;
        const bound = sql`CAST(${value} AS TIMESTAMP_NTZ)`;
        return op === "gte"
          ? sql`${column} >= ${bound}`
          : sql`${column} <= ${bound}`;
      });
    },
  });
  return Effect.succeed({
    sql,
    location: { catalog, schema, table },
    source,
    ...queries({
      deniedMessage:
        "These trips are under lock. You need permission to read trip data.",
      unavailable: taxiQueryUnavailable,
    }),
  });
};

export type TaxiSnapshot = ReturnType<typeof makeTaxiSnapshot>;
