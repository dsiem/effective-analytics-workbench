import { Cache, DateTime, Effect, Exit, Schema } from "effect";
import { DatasetMetadata } from "@effective-analytics/taxi-contracts/dataset";
import type { Filters } from "@effective-analytics/taxi-contracts/filters";
import { Overview } from "@effective-analytics/taxi-contracts/overview";
import * as Databricks from "@effective-analytics/query/databricks";
import { unavailable } from "../errors.js";
import { tripInput } from "./selection.js";
import { snapshotReports } from "./reports.js";
import type { TaxiSnapshot } from "./snapshot.js";

const counts = <A extends { readonly trips: bigint }>({
  trips,
  ...row
}: A) => ({ ...row, trips: Number(trips) });

const prepare = (taxi: TaxiSnapshot) =>
  Effect.gen(function* () {
    const { sql, location, run } = yield* taxi;
    const warehouse = Databricks.make(sql, {
      catalogs: { taxi: location.catalog },
    });
    const { summary, breakdowns } = yield* run(
      warehouse.prepare(snapshotReports(location)),
    );
    return (filters: Filters) =>
      Effect.gen(function* () {
        const input = tripInput(filters);
        const [total, groups] = yield* Effect.all(
          [run(summary.exactlyOne(input)), run(breakdowns.all(input))],
          { concurrency: 2 },
        );
        const data = groups.map(counts);
        return yield* Schema.decodeUnknownEffect(Overview)({
          summary: counts(total),
          daily: data.filter((r) => r.dimension === "day"),
          hourly: data.filter((r) => r.dimension === "hour"),
          zones: data.filter((r) => r.dimension === "zip"),
          queriedAt: DateTime.formatIso(yield* DateTime.now),
        }).pipe(
          Effect.mapError((cause) =>
            unavailable(
              "warehouse",
              "The trip report does not match the expected overview.",
              cause,
            ),
          ),
        );
      });
  });

export const makeOverview = (taxi: TaxiSnapshot) =>
  Effect.gen(function* () {
    const metadataCache = yield* Cache.makeWith(
      (_key: "dataset") =>
        Effect.gen(function* () {
          const { sql, source, read } = yield* taxi;
          const [row] = yield* read(
            Schema.toCodecStringTree(DatasetMetadata),
            source.aggregate({
              filters: {},
              measures: {
                from: sql`CAST(MIN(tpep_pickup_datetime) AS DATE)::STRING`,
                to: sql`CAST(MAX(tpep_pickup_datetime) AS DATE)::STRING`,
                trips: sql`CAST(COUNT(*) AS DOUBLE)`,
              },
            }),
          );
          return (
            row ??
            (yield* unavailable(
              "warehouse",
              "The trip snapshot has no metadata.",
            ))
          );
        }),
      {
        capacity: 1,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : 0),
      },
    );
    const metadata = Cache.get(metadataCache, "dataset");
    const prepared = yield* prepare(taxi).pipe(
      Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? "5 minutes" : 0)),
    );
    const overviewCache = yield* Cache.makeWith(
      (filters: Filters) =>
        prepared.pipe(
          Effect.flatMap((execute) => execute(filters)),
          Effect.withSpan("analytics.overview"),
        ),
      {
        capacity: 64,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? "60 seconds" : 0),
      },
    );
    return {
      metadata,
      overview: (filters: Filters) => Cache.get(overviewCache, filters),
    };
  });
