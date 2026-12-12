import { Cache, DateTime, Effect, Exit, Schema } from "effect";
import { dataset } from "@effective-analytics/workbench-core";
import type { Filters } from "@effective-analytics/taxi-contracts/filters";
import {
  Daily,
  Hourly,
  Summary,
  Zone,
} from "@effective-analytics/taxi-contracts/overview";
import type { TaxiSnapshot } from "../server/src/taxi/snapshot.js";

// Benchmark baseline from 2f5a3b2. This module is excluded from the app bundle.
export const makeOverview = (taxi: TaxiSnapshot) =>
  Effect.gen(function* () {
    const overviewCache = yield* Cache.makeWith(
      (filters: Filters) =>
        Effect.gen(function* () {
          // Freeze the previous filter SQL as well as the four projections.
          const { sql, location, read } = yield* taxi;
          const { catalog, schema, table } = location;
          const source = dataset(sql, {
            table: sql`${sql(catalog)}.${sql(schema)}.${sql(table)} AS snapshot`,
            predicates: ({ from, to, zip }: Filters) => [
              from !== undefined &&
                sql`tpep_pickup_datetime >= CAST(${from} AS TIMESTAMP)`,
              to !== undefined &&
                sql`tpep_pickup_datetime < CAST(${to} AS TIMESTAMP) + INTERVAL 1 DAY`,
              zip !== undefined && sql`CAST(pickup_zip AS STRING) = ${zip}`,
            ],
          });
          const trips = sql`CAST(COUNT(*) AS DOUBLE)`;
          const revenue = sql`CAST(COALESCE(SUM(fare_amount), 0) AS DOUBLE)`;
          const avg_fare = sql`CAST(COALESCE(AVG(fare_amount), 0) AS DOUBLE)`;
          return yield* Effect.all(
            {
              summary: read(
                Schema.toCodecStringTree(Summary),
                source.aggregate({
                  filters,
                  measures: {
                    trips,
                    revenue,
                    avg_fare,
                    avg_distance: sql`CAST(COALESCE(AVG(trip_distance), 0) AS DOUBLE)`,
                    avg_duration: sql`CAST(COALESCE(AVG(timestampdiff(SECOND, tpep_pickup_datetime, tpep_dropoff_datetime) / 60.0), 0) AS DOUBLE)`,
                  },
                }),
              ).pipe(
                Effect.map(
                  (rows) =>
                    rows[0] ?? {
                      trips: 0,
                      revenue: 0,
                      avg_fare: 0,
                      avg_distance: 0,
                      avg_duration: 0,
                    },
                ),
              ),
              daily: read(
                Schema.toCodecStringTree(Daily),
                source.aggregate({
                  filters,
                  dimensions: {
                    day: sql`CAST(CAST(tpep_pickup_datetime AS DATE) AS STRING)`,
                  },
                  measures: { trips, revenue },
                  orderBy: [sql`day`],
                }),
              ),
              hourly: read(
                Schema.toCodecStringTree(Hourly),
                source.aggregate({
                  filters,
                  dimensions: {
                    hour: sql`CAST(HOUR(tpep_pickup_datetime) AS DOUBLE)`,
                  },
                  measures: { trips, avg_fare },
                  orderBy: [sql`hour`],
                }),
              ),
              zones: read(
                Schema.toCodecStringTree(Zone),
                source.aggregate({
                  filters,
                  dimensions: {
                    zip: sql`COALESCE(CAST(pickup_zip AS STRING), 'Unknown')`,
                  },
                  measures: { trips, revenue, avg_fare },
                  orderBy: [sql`trips DESC`],
                }),
              ),
            },
            { concurrency: 3 },
          ).pipe(
            Effect.flatMap((data) =>
              Effect.map(DateTime.now, (now) => ({
                ...data,
                queriedAt: DateTime.formatIso(now),
              })),
            ),
            Effect.withSpan("analytics.overview"),
          );
        }),
      {
        capacity: 64,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? "60 seconds" : 0),
      },
    );
    return {
      overview: (filters: Filters) => Cache.get(overviewCache, filters),
    };
  });
