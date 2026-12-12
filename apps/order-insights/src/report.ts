import { Effect, Redacted, Schema, Struct } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import {
  Compute,
  Provider,
  Q,
  Scalar,
  duckdbCapabilities,
} from "@effective-analytics/query";
import * as Databricks from "@effective-analytics/query/databricks";
import {
  Credentials,
  DatabricksClient,
} from "@effective-analytics/sql-warehouse";

const Orders = Q.relation("Orders", {
  o_orderdate: Scalar.nullable(Scalar.date),
  o_orderpriority: Scalar.nullable(Scalar.text),
  o_orderstatus: Scalar.nullable(Scalar.text),
});

const status = Q.param("status", Scalar.text);
const selected = Q.where(Q.from(Orders), (order) =>
  Q.and(
    Q.between(
      order.o_orderdate,
      Q.param("from", Scalar.date),
      Q.param("to", Scalar.date),
    ),
    Q.or(Q.eq(status, "all"), Q.eq(order.o_orderstatus, status)),
  ),
);
const report = Q.groupCount(
  selected,
  (order) => ({
    priority: order.o_orderpriority,
    status: order.o_orderstatus,
  }),
  "orders",
);

export const statuses = {
  O: "Open",
  P: "Partially fulfilled",
  F: "Fulfilled",
};
const Filters = Schema.Struct({
  from: Scalar.date.schema,
  to: Scalar.date.schema,
  status: Schema.Literals(["all", ...Struct.keys(statuses)]),
}).check(Schema.makeFilter(({ from, to }) => from <= to));
export function parseFilters(params: URLSearchParams) {
  return Schema.decodeUnknownOption(Filters)({
    from: params.get("from") ?? "1992-01-01",
    to: params.get("to") ?? "1998-12-31",
    status: params.get("status") ?? "all",
  });
}
export type Filters = typeof Filters.Type;
export type Row = Q.Row<typeof report>;

const priorities = [
  "1-URGENT",
  "2-HIGH",
  "3-MEDIUM",
  "4-NOT SPECIFIED",
  "5-LOW",
];
const fixtures = priorities.flatMap((priority, i) =>
  Array.from({ length: 9 + ((i * 7) % 11) }, (_, j) => ({
    o_orderpriority: priority,
    o_orderdate: `${1992 + (j % 7)}-0${1 + ((i + j) % 9)}-15`,
    o_orderstatus: j % 5 === 0 ? "P" : (j + i) % 3 === 0 ? "O" : "F",
  })),
);

export const localReport = Effect.gen(function* () {
  const { makeClient } = yield* Effect.promise(
    () => import("@effective-analytics/query/duckdb"),
  );
  const compute = Compute.make(yield* makeClient(), {
    database: "memory",
    target: {
      dialect: "duckdb",
      id: "local",
      access: "read-only",
      capabilities: duckdbCapabilities,
      domains: [],
    },
  });
  const { orders } = yield* compute.prepare({
    orders: Q.provide(
      report,
      Provider.bind(Orders, Q.values(Orders.fields, fixtures)),
    ),
  });
  return (input: Filters) => orders.all(input);
});

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} for Databricks mode`);
  return value;
}

export const liveReport = Effect.gen(function* () {
  const workspace = required("DATABRICKS_HOST");
  const host = workspace.includes("://") ? workspace : `https://${workspace}`;
  const accessToken = process.env.DATABRICKS_TOKEN
    ? Effect.succeed(Redacted.make(process.env.DATABRICKS_TOKEN))
    : Credentials.clientCredentials({
        host,
        clientId: required("DATABRICKS_CLIENT_ID"),
        clientSecret: Redacted.make(required("DATABRICKS_CLIENT_SECRET")),
      });
  const client = yield* DatabricksClient.make({
    host,
    warehouseId: required("DATABRICKS_WAREHOUSE_ID"),
    accessToken,
  });
  const compute = Databricks.make(client, { catalogs: { sales: "samples" } });
  const { orders } = yield* compute.prepare({
    orders: Q.provide(
      report,
      Provider.table(Orders, "sales", ["tpch", "orders"]),
    ),
  });
  return (input: Filters) => orders.all(input);
}).pipe(Effect.provide(Reactivity.layer));
