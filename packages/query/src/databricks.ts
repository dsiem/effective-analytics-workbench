import type { DatabricksClient } from "@effective-analytics/sql-warehouse";
import type { SqlError } from "effect/sql/SqlError";
import type { ReadCell } from "./compute-plans.js";
import { sparkCapabilities, type SparkTarget } from "./planner.js";
import type { Compute } from "./spark.js";
import { type ExecuteOrdered, makeSpark } from "./spark-compute.js";

const inlineCell: ReadCell = (type, value) => {
  if (typeof value !== "string") return value;
  switch (type) {
    case "boolean":
      return value === "true" ? true : value === "false" ? false : value;
    case "int4":
      return /^-?\d+$/.test(value) ? Number(value) : value;
    case "double":
      return /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)
        ? Number(value)
        : value;
    case "text":
    case "int8":
    case "numeric":
    case "date":
    case "timestamp":
      return value;
    default: {
      const exhaustive: never = type;
      return exhaustive;
    }
  }
};

interface Catalogs {
  readonly catalogs: Readonly<Record<string, string>>;
}

type Client = DatabricksClient.DatabricksClient;

/** A catalog mapping selects the read-only Spark defaults. */
export function make(
  client: Client,
  config: Catalogs,
): Compute<"databricks", SqlError>;
export function make<const Target extends string>(
  client: Client,
  config: SparkTarget & { readonly id: Target },
): Compute<Target, SqlError>;
export function make<const Target extends string>(
  client: Client,
  config: Catalogs | (SparkTarget & { readonly id: Target }),
) {
  const execute: ExecuteOrdered<SqlError> = (sql, values) =>
    client.unsafe(
      sql,
      values.map((value) =>
        // The warehouse binder infers BIGINT for integral JS numbers. A finite
        // double outside its safe range must reach the generated CAST as text.
        typeof value === "number" &&
        Number.isInteger(value) &&
        !Number.isSafeInteger(value)
          ? String(value)
          : value,
      ),
    );
  if (!("catalogs" in config)) return makeSpark(execute, config, inlineCell);
  return makeSpark(
    execute,
    {
      id: "databricks",
      dialect: "spark",
      access: "read-only",
      capabilities: sparkCapabilities,
      domains: Object.entries(config.catalogs).map(([domain, database]) => ({
        domain,
        database,
      })),
    },
    inlineCell,
  );
}
