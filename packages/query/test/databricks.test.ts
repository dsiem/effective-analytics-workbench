import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Redacted, Schema } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { DatabricksClient } from "@effective-analytics/sql-warehouse";
import { Q, Scalar, sparkCapabilities } from "@effective-analytics/query";
import * as Databricks from "@effective-analytics/query/databricks";

test("the warehouse adapter binds catalog and report parameters and decodes inline cells by planned type", async () => {
  const Submission = Schema.Struct({
    statement: Schema.String,
    parameters: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        type: Schema.String,
        value: Schema.NullOr(Schema.String),
      }),
    ),
  });
  const calls: (typeof Submission.Type)["parameters"][] = [];
  let flag = "false";
  const client = DatabricksClient.make({
    host: "https://workspace.invalid",
    warehouseId: "test",
    accessToken: Effect.succeed(Redacted.make("test")),
    fetch: async (input, init) => {
      const body = Schema.decodeUnknownSync(Submission)(
        await new Request(input, init).json(),
      );
      calls.push(body.parameters);
      const describe =
        body.statement === "DESCRIBE TABLE EXTENDED IDENTIFIER(:p1) AS JSON";
      const row = describe
        ? {
            json_metadata: JSON.stringify({
              columns: [
                {
                  name: "zip",
                  nullable: false,
                  type: { name: "string", collation: "UTF8_BINARY" },
                },
              ],
            }),
          }
        : {
            zip: "00123",
            count: "9007199254740993",
            flag,
            amount: "1.25E2",
            i: "-12",
            exact: "1.200",
            missing: null,
          };
      return Response.json({
        statement_id: "test",
        status: { state: "SUCCEEDED" },
        manifest: {
          format: "JSON_ARRAY",
          total_chunk_count: 1,
          total_row_count: 1,
          schema: { columns: Object.keys(row).map((name) => ({ name })) },
        },
        result: {
          chunk_index: 0,
          row_count: 1,
          data_array: [Object.values(row)],
        },
      });
    },
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* client;
      const defaults = Databricks.make(sql, {
        catalogs: { taxi: "workspace" },
      });
      const rows = Q.values({ zip: Scalar.text }, [{ zip: "01234" }]);
      const target = Q.source("taxi", ["dev", "trips"], rows.fields);
      const denied = yield* Effect.flip(
        defaults.plan(Q.insertInto(target, rows)),
      );
      assert.equal(denied._tag, "PlanningError");
      if (denied._tag === "PlanningError")
        assert.equal(denied.reason, "ReadOnlyTarget");
      assert.equal(calls.length, 0);
      const compute = Databricks.make(sql, {
        dialect: "spark",
        id: "reports",
        access: "read-only",
        capabilities: sparkCapabilities,
        domains: [{ domain: "taxi", database: "workspace" }],
      });
      const trips = Q.table(
        Q.source("taxi", ["dev", "trips"], { zip: Scalar.text }),
      );
      const query = Q.select(trips, (row) => ({
        zip: row.zip,
        count: Q.param("count", Scalar.int8),
        flag: Q.param("flag", Scalar.bool),
        amount: Q.param("amount", Scalar.double),
        i: Q.param("i", Scalar.int4),
        exact: Q.param("exact", Scalar.numeric),
        missing: Q.param("missing", Scalar.nullable(Scalar.bool)),
      }));
      const plan = yield* compute.plan(query);
      const input = {
        count: 9007199254740993n,
        flag: false,
        amount: 125,
        i: -12,
        exact: "1.200",
        missing: null,
      };
      assert.deepEqual(yield* compute.exactlyOne(plan, input), {
        zip: "00123",
        ...input,
      });
      assert.deepEqual(calls[0], [
        { name: "p1", type: "STRING", value: "`workspace`.`dev`.`trips`" },
      ]);

      assert.deepEqual(
        calls[1]?.map(({ name, value }) => [name, value]),
        [
          ["p1", "9007199254740993"],
          ["p2", "false"],
          ["p3", "125"],
          ["p4", "-12"],
          ["p5", "12e-1"],
          ["p6", null],
        ],
      );
      yield* compute.execute(plan, { ...input, amount: 1e25 });
      assert.deepEqual(calls[2]?.[2], {
        name: "p3",
        type: "STRING",
        value: "1e+25",
      });
      flag = "0";
      const failure = yield* Effect.flip(compute.execute(plan, input));
      assert.equal(failure._tag, "ExecutionError");
      assert.equal(calls.length, 4);
    }).pipe(Effect.provide(Reactivity.layer)),
  );
});
