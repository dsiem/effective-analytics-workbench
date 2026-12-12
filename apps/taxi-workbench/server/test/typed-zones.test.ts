import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import {
  Compute,
  duckdbCapabilities,
  Provider,
  Q,
} from "@effective-analytics/query";
import { makeClient } from "@effective-analytics/query/duckdb";
import type { Filters } from "@effective-analytics/taxi-contracts/filters";
import { Trips, snapshotReports, breakdowns } from "../src/taxi/reports.js";
import { tripInput } from "../src/taxi/selection.js";

test("overview reports filter, aggregate and rank trips on a physical DuckDB snapshot", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* makeClient();
        const compute = Compute.make(sql, {
          database: "memory",
          target: {
            dialect: "duckdb",
            id: "local",
            access: "read-only",
            capabilities: duckdbCapabilities,
            domains: [{ domain: "taxi", database: "memory" }],
          },
        });
        const data = [
          {
            tpep_pickup_datetime: "2016-01-01 23:59:59",
            pickup_zip: "01234",
            fare_amount: 30,
          },
          {
            tpep_pickup_datetime: "2016-01-02 00:00:00",
            pickup_zip: "01234",
            fare_amount: 10,
            tpep_dropoff_datetime: "2016-01-02 00:00:01.900000",
            trip_distance: 2,
          },
          {
            tpep_pickup_datetime: "2016-01-02 23:59:59.999999",
            pickup_zip: "01234",
            fare_amount: 15.5,
            tpep_dropoff_datetime: "2016-01-03 00:00:03.899999",
            trip_distance: 4,
          },
          {
            tpep_pickup_datetime: "2016-01-02 12:00:00",
            pickup_zip: null,
            fare_amount: 5,
          },
          {
            tpep_pickup_datetime: "2016-01-02 12:00:00",
            pickup_zip: "10001",
            fare_amount: 9,
          },
          {
            tpep_pickup_datetime: "2016-01-03 00:00:00",
            pickup_zip: "01234",
            fare_amount: 40,
          },
        ].map((row) => ({
          tpep_dropoff_datetime: null,
          trip_distance: null,
          ...row,
        }));
        yield* sql`CREATE TABLE trips(tpep_pickup_datetime TIMESTAMP, pickup_zip VARCHAR, fare_amount DOUBLE, tpep_dropoff_datetime TIMESTAMP,trip_distance DOUBLE)`;
        for (const row of data) {
          yield* sql`INSERT INTO trips VALUES (${row.tpep_pickup_datetime}, ${row.pickup_zip}, ${row.fare_amount},${row.tpep_dropoff_datetime},${row.trip_distance})`;
        }
        const fixtures = Provider.bind(Trips, Q.values(Trips.fields, data));
        const reports = snapshotReports({ schema: "main", table: "trips" });
        const prepared = yield* compute.prepare({
          fixtures: Q.provide(breakdowns, fixtures),
          ...reports,
        });
        const read = (filters: Filters) =>
          Effect.gen(function* () {
            const expected = yield* prepared.fixtures.all(tripInput(filters));
            const actual = yield* prepared.breakdowns.all(tripInput(filters));
            assert.deepEqual(actual, expected);
            return actual
              .filter((r) => r.dimension === "zip")
              .map(({ zip, trips, revenue, avg_fare }) => ({
                zip,
                trips,
                revenue,
                avg_fare,
              }));
          });
        const day = { from: "2016-01-02", to: "2016-01-02" };
        const zone = {
          zip: "01234",
          trips: 2n,
          revenue: 25.5,
          avg_fare: 12.75,
        };
        assert.deepEqual(yield* read(day), [
          zone,
          { zip: "10001", trips: 1n, revenue: 9, avg_fare: 9 },
          { zip: "Unknown", trips: 1n, revenue: 5, avg_fare: 5 },
        ]);
        assert.deepEqual(yield* read({ ...day, zip: "01234" }), [zone]);
        assert.deepEqual(yield* read({ zip: "99999" }), []);
        assert.equal((yield* read({})).length, 3);
        const input = tripInput(day);
        assert.deepEqual(yield* compute.run(reports.summary, input), [
          {
            trips: 4n,
            revenue: 39.5,
            avg_fare: 9.875,
            avg_distance: 3,
            avg_duration: (1 / 60 + 3 / 60) / 2,
          },
        ]);
        const groups = yield* prepared.breakdowns.all(input);
        assert.deepEqual(
          groups
            .filter((r) => r.dimension === "day")
            .map(({ day, trips, revenue }) => ({ day, trips, revenue })),
          [{ day: day.from, trips: 4n, revenue: 39.5 }],
        );
        assert.deepEqual(
          groups
            .filter((r) => r.dimension === "hour")
            .map(({ hour, trips, avg_fare }) => ({ hour, trips, avg_fare })),
          [
            { hour: 0, trips: 1n, avg_fare: 10 },
            { hour: 12, trips: 2n, avg_fare: 7 },
            { hour: 23, trips: 1n, avg_fare: 15.5 },
          ],
        );
        const empty = tripInput({ zip: "99999" });
        assert.deepEqual(yield* compute.run(reports.summary, empty), [
          {
            trips: 0n,
            revenue: 0,
            avg_fare: 0,
            avg_distance: 0,
            avg_duration: 0,
          },
        ]);
        assert.deepEqual(yield* prepared.breakdowns.all(empty), []);
      }),
    ),
  );
});
