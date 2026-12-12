# Effective Query

Build a typed report over logical relations, then supply those relations with data sources and run it on PostgreSQL, DuckDB, or Apache Spark SQL.

If you used [ehwhat](https://github.com/dsiem/ehwhat/tree/6bc88b4035bde9f5fcd442b1f35eb1138319bafb), update your imports to `@effective-analytics/query` and `@effective-analytics/query/duckdb`.
Inside this workspace, add `"@effective-analytics/query": "workspace:*"` to your app's dependencies.

## Development

Run `pnpm install --frozen-lockfile` and `pnpm --filter @effective-analytics/sql-warehouse run build` at the repository root. Run the commands
in this guide from `packages/query`. The library exports ESM and TypeScript
declarations as `@effective-analytics/query`. Use `pnpm typecheck` for Effect diagnostics.

To include the local Apache Spark integration test, set `SPARK_TEST_PYTHON` to a Python interpreter with PySpark 4 installed and run `pnpm test`. The interpreter must be able to start a local Spark session.

## Run your first query

Use `compute.run` to plan and execute a read in one Effect.

```ts
const users = Q.values({ name: Scalar.text }, [{ name: "Mei" }]);
const readUsers = compute.run(users);
```

Yield `readUsers` inside `Effect.gen` to get the rows. If the query declares named parameters, pass their values in an object such as `compute.run(query, { limit: 5 })`.

Run the example on embedded PostgreSQL.

```sh
pnpm quickstart
```

The example prints `[ { name: 'Mei' } ]`. [Quickstart source](test/quickstart.ts)

`compute.run` plans the query each time the Effect runs. To inspect the SQL or reuse a plan across inputs, call `compute.plan` and `compute.execute` separately. [Plans and resources](#plans-and-resources)

Build up from a parameterized read to providers, joins, reusable plans, and writes in the [step-by-step walkthrough](examples/walkthrough.md).

## Try the interactive playground

Run the lessons in your browser. [Open the playground on GitHub Pages](https://dsiem.github.io/effective-analytics/query/)

From the package directory, start the playground and open the local URL printed by Vite.

```sh
pnpm run build
pnpm --filter @effective-analytics/query-playground dev
```

Change a row limit, switch between inline rows and a table, toggle the order filter in the tenant leaderboard, or count orders by tenant. Open **Inspect plan** to see the SQL, parameters, and source bindings. In **Plan and execute**, inspect the plan before running the query, then choose different limits to execute the same plan. PostgreSQL runs in a browser worker.

See the [playground guide](../../apps/query-playground/README.md) for browser tests and static builds.

The GitHub Actions workflow publishes the build to GitHub Pages on pushes to `main`. For initial setup, select **GitHub Actions** as the source in **Settings → Pages**.

## Rank users by order count

Who placed the most orders in the west tenant? Ravi has two west orders. Mei has one west order and one east order. If the report filters only the users, Mei ties Ravi and wins on her lower user ID. Filtering the orders before counting gives the correct ranking.

```ts
// { tenantId: "west", limit: 2 }
[
  { userId: 8, name: "Ravi", orderCount: 2n },
  { userId: 2, name: "Mei", orderCount: 1n },
];
```

The leaderboard counts whatever its `Orders` relation supplies. The tenant policy defines which orders count while it still has access to each record’s tenant:

```ts
import { pipe } from "effect";

const tenantId = Q.param("tenantId", Scalar.text);
const ordersForTenant = Provider.bind(
  Orders,
  pipe(
    Q.from(OrderRecords),
    Q.where((order) => Q.eq(order.tenant, tenantId)),
  ),
);
```

The policy filters `Users` with the same parameter. The report can now group orders, join users and break ties by user ID regardless of where the records come from. [Leaderboard source](examples/leaderboard.ts)

## Run the leaderboard

From the package directory, run the example on embedded PostgreSQL. It prints both rankings so you can see which order changed the winner. [Leaderboard test](test/leaderboard.test.ts)

```sh
pnpm run build
pnpm exec node --import tsx --test --test-name-pattern="the order provider" test/leaderboard.test.ts
```

## Supply your own relations

Import the declaration values from the module that defines the report. The bare `leaderboard` needs `Users` and `Orders`. Supply both when your input already contains the users and orders to rank.

```ts
import { pipe } from "effect";
import { Provider, Q } from "@effective-analytics/query";
import { leaderboard, Orders, Users } from "./leaderboard.js";

const sources = Provider.merge(
  Provider.bind(
    Users,
    Q.values(Users.fields, [{ id: 8, name: "Ravi" }], [["id"]]),
  ),
  Provider.bind(Orders, Q.values(Orders.fields, [{ userId: 8 }])),
);
const report = pipe(leaderboard, Q.provide(sources));
// Q.Input<typeof report> requires only limit.
```

To reuse the same tenant policy across queries, supply its record sources once. This example maps them to tables in the `sales` schema. Physical field names must match the column names exactly. Use `Q.select` in a provider to rename columns.

```ts
import { pipe } from "effect";
import { Provider, Q } from "@effective-analytics/query";
import {
  leaderboard,
  OrderRecords,
  tenantPolicy,
  UserRecords,
} from "./leaderboard.js";

const users = Q.source("commerce", ["sales", "users"], UserRecords.fields, [
  ["id"],
]);
const orders = Q.source("commerce", ["sales", "orders"], OrderRecords.fields);
const records = Provider.merge(
  Provider.bind(UserRecords, Q.table(users)),
  Provider.bind(OrderRecords, Q.table(orders)),
);
const tenantTables = Provider.provide(tenantPolicy, records);
const query = pipe(leaderboard, Q.provide(tenantTables));
// Q.Needs<typeof query> is never. Execution takes { tenantId, limit }.
```

`Provider.merge` puts independent bindings side by side. `Provider.provide(policy, records)` supplies dependencies inside the policy and exports the policy’s bindings. Here, any query that needs `Users` or `Orders` can use `tenantTables`. A query that also reads `OrderRecords` directly must supply that relation separately.

## Run on your PostgreSQL database

To run the fixture against your own PostgreSQL database, set `DATABASE_URL` to a database named `reports`. Save this file beside `examples/leaderboard.ts` as `run.ts`. The fixture supplies the rows in the SQL statement, so an empty database works.

```ts
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Layer } from "effect";
import { Compute, postgresCapabilities } from "@effective-analytics/query";
import { fixtureLeaderboard, ReportingCompute } from "./leaderboard.js";

const report = fixtureLeaderboard(
  [
    { id: 2, name: "Mei", tenant: "west" },
    { id: 8, name: "Ravi", tenant: "west" },
  ],
  [
    { userId: 2, tenant: "east" },
    { userId: 2, tenant: "west" },
    { userId: 8, tenant: "west" },
    { userId: 8, tenant: "west" },
  ],
);

const ReportingLive = Compute.layer(ReportingCompute, {
  database: "reports",
  target: {
    id: "reports",
    access: "read-only",
    capabilities: postgresCapabilities,
    domains: [{ domain: "commerce", database: "reports" }],
  },
}).pipe(
  Layer.provide(PgClient.layerConfig({ url: Config.Redacted("DATABASE_URL") })),
);

const program = Effect.gen(function* () {
  const compute = yield* ReportingCompute;
  return yield* compute.run(report, { tenantId: "west", limit: 2 });
});
console.log(
  await Effect.runPromise(program.pipe(Effect.provide(ReportingLive))),
);
```

Run `pnpm exec node --import tsx examples/run.ts` after the build above. To read `public.users` and `public.orders`, import `boundLeaderboard` from the example and pass it to `compute.plan`.

## Run on DuckDB

Install the native Node.js client with `pnpm add @duckdb/node-api@2.0.1-r.1`. Import `makeClient` from `@effective-analytics/query/duckdb` and select the DuckDB dialect on your compute target. This example opens an in-memory database and prints `[{ name: "Mei" }]`.

```ts
import { Effect } from "effect";
import {
  Compute,
  Q,
  Scalar,
  duckdbCapabilities,
} from "@effective-analytics/query";
import { makeClient } from "@effective-analytics/query/duckdb";

const rows = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* makeClient();
      const compute = Compute.make(sql, {
        database: "memory",
        target: {
          dialect: "duckdb",
          id: "reports",
          access: "read-only",
          capabilities: duckdbCapabilities,
          domains: [],
        },
      });
      return yield* compute.run(
        Q.values({ name: Scalar.text }, [{ name: "Mei" }]),
      );
    }),
  ),
);
console.log(rows);
```

For a file, use `makeClient("reports.duckdb")` and set `database` to the catalog name returned by `SELECT current_database()` (normally `reports` for this filename). To query a table, map its domain to that database and use the schema and table name in `Q.source`, such as `["main", "orders"]`. For read-only file access, pass `{ access_mode: "READ_ONLY" }` as the second argument to `makeClient`. The Effect scope closes the database and releases the file.

To provide the SQL client to an Effect service, import `layer as duckdbLayer` from `@effective-analytics/query/duckdb` and use `Compute.layer(Reports, config).pipe(Layer.provide(duckdbLayer()))`. The layer accepts the same path and options as `makeClient` and owns the database scope.

For an Effect service built with `Compute.layer`, use `Compute.Compute<"reports", "duckdb">` as its service type. Plans carry both the target ID and the dialect. DuckDB requires a binary database default collation for fixture keys and uses binary comparisons on physical text columns.

DuckDB binds `Scalar.numeric` parameters and literals as `DECIMAL(28,9)`. Inputs must be finite and fit exactly within 19 integer and nine fractional digits. Numeric results decode to strings with the result column's scale. Decimal division returns nine fractional digits. Intermediate decimal calculations must fit DuckDB’s 38-digit precision limit. Physical `DECIMAL(p,s)` columns retain their declared scale, and inserts fail if a value would round. When two decimal scales differ, `Q.coalesce` fails if DuckDB’s common type would round the selected value. Integer division truncates toward zero.

Run returning inserts outside an existing DuckDB transaction. Compute owns the transaction so it can roll back a failed decode or cardinality check. Use `compute.write` for inserts inside a caller-owned transaction.

`compute.stream` reads incrementally on a dedicated DuckDB connection. On a reserved connection or inside a transaction, DuckDB materializes the query result before delivering it in chunks. This lets the consumer run another query on the same connection between rows.

## Run a report on a Databricks SQL warehouse

Install the optional peer `@effective-analytics/sql-warehouse`. Given a
`DatabricksClient` named `sql`, map each logical domain to a catalog. The
adapter defaults to read-only Spark SQL and uses the client's credentials,
deadlines and cancellation behavior.

```ts
import { Effect } from "effect";
import { Provider, Q, Scalar } from "@effective-analytics/query";
import * as Databricks from "@effective-analytics/query/databricks";

const warehouse = Databricks.make(sql, { catalogs: { taxi: "workspace" } });
const Trips = Q.relation("Trips", {
  pickup_zip: Scalar.nullable(Scalar.text),
});
const counts = Q.from(Trips).pipe(
  Q.groupCount(
    (trip) => ({ zip: Q.coalesce(trip.pickup_zip, "Unknown") }),
    "trips",
  ),
);
const zones = Q.provide(
  counts,
  Provider.table(Trips, "taxi", ["demo", "trips"]),
);

const read = Effect.gen(function* () {
  const reports = yield* warehouse.prepare({ zones });
  return yield* reports.zones.all();
});
```

For a one-off read, use `warehouse.run(zones)`. For repeated reads, run
`prepare` once and keep the returned reports. Call `.all(input)` for a list
or `.exactlyOne(input)` when the query must return one row. Omit the argument
when there are no parameters. Inspect `.plan.sql` and `.plan.explanation` on
each report. Preparation binds execution to the compute that planned it.

Spark and Databricks share one catalog lookup per qualified table within
each preparation. Every report checks its own source declarations. Prepare
again to pick up schema changes. The lower-level `planTogether` also accepts
commands and returns plans for explicit execution. Pass a full Spark target
to `Databricks.make` to configure access and capabilities explicitly.

Use this adapter for bounded reports. It collects inline JSON results and
fails on truncation. For exports and paged reads use the warehouse client's
Arrow and JSON page APIs. See [Taxi Workbench](../../docs/databricks-query.md)
for independent plan and response caches and a statement budget.

## Run a query on Apache Spark SQL

Use `Spark.make` with a Spark 4.x session. The executor receives a SQL statement and a map of named parameters and returns an Effect containing the result rows. For example, with an open session from the Databricks SQL driver for Node.js, pass the map as `namedParameters`. [Driver parameter binding](https://github.com/databricks/databricks-sql-nodejs/blob/main/CHANGELOG.md)

```ts
import { Effect, pipe } from "effect";
import {
  Q,
  Scalar,
  Spark,
  sparkCapabilities,
} from "@effective-analytics/query";

const compute = Spark.make(
  (sql, namedParameters) =>
    Effect.tryPromise(async () => {
      const operation = await session.executeStatement(sql, {
        namedParameters,
      });
      try {
        return await operation.fetchAll();
      } finally {
        await operation.close();
      }
    }),
  {
    dialect: "spark",
    id: "reports",
    access: "read-only",
    capabilities: sparkCapabilities,
    domains: [{ domain: "sales", database: "spark_catalog" }],
  },
);

const users = Q.values({ id: Scalar.int8 }, [{ id: 9007199254740993n }]);
const byId = pipe(
  users,
  Q.where((row) => Q.eq(row.id, Q.param("id", Scalar.int8))),
);
const rows = await Effect.runPromise(
  compute.run(byId, { id: 9007199254740993n }),
);
// [{ id: 9007199254740993n }]
```

For a PySpark session, pass the statement and parameters to `spark.sql(statement, args=parameters)`. Return each result row as a dictionary. [Live integration test](test/spark-live.test.ts) · [SparkSession.sql](https://spark.apache.org/docs/4.0.2/api/python/reference/pyspark.sql/api/pyspark.sql.SparkSession.sql.html)

`plan`, `planDynamic`, `run`, `execute`, and `exactlyOne` work with Spark reads. A read-write target also supports `write` for `INSERT INTO … SELECT`. PostgreSQL and DuckDB also support returning inserts and streaming. Spark uses its native decimal arithmetic. Numeric parameters and fixture values must fit `DECIMAL(38,18)` exactly. Bigints decode to JavaScript `bigint` and decimals decode to strings.

For physical sources, the domain’s `database` names the Spark catalog. For example, `Q.source("sales", ["default", "orders"], fields)` reads `spark_catalog.default.orders` with the configuration above. Planning checks column types, nullability, and binary text collation against Spark catalog metadata. Use nullable descriptors for columns the catalog reports as nullable. Spark can verify declared keys on fixtures. Physical key declarations fail planning because the catalog cannot establish enforced uniqueness.

## Calculate a summary by region

The following query keeps sales of one to ten units and returns the total value and price range for each region.

```ts
import { pipe } from "effect";

const sales = Q.values(
  { region: Scalar.text, units: Scalar.int4, price: Scalar.int4 },
  [
    { region: "west", units: 2, price: 12 },
    { region: "west", units: 1, price: 9 },
  ],
);
const eligible = pipe(
  sales,
  Q.where((s) => Q.between(s.units, 1, 10)),
);
const summary = Q.aggregate(
  eligible,
  (s) => ({ region: s.region }),
  ({ key, rows }) => ({
    region: key.region,
    total: rows.sum((s) => Q.multiply(s.units, s.price)),
    spread: Q.subtract(
      rows.max((s) => s.price),
      rows.min((s) => s.price),
    ),
  }),
);
// yield* compute.run(summary) → [{ region: "west", total: 33n, spread: 3 }]
```

The final callback chooses the output fields. Use `key` to project grouping expressions and a `rows` selector to build each aggregate argument. Pass `() => ({})` as the grouping callback for a global summary. It returns one row even when the input is empty. A keyed summary over empty input returns zero rows. Use `Q.where` on the summary to filter groups.

| Aggregate                                  | Result                                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `rows.count()` or `rows.count(selector)`   | A `bigint` counting all rows or all non-null selected values, respectively                |
| `rows.sum(selector)`                       | A `bigint` for `int4`, a decimal string for `int8` or `numeric`, a number for `double`    |
| `rows.avg(selector)`                       | A number for `double`, a decimal string for integer and decimal inputs                    |
| `rows.min(selector)`, `rows.max(selector)` | A value decoded with the input column's codec for text, date, timestamp and numeric types |

Aggregates with a selector skip null inputs. When the selector yields no non-null values, `count(selector)` returns `0n` and the other value aggregates return `null`.

### Compare several breakdowns

Use `Q.aggregate` to group by a combination of keys. Use `Q.breakdowns` to
group by each key independently in one statement. For example, the following
query counts sales by region and separately by price.

```ts
const measures = (rows: Q.AggregateRows<typeof sales>) => ({
  sales: rows.count(),
  units: Q.coalesce(
    rows.sum((sale) => sale.units),
    0n,
  ),
});
const groups = eligible.pipe(
  Q.breakdowns(
    (sale) => ({ region: sale.region, price: sale.price }),
    measures,
  ),
);
const total = eligible.pipe(
  Q.aggregate(
    () => ({}),
    ({ rows }) => measures(rows),
  ),
);
```

Each group has a `dimension` label (`"region" | "price"`), both keys and
the measures. Inactive keys are null. Read the label to distinguish a real
null group from an inactive key. Use at least one key and distinct names
for keys, measures and the reserved `dimension` field. Empty input yields
no groups and one total. Add `Q.orderBy` when order matters.

The planner emits `GROUP BY GROUPING SETS`. Every group computes every
measure. Separate reports can be cheaper when their inputs or measures
differ substantially. Preparing several queries keeps them separate.

## Outer joins and set operations

`Q.leftJoin`, `Q.rightJoin` and `Q.fullJoin` take the same predicate and projection callbacks as `Q.innerJoin`. The predicate sees each input's original fields. In the projection, columns from a missing row are nullable, and `Q.isNull` can test them.

```ts
import { pipe } from "effect";

const directory = Q.leftJoin(
  users,
  teams,
  (user, team) => Q.eq(user.teamId, team.id),
  (user, team) => ({ user: user.name, team: team.name }),
);
const teamNames = pipe(
  directory,
  Q.select((row) => ({ name: row.team })),
  Q.distinct,
);
```

`Q.distinct(query)` removes duplicate rows across all visible fields. `Q.union(left, right)` returns rows from either input, `Q.intersect(left, right)` returns rows present in both, and `Q.except(left, right)` returns left rows absent from the right. All three return distinct rows. All three engines compare stored values and treat nulls as equal for duplicate removal. Apply `Q.orderBy` to the result when order matters.

Set operands must expose the same field names, SQL types and storage representations. Fields line up by name, so their declaration order can differ. `Q.union` also requires the same underlying codec for each pair of fields and admits null wherever either input admits it. `Q.intersect` and `Q.except` keep the left input's descriptors. Use `Q.select` to align names and `Q.reinterpret` to choose a shared codec when the stored values support it.

## Scalar expressions

| Operation                      | Constructors                                                                                                                                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Boolean logic                  | `Q.and`, `Q.or`, `Q.not`                                                                                                                                                           |
| Comparison                     | `Q.eq`, `Q.ne`, `Q.lt`, `Q.lte`, `Q.gt`, `Q.gte`                                                                                                                                   |
| Range, membership, and pattern | `Q.between(value, low, high)` includes both endpoints. `Q.inList(value, choices)` tests membership. `Q.like(value, pattern)` accepts SQL text patterns with `%` and `_` wildcards. |
| Arithmetic                     | `Q.add`, `Q.subtract`, `Q.multiply`, `Q.divide`, `Q.mod`                                                                                                                           |
| Timestamp                      | `Q.dateOf(value)`, `Q.hour(value)`, `Q.timestampDiffSeconds(start, end)`                                                                                                           |
| Null fallback                  | `Q.coalesce(value, fallback)`                                                                                                                                                      |

Comparisons, ranges, membership tests, and `LIKE` take an expression first. You can pass direct values in the remaining positions, as in `Q.eq(row.tenant, "west")`, `Q.between(row.units, 1, 10)`, and `Q.like(row.name, "M%")`. The first expression's codec checks and encodes each direct value as a bound SQL argument. Direct values can be strings, numbers, bigints, booleans, or null, as allowed by that codec. Use `Q.literal` for object-valued codecs or to supply an explicit codec. Use `Q.param` for named inputs supplied at execution.

SQL predicates can evaluate to unknown, which decodes as `null`. Filters keep only true rows. Use `Q.isNull(row.field)` to test for SQL null. A dynamically assembled list of predicates can be spread into `Q.and(...filters)` or `Q.or(...filters)`. With no operands, `Q.and()` yields true and `Q.or()` yields false. With one operand, both preserve its SQL truth value, including null. An empty membership list yields false.

`Scalar.date` accepts calendar dates in `YYYY-MM-DD` format.
`Scalar.timestamp` represents a local wall clock without a time zone
(`TIMESTAMP_NTZ` on Spark). Use `YYYY-MM-DD HH:mm:ss` with optional fractional
seconds up to six digits. SQL engines may omit trailing fractional zeros.
`Q.dateOf(row.pickup)` extracts the calendar date and preserves nullability.
Use ISO date output on PostgreSQL.

`Scalar.double` supports finite floating-point values, comparisons and
aggregates. Use `Scalar.numeric` for exact decimals. Use `Q.divide` for floating-point division.

Arithmetic takes expressions such as columns, `Q.literal`, or `Q.param` with `int4`, `int8`, or `numeric` codecs. Mixed operands use the wider SQL type. Integer division truncates toward zero.

`Q.divide` accepts a `double` expression and either another `double` or a number, as in `Q.divide(seconds, 60)`. Both forms return a `double`. It does not mix `double` with exact numeric types. A null operand produces null.

`Q.hour(timestamp)` returns the wall-clock hour from 0 to 23 as `int4`. `Q.timestampDiffSeconds(start, end)` returns elapsed whole seconds as `double`, truncating fractional seconds toward zero. For example, a difference of -1.9 seconds returns -1. Both operations preserve null inputs and use timestamps without time zones.

`Q.coalesce(value, fallback)` returns the first non-null value. A plain fallback such as `0` or `"Unknown"` binds as a literal of the first expression’s built-in type. Two expressions must have the same canonical SQL type and storage representation. The result uses that type's built-in codec and is non-nullable when either expression is non-nullable. A non-null default therefore removes null from the result type:

```ts
const trips = Q.values(
  {
    pickup: Scalar.timestamp,
    dropoff: Scalar.timestamp,
  },
  [{ pickup: "2024-02-29 23:59:59.9", dropoff: "2024-03-01 00:00:01.1" }],
);
const duration = Q.aggregate(
  trips,
  () => ({}),
  ({ rows }) => ({
    seconds: Q.coalesce(
      rows.avg((trip) => Q.timestampDiffSeconds(trip.pickup, trip.dropoff)),
      0,
    ),
  }),
);
// yield* compute.run(duration) → [{ seconds: 1 }]
```

Keep DuckDB’s `error_on_division_by_zero` and Spark’s `spark.sql.ansi.enabled` set to `true` so integer division and remainder raise an error for a non-null dividend and a zero divisor, as PostgreSQL does.

`Q.take` accepts a non-nullable expression with the canonical `int4` or `int8` representation. For a 64-bit row limit, use `Q.param("limit", Scalar.int8)` and pass a value such as `{ limit: 5n }`. Spark limits must fit a signed 32-bit integer.

## Query and provider contracts

Use `query.pipe(...steps)` or Effect's `pipe(query, ...steps)` to compose a read. Pass `Q.where`, `Q.select`, `Q.groupCount`, `Q.orderBy`, and `Q.provide` as pipeline steps. Each callback sees the fields from the preceding step.

```ts
import { Provider, Q, Scalar } from "@effective-analytics/query";

const Users = Q.relation("Users", { id: Scalar.int4, name: Scalar.text });
const rows = Q.values(Users.fields, [{ id: 1, name: "Mei" }]);
const namesById = Q.from(Users).pipe(
  Q.where((user) => Q.eq(user.id, Q.param("id", Scalar.int4))),
  Q.select((user) => ({ name: user.name })),
  Q.provide(Provider.bind(Users, rows)),
);
// yield* compute.run(namesById, { id: 1 }) → [{ name: "Mei" }]
```

- `Q.select`, `Q.where`, `Q.innerJoin`, `Q.groupCount`, `Q.orderBy` and `Q.take` construct inspectable syntax. Each callback runs once against symbolic columns. The join's projection names the result fields. Choose a single literal name for the count field. If a computed group key has the same name, planning fails with a `PlanningError` at that key. An empty grouping key produces a global count, including zero on empty input.
- `Scalar.int4`, `Scalar.int8`, `Scalar.numeric`, `Scalar.text` and `Scalar.bool` describe SQL values alongside `Scalar.date`, `Scalar.timestamp` and `Scalar.double`. `Scalar.numeric` reads and writes exact decimal strings. `Scalar.nullable` admits SQL null. `Q.isNull` tests for null.
- `Scalar.make(sqlType, schema)` adds an application codec. For `int8` the wire representation is decimal text, preserving the full signed 64-bit range. Parameter encoders and result decoders run in the caller's Effect context. Keep object-valued literals immutable when using custom codecs.
- A custom scalar has its own storage representation. Reuse its declaration for provider fields, SQL equality and insert targets. Two codecs can explicitly declare the same representation with the third argument to `Scalar.make`. For example, a string refinement that preserves PostgreSQL text can pass `Scalar.text.representation`. Sharing a representation asserts that equal application values have compatible stored meanings. Use a provider projection to convert values that use a different encoding. To deliberately read the existing SQL value in a different representation, project `Q.reinterpret(row.field, destination)`. The SQL type must match and the destination must admit any source nulls. The expression leaves the stored value intact. Nullable descriptors retain their column's representation. They handle SQL null before invoking the wrapped codec, so a custom fallback cannot turn a missing outer-join value into an application value.
- `Q.Input<typeof query>`, `Q.Row<typeof query>` and `Q.Needs<typeof query>` expose inferred contracts. Reuse a parameter declaration wherever its value is shared. The planner reports independent declarations with the same parameter name. If the query is chosen at runtime, supply the inputs and codec services needed by every possible branch.
- Export a logical relation declaration and import that same value in its consumers and providers. For a dynamic display name, or when two modules use the same display name, give each declaration its own named `const id = Symbol("Users")` as the fourth argument to `Q.relation("Users", fields, keys, id)`. TypeScript requires a literal name or a unique symbol at declaration. If a caller later widens those types or chooses a provider at runtime, its input contract conservatively includes every possible binding.
- Only reachable provider implementations introduce execution parameters, features and SQL.
- Field declarations and projections use their own enumerable string keys as SQL column names. A property declared as `0` has the SQL name `"0"` in keys, projections, and set operations. The query ignores symbol-keyed metadata when inferring and decoding rows.
- When a scalar descriptor is chosen at runtime, its literal, fixture, or parameter input must satisfy every possible codec. Narrow the descriptor first to use a value accepted by only one codec.
- Declare keys as lists of field names, such as `[["tenant", "id"]]`. Planning checks required key evidence through each substitution. The runtime checks fixture keys after encoding their rows. A key projected under two names can be witnessed by either name. Plan explanations list representative minimal keys. The planner can prove other requested combinations without enumerating every possible composite key.

## Plans and resources

`compute.plan(query)` requires `Q.Needs<typeof query>` to be `never`. If TypeScript cannot establish which relations a dynamically assembled query supplies, use `compute.planDynamic(query)`. Both methods run the same planner and return the same typed plan.

The planner checks binders, capabilities and source access, then generates parameterized SQL. The compute validates the plan’s physical source declarations against its engine’s catalog. Read `plan.sql` and `plan.explanation` to see the target, binding paths, parameters, capabilities, sources, keys, ordering and cardinality. A `PlanningError` includes the operator path that caused it.

Each application service declares its compute role, as `ReportingCompute` does in the leaderboard example. The Layer preserves that target in the plan type, and its instance checks ownership at execution. Construct the compute with a client whose connections serve the configured database. Targets default to PostgreSQL when the dialect is omitted. The domain-to-database mapping is deployment configuration. Each plan describes a physical table once and checks every declaration against its columns, types, and nullability. PostgreSQL and DuckDB also verify declared keys against enforced uniqueness constraints. Spark rejects declared physical keys because its catalog cannot establish that guarantee. PostgreSQL text columns must use the database's default collation, DuckDB uses binary comparisons, and Spark requires `UTF8_BINARY`. Replan after schema or deployment changes.

When a query uses the same repeatable fixture-backed relation more than once in one provider scope, the planner emits one common table expression. This also applies when one join input uses the fixture directly and the other reaches it through a provider, in either join order. Physical scans execute at each use because database row policies can change the result of a scan. A limit with tied or unspecified ordering also makes its own choice at each use. The explanation records its definition and use paths. Named parameters encode once per execution. Custom literals and fixture codecs encode once per occurrence, even when a query object is reused.

| Operation                                     | Behavior                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compute.run(query, input?)`                  | Plans and executes a read. Pass the input object when the query declares parameters.                                                              |
| `compute.prepare({ name: query })`            | Returns named reads with `.all(input?)`, `.exactlyOne(input?)` and `.plan`. Inputs are required for parameterized reads.                          |
| `compute.execute(plan, input)`                | Returns decoded rows for a read or a returning insert. A returning insert decodes its rows before its transaction can commit.                     |
| `compute.exactlyOne(plan, input)`             | Requires one result row. A returning insert rolls back if the count or decoder fails. PostgreSQL uses a savepoint inside an existing transaction. |
| `compute.write(plan, input)`                  | Executes an insert without `RETURNING` and returns void. Row consumption methods reject this kind of plan before execution.                       |
| `compute.stream(plan, input)`                 | Streams a read under the driver's resource scope.                                                                                                 |
| `Q.insertInto(target, input, returning?)`     | Constructs an insert over a read. Use `Q.provide` on the finished statement to supply logical relations.                                          |
| `compute.plan(query, { singleDomain: true })` | Restricts the statement to one configured source-domain label. Inserts always apply this policy.                                                  |

A report that runs on any of the three engines can accept `Compute.QueryOperations`. Plan and execute on the compute passed by the caller. Type inference carries its driver errors and the query’s parameter and row types through the function.

```ts
import { pipe } from "effect";

const scores = Q.values({ score: Scalar.int4 }, [{ score: 3 }, { score: 7 }]);
const highScores = pipe(
  scores,
  Q.where((row) => Q.gte(row.score, Q.param("minimum", Scalar.int4))),
);

function readScores<T extends string, D extends Compute.Dialect, E>(
  compute: Compute.QueryOperations<T, D, E>,
  minimum: number,
) {
  return Effect.gen(function* () {
    const plan = yield* compute.plan(highScores);
    return yield* compute.execute(plan, { minimum });
  });
}
```

A read plan holds no connection between executions. Reuse it with the compute instance that created it. On PostgreSQL and DuckDB, executing the plan inside the same SQL client's `withTransaction` reads through that transaction's connection.

An insert takes one or more fields from the target declaration. Each input field must match the target column's storage representation and satisfy its nullability. The database applies its defaults and constraints to omitted columns. On PostgreSQL and DuckDB, the returning projection can read the inserted values.

If the connection fails during commit, confirm the database outcome before retrying a write.

For an existing caller, pass the application service as the first argument to `Compute.layer`, move inserts without a returning projection to `compute.write`, and rename the `atomic` planning option to `singleDomain`.

### Reuse a plan across requests

Build the reporting Layer once at application startup. With `ReportingCompute`, `ReportingLive`, and `highScores` from the preceding examples, each request only needs to supply a score threshold.

```ts
import { Effect, ManagedRuntime } from "effect";

const runtime = ManagedRuntime.make(ReportingLive);
try {
  const scoresAtLeast = await runtime.runPromise(
    Effect.gen(function* () {
      const compute = yield* ReportingCompute;
      const plan = yield* compute.plan(highScores);
      return (minimum: number) => compute.execute(plan, { minimum });
    }),
  );

  await runtime.runPromise(scoresAtLeast(3)); // both scores
  await runtime.runPromise(scoresAtLeast(7)); // only the score of 7
} finally {
  await runtime.dispose();
}
```

In a server, dispose the runtime at shutdown after requests finish. Independent `Effect.provide(ReportingLive)` calls can build separate compute instances, even with the same target ID and SQL client. Passing a plan between those instances fails with `ExecutionError` and reason `WrongTarget`. When the application rebuilds the service, plan the query again on the new instance.

## Design and verification

The relational tree keeps each filter and limit at its place during provider substitution. Each database evaluates fixtures and tables using the same relational operations. Projection tracks field origins so the planner can answer a provider's uniqueness requirement using any visible alias. This avoids enumerating every composite key when relations are joined.

The shared planner resolves bindings and derives keys, ordering, and cardinality. The SELECT renderer decides which operators can share a query block. For example, a filter applied after a limit needs an outer query so it sees only the selected rows. Each dialect supplies its SQL type names, parameter markers, and arithmetic rules.

The planner uses an explicit stack for nested queries, scalar expressions, and key checks. Each operation recorded in a plan explanation includes its full path. In a long chain of joins, the combined size of those paths grows quadratically with depth.

The plan carries the statement kind and the owning compute instance. A PostgreSQL or DuckDB write with a result contract validates it inside the same transaction. A PostgreSQL or DuckDB compute serves one database. A Spark compute addresses the catalogs configured for its source domains.

From the package directory, run `pnpm test` and `pnpm typecheck`. The default suite runs embedded PostgreSQL and DuckDB locally.
