import {
  sameStorage,
  type Column,
  type ColumnStorage,
  type ScalarOperator,
  type SqlType,
} from "./ir.js";
import { fixedDecimals } from "./numeric.js";
import type { Dialect } from "./planner-contracts.js";
import {
  exactDuckDBDecimal,
  alignDuckDBDecimal,
  duckdbDecimalZero,
} from "./sql-dialect.js";
import * as Scalar from "./scalar.js";

type Operator = ScalarOperator | "eq";
type Resolve = (operands: readonly ColumnStorage[]) => {
  column: Column;
  issue?: string;
};

function result(type: SqlType, nullable: boolean, issue?: string) {
  const column = nullable ? nullableColumns[type] : Scalar.builtins[type];
  return issue ? { column, issue } : { column };
}

const hasNull = (operands: readonly ColumnStorage[]) =>
  operands.some((c) => c.nullable);

function canonical(input: SqlType, output: SqlType): Resolve {
  return (operands) =>
    result(
      output,
      hasNull(operands),
      operands.every((c) => c.sqlType === input && c.representation === input)
        ? undefined
        : `requires canonical ${input} operands`,
    );
}

const comparison: Resolve = (operands) => {
  const first = operands[0];
  return result(
    "boolean",
    operands.length > 1 && hasNull(operands),
    first && operands.every((c) => sameStorage(first, c))
      ? undefined
      : "requires a shared SQL type and storage representation",
  );
};

const arithmetic: Resolve = (operands) => {
  const type = operands.some((c) => c.sqlType === "numeric")
    ? "numeric"
    : operands.some((c) => c.sqlType === "int8")
      ? "int8"
      : "int4";
  return result(
    type,
    hasNull(operands),
    operands.every(isCanonicalNumeric)
      ? undefined
      : "requires canonical int4, int8, or numeric operands",
  );
};

const division: Resolve = (operands) => {
  if (
    operands.every(
      (c) => c.sqlType === "double" && c.representation === "double",
    )
  )
    return result("double", hasNull(operands));
  const exact = arithmetic(operands);
  return exact.issue
    ? { column: exact.column, issue: exact.issue + " or two canonical doubles" }
    : exact;
};

interface Policy {
  readonly resolve: Resolve;
  readonly min: number;
  readonly max: number;
  readonly render: (
    values: readonly string[],
    dialect: Dialect,
    resultType: SqlType,
  ) => string;
}
type BinarySymbol =
  | "="
  | "<>"
  | "<"
  | "<="
  | ">"
  | ">="
  | "~~"
  | "+"
  | "-"
  | "*"
  | "/"
  | "%";
function binary(resolve: Resolve, symbol: BinarySymbol): Policy {
  return {
    resolve,
    min: 2,
    max: 2,
    render: ([left = "", right = ""], dialect, resultType) => {
      if (dialect === "postgres")
        return `(${left} OPERATOR(pg_catalog.${symbol}) ${right})`;
      if (dialect === "duckdb") {
        if (symbol === "~~") return `(${left} LIKE ${right} ESCAPE '\\')`;
        // DuckDB falls back to DOUBLE for some mixed-width DECIMAL remainders.
        if (symbol === "%" && resultType === "numeric") {
          return `(${alignDuckDBDecimal(left, right)} % ${alignDuckDBDecimal(right, left)})`;
        }
        if (symbol === "/" && resultType === "numeric") {
          // decimal_division needs room for the denominator's scale plus
          // the result scale, including when a SUM exposes 38-digit storage.
          const numerator = `${left} + (${right} * ${duckdbDecimalZero})`;
          return `system.main.decimal_division(${numerator}, ${right}, ${fixedDecimals.duckdb.scale})`;
        }
        if (symbol === "/" && resultType !== "double")
          return `(${left} // ${right})`;
      }
      if (symbol === "/" && (resultType === "int4" || resultType === "int8")) {
        const quotient = `(${left} DIV ${right})`;
        return resultType === "int4" ? `CAST(${quotient} AS INT)` : quotient;
      }
      return `(${left} ${symbol === "~~" ? "LIKE" : symbol} ${right})`;
    },
  };
}
function logical(keyword: "AND" | "OR"): Policy {
  const identity = keyword === "AND" ? "TRUE" : "FALSE";
  return {
    resolve: canonical("boolean", "boolean"),
    min: 0,
    max: Infinity,
    render: (values) =>
      values.length < 2
        ? (values[0] ?? identity)
        : `(${values.join(` ${keyword} `)})`,
  };
}
const policies = {
  dateOf: {
    resolve: canonical("timestamp", "date"),
    min: 1,
    max: 1,
    render: ([value]) => `CAST(${value} AS DATE)`,
  },
  hour: {
    resolve: canonical("timestamp", "int4"),
    min: 1,
    max: 1,
    render: ([value], dialect) =>
      `CAST(EXTRACT(HOUR FROM ${value}) AS ${dialect === "postgres" ? "int" : "INT"})`,
  },
  timestampDiffSeconds: {
    resolve: canonical("timestamp", "double"),
    min: 2,
    max: 2,
    render: ([start, end], dialect) => {
      if (dialect === "postgres")
        return `CAST(pg_catalog.trunc(EXTRACT(EPOCH FROM (${end} OPERATOR(pg_catalog.-) ${start}))) AS double precision)`;
      if (dialect === "duckdb")
        return `CAST((date_diff('microseconds', ${start}, ${end}) // 1000000) AS DOUBLE)`;
      return `CAST(timestampdiff(SECOND, ${start}, ${end}) AS DOUBLE)`;
    },
  },
  coalesce: {
    resolve: (operands) => {
      const first = operands[0];
      if (!first) throw new TypeError("coalesce requires operands");
      return result(
        first.sqlType,
        operands.every((c) => c.nullable),
        operands.every(
          (c) => c.sqlType === c.representation && sameStorage(first, c),
        )
          ? undefined
          : "requires matching canonical SQL representations",
      );
    },
    min: 2,
    max: Infinity,
    render: (values, dialect, type) => {
      const result = `COALESCE(${values.join(", ")})`;
      if (dialect !== "duckdb" || type !== "numeric") return result;
      // Infer the common DECIMAL without evaluating the unused fallback.
      const witness = `CASE WHEN FALSE THEN ${result} END`;
      return `COALESCE(${values.map((value) => exactDuckDBDecimal(value, witness)).join(", ")})`;
    },
  },
  and: logical("AND"),
  or: logical("OR"),
  not: {
    resolve: canonical("boolean", "boolean"),
    min: 1,
    max: 1,
    render: ([value]) => `(NOT ${value})`,
  },
  eq: binary(comparison, "="),
  ne: binary(comparison, "<>"),
  lt: binary(comparison, "<"),
  lte: binary(comparison, "<="),
  gt: binary(comparison, ">"),
  gte: binary(comparison, ">="),
  between: {
    resolve: comparison,
    min: 3,
    max: 3,
    render: ([value, lower, upper], dialect) =>
      dialect !== "postgres"
        ? `(${value} BETWEEN ${lower} AND ${upper})`
        : `((${value} OPERATOR(pg_catalog.>=) ${lower}) AND (${value} OPERATOR(pg_catalog.<=) ${upper}))`,
  },
  inList: {
    resolve: comparison,
    min: 1,
    max: Infinity,
    render: (values, dialect) => {
      if (values.length === 1) return `(${values[0]} IS NULL AND FALSE)`;
      const choices = values.slice(1).join(", ");
      return dialect !== "postgres"
        ? `(${values[0]} IN (${choices}))`
        : `(${values[0]} OPERATOR(pg_catalog.=) ANY(ARRAY[${choices}]))`;
    },
  },
  like: binary(canonical("text", "boolean"), "~~"),
  add: binary(arithmetic, "+"),
  subtract: binary(arithmetic, "-"),
  multiply: binary(arithmetic, "*"),
  divide: binary(division, "/"),
  mod: binary(arithmetic, "%"),
} satisfies Record<Operator, Policy>;

const numericColumns = {
  int4: Scalar.int4,
  int8: Scalar.int8,
  numeric: Scalar.numeric,
};
const nullableColumns = {
  text: Scalar.nullable(Scalar.text),
  timestamp: Scalar.nullable(Scalar.timestamp),
  date: Scalar.nullable(Scalar.date),
  double: Scalar.nullable(Scalar.double),
  boolean: Scalar.nullable(Scalar.bool),
  int4: Scalar.nullable(Scalar.int4),
  int8: Scalar.nullable(Scalar.int8),
  numeric: Scalar.nullable(Scalar.numeric),
};
export type BooleanResult<C extends Column> = true extends C["nullable"]
  ? typeof nullableColumns.boolean
  : typeof Scalar.bool;
export type NumericType = keyof typeof numericColumns;
type Promoted<
  A extends NumericType,
  B extends NumericType,
> = A extends "numeric"
  ? "numeric"
  : B extends "numeric"
    ? "numeric"
    : A extends "int8"
      ? "int8"
      : B extends "int8"
        ? "int8"
        : "int4";
type NumericStorage = ColumnStorage & { readonly sqlType: NumericType };
export type NumericResult<
  A extends NumericStorage,
  B extends NumericStorage,
> = true extends A["nullable"] | B["nullable"]
  ? (typeof nullableColumns)[Promoted<A["sqlType"], B["sqlType"]>]
  : (typeof numericColumns)[Promoted<A["sqlType"], B["sqlType"]>];

export function isCanonicalNumeric(
  column: ColumnStorage,
): column is NumericStorage {
  return (
    column.sqlType === column.representation &&
    Object.hasOwn(numericColumns, column.sqlType)
  );
}

export type DateResult<C extends Column> = true extends C["nullable"]
  ? typeof nullableColumns.date
  : typeof Scalar.date;
export type IntResult<C extends Column> = true extends C["nullable"]
  ? typeof nullableColumns.int4
  : typeof Scalar.int4;
export type DoubleResult<C extends Column> = true extends C["nullable"]
  ? typeof nullableColumns.double
  : typeof Scalar.double;
export type CoalesceResult<
  A extends ColumnStorage,
  B extends ColumnStorage,
> = true extends A["nullable"]
  ? true extends B["nullable"]
    ? (typeof nullableColumns)[A["sqlType"]]
    : (typeof Scalar.builtins)[A["sqlType"]]
  : (typeof Scalar.builtins)[A["sqlType"]];
export type Measure = NumericType | "double";

export const sumColumns = {
  double: nullableColumns.double,
  int4: nullableColumns.int8,
  int8: nullableColumns.numeric,
  numeric: nullableColumns.numeric,
} satisfies Record<Measure, Column>;

export function isMeasure(
  column: ColumnStorage,
): column is ColumnStorage & { readonly sqlType: Measure } {
  return (
    column.sqlType === column.representation &&
    Object.hasOwn(sumColumns, column.sqlType)
  );
}

export const averageColumns = {
  ...sumColumns,
  int4: nullableColumns.numeric,
};

export function resolveOperator(
  operator: Operator,
  operands: readonly ColumnStorage[],
) {
  if (!Object.hasOwn(policies, operator))
    return result("boolean", false, "Unknown scalar operator");
  const policy = policies[operator];
  if (operands.length < policy.min || operands.length > policy.max)
    return result(
      "boolean",
      false,
      `${operator} received an invalid number of operands`,
    );
  const resolved = policy.resolve(operands);
  return resolved.issue
    ? { column: resolved.column, issue: `${operator} ${resolved.issue}` }
    : resolved;
}

export function operatorSql(
  operator: Operator,
  values: readonly string[],
  dialect: Dialect,
  resultType: SqlType,
): string {
  return policies[operator].render(values, dialect, resultType);
}
