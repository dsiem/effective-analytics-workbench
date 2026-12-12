import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import {
  Compute,
  Q,
  Scalar,
  Spark,
  sparkCapabilities,
} from "@effective-analytics/query";

const target = {
  id: "reports",
  dialect: "spark",
  access: "read-only",
  domains: [{ domain: "reports", database: "spark_catalog" }],
  capabilities: sparkCapabilities,
} as const;

test("Spark reuses one named binding across a plan and decodes each execution", () => {
  const calls: Spark.Parameters[] = [];
  const spark = Spark.make((sql, args) => {
    calls.push(args);
    assert.equal(sql.match(/:p1\b/g)?.length, 2);
    return Effect.succeed([{ id: args.p1, copy: args.p1 }]);
  }, target);
  const id = Q.param("customer id", Scalar.int8);
  const query = Q.select(Q.values({}, [{}]), () => ({ id, copy: id }));
  const plan = Effect.runSync(spark.plan(query));
  assert.equal(plan.explanation.dialect, "spark");
  assert.deepEqual(
    plan.explanation.parameters.map((p) => p.name),
    ["customer id"],
  );
  for (const value of [0n, 9_007_199_254_740_993n]) {
    assert.deepEqual(
      Effect.runSync(spark.exactlyOne(plan, { "customer id": value })),
      {
        id: value,
        copy: value,
      },
    );
  }
  assert.deepEqual(calls, [{ p1: "0" }, { p1: "9007199254740993" }]);
});

test("Spark rejects inputs that round or violate keys before submitting SQL", () => {
  const spark = Spark.make(
    () => Effect.die("Unexpected SQL execution"),
    target,
  );
  const query = Q.select(Q.values({}, [{}]), () => ({
    n: Q.param("n", Scalar.numeric),
  }));
  const plan = Effect.runSync(spark.plan(query));
  for (const n of [
    "1e20",
    "9e-19",
    "0.1000000000000000001",
    "NaN",
    "-Infinity",
  ]) {
    const error = Effect.runSync(Effect.flip(spark.execute(plan, { n })));
    assert.ok(error instanceof Compute.ExecutionError);
    assert.equal(error.reason, "Input");
    assert.match(error.message, /DECIMAL\(38,18\)/);
  }
  const duplicate = Q.values(
    { n: Scalar.numeric },
    [{ n: "010.00" }, { n: "1e1" }],
    [["n"]],
  );
  assert.match(
    Effect.runSync(Effect.flip(spark.run(duplicate))).message,
    /Duplicate fixture key/,
  );
});

test("Spark enforces plan ownership, access and engine capabilities", () => {
  const execute = () => Effect.succeed([]);
  const spark = Spark.make(execute, target);
  const writable = Spark.make(execute, { ...target, access: "read-write" });
  const rows = Q.values({ n: Scalar.int4 }, [{ n: 1 }]);
  const table = Q.source("reports", ["default", "out"], rows.fields);
  const original = Effect.runSync(spark.plan(rows));
  assert.equal(
    Effect.runSync(Effect.flip(writable.execute(original, {}))).reason,
    "WrongTarget",
  );
  const insert = Effect.runSync(
    Effect.flip(spark.plan(Q.insertInto(table, rows))),
  );
  assert.equal(insert._tag, "PlanningError");
  if (insert._tag === "PlanningError")
    assert.equal(insert.reason, "ReadOnlyTarget");
  const returning = Effect.runSync(
    Effect.flip(writable.planDynamic(Q.insertInto(table, rows, (r) => r))),
  );
  assert.equal(returning._tag, "PlanningError");
  if (returning._tag === "PlanningError")
    assert.equal(returning.reason, "UnsupportedFeature");
  const substituted = Q.select(rows, (r) => ({
    "${spark.sql.shuffle.partitions}": r.n,
  }));
  const identifier = Effect.runSync(Effect.flip(spark.plan(substituted)));
  assert.equal(identifier._tag, "PlanningError");
  if (identifier._tag === "PlanningError")
    assert.equal(identifier.reason, "InvalidIdentifier");
});

test("invalid calendar values, non-finite doubles and duplicate timestamps fail before submission", () => {
  const compute = Spark.make(
    () => Effect.die("Unexpected SQL execution"),
    target,
  );
  const fields = {
    at: Scalar.timestamp,
    day: Scalar.date,
    amount: Scalar.double,
  };
  const valid = { at: "2024-02-29 12:00:00", day: "2024-02-29", amount: 1.5 };
  for (const data of [
    [{ ...valid, day: "2023-02-29" }],
    [{ ...valid, at: "2024-02-29 12:00:00Z" }],
    [{ ...valid, at: "2024-02-29 24:00:00" }],
    [{ ...valid, amount: Infinity }],
    [valid, { ...valid, at: valid.at + ".000" }],
  ]) {
    const report = Q.values(fields, data, [["at"]]);
    const error = Effect.runSync(Effect.flip(compute.run(report)));
    assert.ok(error instanceof Compute.ExecutionError);
    assert.equal(error.reason, "Input");
  }
});

test("joint planning shares observations, checks every declaration and refreshes on retry", async () => {
  let type = "int";
  const calls: string[] = [];
  const compute = Spark.make(
    (_, parameters) =>
      Effect.sync(() => {
        calls.push(String(parameters.p1));
        return [
          {
            json_metadata: JSON.stringify({
              columns: [{ name: "id", type: { name: type }, nullable: false }],
            }),
          },
        ];
      }),
    target,
  );
  const source = (table: string, id: typeof Scalar.int4 | typeof Scalar.int8) =>
    Q.table(Q.source("reports", ["demo", table], { id }));
  const events = source("events", Scalar.int4);
  const conflict = compute.planTogether({
    events,
    other: source("events", Scalar.int8),
  });
  assert.equal(
    (await Effect.runPromise(Effect.flip(conflict)))._tag,
    "CatalogError",
  );
  assert.equal(calls.length, 1);

  const batch = compute.planTogether({
    events,
    copy: events,
    users: source("users", Scalar.int4),
  });
  await Effect.runPromise(batch);
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls).size, 2);
  type = "bigint";
  assert.equal(
    (await Effect.runPromise(Effect.flip(batch)))._tag,
    "CatalogError",
  );
  type = "int";
  await Effect.runPromise(batch);
  assert.equal(calls.length, 6);
});

test("prepared reads retain their compute, input, cardinality and plan options", () => {
  let submissions = 0;
  const compute = Spark.make((_, args) => {
    submissions++;
    return Effect.succeed([{ id: args.p1 }]);
  }, target);
  const source = Q.select(Q.values({}, [{}]), () => ({
    id: Q.param("id", Scalar.int4),
  }));
  const hidden = Symbol("metadata");
  const reports = Effect.runSync(
    compute.prepare(
      { byId: source, 0: source, [hidden]: "metadata" },
      { singleDomain: true },
    ),
  );
  assert.deepEqual(Reflect.ownKeys(reports), ["0", "byId"]);
  assert.equal(submissions, 0);
  assert.equal(reports.byId.plan.explanation.singleDomain, true);
  assert.deepEqual(Effect.runSync(reports.byId.exactlyOne({ id: 8 })), {
    id: 8,
  });
  assert.deepEqual(Effect.runSync(reports[0].all({ id: 10 })), [{ id: 10 }]);
  assert.equal(submissions, 2);
});
