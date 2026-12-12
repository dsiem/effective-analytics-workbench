import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DuckDBConnection,
  DuckDBMaterializedResult,
  DuckDBResult,
} from "@duckdb/node-api";
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Schema,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import {
  Compute,
  Q,
  Scalar,
  duckdbCapabilities,
} from "@effective-analytics/query";
import {
  layer as duckdbLayer,
  makeClient,
} from "@effective-analytics/query/duckdb";
import { checkPortableReport } from "./portable-report.js";
import { fixtureLeaderboard } from "../examples/leaderboard.js";

class Reports extends Context.Service<
  Reports,
  Compute.Compute<"reports", "duckdb">
>()("test/DuckDBReports") {}

const target = {
  dialect: "duckdb",
  id: "reports",
  access: "read-write",
  domains: [{ domain: "sales", database: "memory" }],
  capabilities: duckdbCapabilities,
} as const;
const config = { database: "memory", target };
const setup = Effect.gen(function* () {
  const sql = yield* makeClient();
  return { sql, compute: Compute.make(sql, config) };
});

test("a portable report plans and executes on DuckDB", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(setup, ({ compute }) => checkPortableReport(compute)),
    ),
  ));

test("preparation rejects a returning write before catalog access", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { compute } = yield* setup;
        const items = Q.source("sales", ["main", "items"], { id: Scalar.int4 });
        const insert = Q.insertInto(
          items,
          Q.values(items.fields, [{ id: 1 }]),
          (row) => row,
        );
        // @ts-expect-error Untyped callers cannot prepare a returning write as a report.
        const error = yield* Effect.flip(compute.prepare({ insert }));
        assert.equal(error._tag, "PlanningError");
      }),
    ),
  ));

test("DuckDB stream consumers can use their transaction and roll back its writes", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, compute } = yield* setup;
        yield* sql.unsafe("CREATE TABLE items (id INTEGER NOT NULL)");
        const items = Q.source("sales", ["main", "items"], { id: Scalar.int4 });
        const plan = yield* compute.plan(
          Q.orderBy(Q.table(items), (row) => [Q.asc(row.id)]),
        );
        const transaction = sql.withTransaction(
          Effect.gen(function* () {
            yield* sql.unsafe("INSERT INTO items VALUES (1), (2)");
            const first = yield* compute.stream(plan, {}).pipe(
              Stream.take(1),
              Stream.mapEffect(({ id }) =>
                sql.unsafe("INSERT INTO items VALUES ($1) RETURNING id", [
                  id + 2,
                ]),
              ),
              Stream.runCollect,
              Effect.timeout("5 seconds"),
            );
            assert.deepEqual(first, [[{ id: 3 }]]);
            const reads = yield* Effect.all(
              [
                Stream.runCollect(compute.stream(plan, {})),
                compute.execute(plan, {}),
              ],
              { concurrency: "unbounded" },
            );
            assert.deepEqual(reads[0], [{ id: 1 }, { id: 2 }, { id: 3 }]);
            assert.deepEqual(reads[1], reads[0]);
            return yield* Effect.fail("rollback requested");
          }),
        );
        assert.equal(yield* Effect.flip(transaction), "rollback requested");
        assert.deepEqual(yield* compute.execute(plan, {}), []);
      }),
    ),
  );
});

test("reserved DuckDB reads close each result before starting the next statement", (t) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* makeClient();
        const connection = yield* sql.reserve;
        const run = t.mock.method(DuckDBConnection.prototype, "run");
        const startedAtClose: number[] = [];
        t.mock.method(
          DuckDBMaterializedResult.prototype,
          "closeSync",
          function (this: DuckDBMaterializedResult) {
            DuckDBResult.prototype.closeSync.call(this);
            startedAtClose.push(run.mock.callCount());
          },
        );
        yield* Effect.all(
          [
            connection.execute("SELECT 1", [], undefined),
            connection.executeValues("SELECT 2", []),
            connection.execute("SELECT 3", [], undefined),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepEqual(startedAtClose, [1, 2, 3]);
      }),
    ),
  ));

test("interruption closes a late native result before returning the connection", (t) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* makeClient();
        const connection = yield* sql.reserve;
        const result = yield* connection.executeRaw("SELECT 1", []);
        assert.ok(result instanceof DuckDBMaterializedResult);

        // Deliver a real result on the next microtask, after cancellation wins.
        const run = t.mock.method(
          DuckDBConnection.prototype,
          "run",
          () => Promise.resolve(result),
          { times: 1 },
        );
        const pending = yield* Effect.forkChild(
          connection.executeRaw("SELECT 1", []),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(pending);
        assert.equal(run.mock.callCount(), 1);
        yield* Effect.promise(() =>
          assert.rejects(result.getRows(), /closed|destroyed/i),
        );
        assert.deepEqual(yield* connection.executeValues("SELECT 42", []), [
          [42],
        ]);
      }),
    ),
  ));

test("a reserved DuckDB connection survives failed transforms and interrupted streams", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const connection = yield* sql.reserve;
      const failed = yield* Effect.flip(
        connection.execute("SELECT 1", [], () => {
          throw new Error("invalid row");
        }),
      );
      assert.equal(failed._tag, "SqlError");
      assert.equal(failed.reason.operation, "execute");
      assert.equal(failed.reason.message, "invalid row");

      const reading = yield* Deferred.make<void>();
      const consumer = yield* connection
        .executeStream("SELECT * FROM range(5000)", [], undefined)
        .pipe(
          Stream.runForEach(() =>
            Effect.andThen(Deferred.succeed(reading, undefined), Effect.never),
          ),
          Effect.forkChild,
        );
      yield* Deferred.await(reading);
      yield* Fiber.interrupt(consumer);
      assert.deepEqual(yield* connection.executeValues("SELECT 42", []), [
        [42],
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(duckdbLayer()),
      Effect.timeout("5 seconds"),
    ),
  ));

test("DuckDB reuses a leaderboard plan across inputs and streams through the compute layer", async () => {
  const layer = Compute.layer(Reports, config).pipe(
    Layer.provide(duckdbLayer()),
  );
  const tenant = "O'Reilly";
  const report = fixtureLeaderboard(
    [
      { id: 8, name: "Ravi", tenant },
      { id: 2, name: "Mei", tenant: "east" },
    ],
    [
      { userId: 8, tenant },
      { userId: 8, tenant },
      { userId: 2, tenant: "east" },
    ],
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const compute = yield* Reports;
      const plan = yield* compute.plan(report);
      assert.equal(plan.explanation.dialect, "duckdb");
      assert.ok(!plan.sql.includes(tenant));
      const input = { tenantId: tenant, limit: 1 };
      const expected = [{ userId: 8, name: "Ravi", orderCount: 2n }];
      assert.deepEqual(yield* compute.execute(plan, input), expected);
      assert.deepEqual(
        yield* Stream.runCollect(compute.stream(plan, input)),
        expected,
      );
      assert.deepEqual(
        yield* compute.execute(plan, { tenantId: "east", limit: 2 }),
        [{ userId: 2, name: "Mei", orderCount: 1n }],
      );
    }).pipe(Effect.provide(layer)),
  );
});

test("DuckDB decodes exact integer and decimal arithmetic and rejects lossy inputs", async () => {
  const unit = Q.values({}, [{}]);
  const amount = Q.select(unit, () => ({ n: Q.param("n", Scalar.numeric) }));
  const numbers = Q.values({ n: Scalar.int8 }, [
    { n: 9_007_199_254_740_993n },
    { n: 9_007_199_254_740_994n },
  ]);
  const stats = Q.aggregate(
    numbers,
    () => ({}),
    ({ rows }) => ({
      mean: rows.avg((r) => r.n),
      total: rows.sum((r) => r.n),
    }),
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { compute } = yield* setup;
        const plan = yield* compute.plan(amount);
        assert.deepEqual(
          yield* compute.exactlyOne(plan, {
            n: "-9999999999999999999999999999e-9",
          }),
          {
            n: "-9999999999999999999.999999999",
          },
        );
        for (const n of ["1e19", "1e-10", "NaN", "Infinity"]) {
          const error = yield* Effect.flip(compute.execute(plan, { n }));
          assert.ok(
            error instanceof Compute.ExecutionError && error.reason === "Input",
          );
        }
        assert.deepEqual(yield* compute.run(stats), [
          {
            mean: "9007199254740993.500000000",
            total: "18014398509481987",
          },
        ]);
        const operations = Q.select(unit, () => ({
          integer: Q.divide(
            Q.literal(Scalar.int4, -7),
            Q.literal(Scalar.int4, 2),
          ),
          decimal: Q.divide(
            Q.literal(Scalar.numeric, "1"),
            Q.literal(Scalar.numeric, "3"),
          ),
        }));
        assert.deepEqual(yield* compute.run(operations), [
          { integer: -3, decimal: "0.333333333" },
        ]);
      }),
    ),
  );
});

test("DuckDB returning inserts commit only after cardinality and decoding succeed", async () => {
  const fields = { id: Scalar.int4, name: Scalar.text };
  const names = Q.source("sales", ["main", 'people"list'], fields, [["id"]]);
  const rows = Q.values(fields, [
    { id: 1, name: "Mei" },
    { id: 2, name: "Ravi" },
  ]);
  const returning = Q.insertInto(names, rows, (row) => ({
    ...row,
    tag: Q.param("tag", Scalar.text),
  }));
  const numberAsText = Scalar.make("text", Schema.FiniteFromString);
  const decodeFailure = Q.insertInto(names, rows, (row) => ({
    n: Q.reinterpret(row.name, numberAsText),
  }));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, compute } = yield* setup;
        yield* sql.unsafe(
          `CREATE TABLE "people""list" (id INTEGER PRIMARY KEY, name VARCHAR NOT NULL DEFAULT 'anonymous')`,
        );
        const plan = yield* compute.plan(returning);
        assert.ok(
          (yield* Effect.flip(
            compute.exactlyOne(plan, { tag: "ok" }),
          )) instanceof Compute.CardinalityError,
        );
        const decode = yield* Effect.flip(
          compute.execute(yield* compute.plan(decodeFailure), {}),
        );
        assert.ok(
          decode instanceof Compute.ExecutionError &&
            decode.reason === "Decode",
        );
        const nested = yield* sql.withTransaction(
          Effect.flip(compute.execute(plan, { tag: "ok" })),
        );
        assert.ok(
          nested instanceof Compute.ExecutionError &&
            nested.reason === "SessionConflict",
        );
        assert.deepEqual(yield* compute.run(Q.table(names)), []);
        assert.deepEqual(yield* compute.execute(plan, { tag: "ok" }), [
          { id: 1, name: "Mei", tag: "ok" },
          { id: 2, name: "Ravi", tag: "ok" },
        ]);
        const empty = Q.values(fields, []);
        yield* compute.write(
          yield* compute.plan(Q.insertInto(names, empty)),
          {},
        );
        const namesOnly = Q.select(Q.table(names), (row) => ({
          name: row.name,
        }));
        const both = Q.union(
          namesOnly,
          Q.values({ name: Scalar.text }, [{ name: "Ravi" }]),
        );
        assert.deepEqual(
          yield* compute.run(Q.orderBy(both, (r) => [Q.asc(r.name)])),
          [{ name: "Mei" }, { name: "Ravi" }],
        );
        const partial = Q.take(
          Q.values({ id: Scalar.int4 }, [{ id: 3 }]),
          Q.param("limit", Scalar.int8),
        );
        const insert = yield* compute.plan(
          Q.insertInto(names, partial, (r) => r),
        );
        assert.deepEqual(yield* compute.exactlyOne(insert, { limit: 1n }), {
          id: 3,
          name: "anonymous",
        });
      }),
    ),
  );
});

test("numeric inserts honor the destination column's precision and scale", async () => {
  const prices = Q.source("sales", ["main", "prices"], {
    price: Scalar.numeric,
  });
  const input = Q.select(Q.values({}, [{}]), () => ({
    price: Q.param("price", Scalar.numeric),
  }));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, compute } = yield* setup;
        yield* sql.unsafe("CREATE TABLE prices(price DECIMAL(12,2) NOT NULL)");
        const insert = yield* compute.plan(Q.insertInto(prices, input));
        yield* compute.write(insert, { price: "1.23" });
        assert.equal(
          (yield* Effect.flip(compute.write(insert, { price: "1.235" })))._tag,
          "SqlError",
        );
        assert.deepEqual(yield* compute.run(Q.table(prices)), [
          { price: "1.23" },
        ]);
      }),
    ),
  );
});

test("DuckDB preserves precision across mixed-scale set operands and remainders", async () => {
  const fields = { n: Scalar.numeric };
  const raw = Q.table(Q.source("sales", ["main", "precise"], fields));
  const other = Q.values(fields, [{ n: "1" }]);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, compute } = yield* setup;
        yield* sql.unsafe("CREATE TABLE precise(n DECIMAL(38,25) NOT NULL)");
        yield* sql.unsafe(
          "INSERT INTO precise VALUES (1.0000000000000000000000001)",
        );
        const union = Q.orderBy(Q.union(raw, other), (row) => [Q.asc(row.n)]);
        assert.deepEqual(yield* compute.run(union), [
          { n: "1.0000000000000000000000000" },
          { n: "1.0000000000000000000000001" },
        ]);
        const remainder = Q.select(raw, (row) => ({
          n: Q.mod(row.n, Q.literal(Scalar.numeric, "0.1")),
        }));
        assert.deepEqual(yield* compute.run(remainder), [
          { n: "0.0000000000000000000000001" },
        ]);
      }),
    ),
  );
});

test("a DuckDB file persists after scope exit and supports streaming after reopening read-only", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "effective-query-duckdb-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, "reports.duckdb");
  const source = Q.source("sales", ["main", "numbers"], { n: Scalar.int4 });
  const fileConfig = {
    database: "reports",
    target: { ...target, domains: [{ domain: "sales", database: "reports" }] },
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* makeClient(file);
        yield* sql.unsafe("CREATE TABLE numbers(n INTEGER NOT NULL)");
        yield* sql.unsafe("INSERT INTO numbers SELECT range FROM range(5000)");
      }),
    ),
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* makeClient(file, { access_mode: "READ_ONLY" });
        const compute = Compute.make(sql, fileConfig);
        const query = Q.orderBy(Q.table(source), (r) => [Q.asc(r.n)]);
        const plan = yield* compute.plan(query);
        assert.deepEqual(
          yield* Stream.runCollect(
            compute.stream(plan, {}).pipe(Stream.take(2)),
          ),
          [{ n: 0 }, { n: 1 }],
        );
        assert.equal(yield* Stream.runCount(compute.stream(plan, {})), 5000);
        const insert = Q.insertInto(
          source,
          Q.values(source.fields, [{ n: 5001 }]),
        );
        assert.equal(
          (yield* Effect.flip(compute.plan(insert)))._tag,
          "CatalogError",
        );
      }),
    ),
  );
});

test("nested decimal defaults stay compact and short-circuit in either order", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { compute } = yield* setup;
        const decimal = Scalar.nullable(Scalar.numeric);
        const source = Q.values({ n: decimal }, [{ n: null }, { n: "7" }]);
        const report = Q.select(source, ({ n }) => {
          const defaults = Array.from({ length: 10 }, () => n);
          const fallback = Q.literal(Scalar.numeric, "1.25");
          return {
            left: Q.coalesce(
              defaults.reduce((a, b) => Q.coalesce(a, b)),
              fallback,
            ),
            right: Q.coalesce(
              defaults.reduceRight((a, b) => Q.coalesce(b, a)),
              fallback,
            ),
          };
        });
        const plan = yield* compute.plan(report);
        assert.ok(
          plan.sql.length < 50_000,
          `Unexpected SQL size ${plan.sql.length}`,
        );
        assert.deepEqual(yield* compute.execute(plan, {}), [
          { left: "1.250000000", right: "1.250000000" },
          { left: "7.000000000", right: "7.000000000" },
        ]);
      }),
    ),
  ));

test("decimal coalesce rejects rounding only on the selected branch", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, compute } = yield* setup;
        yield* sql`CREATE TABLE amounts (whole DECIMAL(38,0), fraction DECIMAL(38,18), small DECIMAL(8,2))`;
        const decimal = Scalar.nullable(Scalar.numeric);
        const amounts = Q.table(
          Q.source("sales", ["main", "amounts"], {
            whole: decimal,
            fraction: decimal,
            small: decimal,
          }),
        );
        const forward = Q.select(amounts, (r) => ({
          value: Q.coalesce(r.whole, r.fraction),
        }));
        const reverse = Q.select(amounts, (r) => ({
          value: Q.coalesce(r.fraction, r.whole),
        }));
        yield* sql`INSERT INTO amounts VALUES (NULL, 1.123456789123456789, NULL)`;
        for (const query of [forward, reverse]) {
          const error = yield* Effect.flip(compute.run(query));
          assert.match(String(error.cause), /Inexact decimal conversion/);
        }
        assert.deepEqual(
          yield* compute.run(
            Q.select(amounts, (r) => ({
              value: Q.coalesce(r.small, r.fraction),
            })),
          ),
          [{ value: "1.123456789123456789" }],
        );
        yield* sql`UPDATE amounts SET whole = 7`;
        assert.deepEqual(yield* compute.run(forward), [{ value: "7" }]);
        yield* sql`UPDATE amounts SET whole = NULL, fraction = NULL`;
        assert.deepEqual(yield* compute.run(forward), [{ value: null }]);
      }),
    ),
  );
});
