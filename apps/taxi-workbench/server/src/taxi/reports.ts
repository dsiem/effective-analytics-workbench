import { Provider, Q, Scalar } from "@effective-analytics/query";
import { tripPredicates } from "./selection.js";

export const Trips = Q.relation("Trips", {
  tpep_pickup_datetime: Scalar.nullable(Scalar.timestamp),
  tpep_dropoff_datetime: Scalar.nullable(Scalar.timestamp),
  trip_distance: Scalar.nullable(Scalar.double),
  pickup_zip: Scalar.nullable(Scalar.text),
  fare_amount: Scalar.nullable(Scalar.double),
});

const params = {
  from: Q.param("from", Scalar.nullable(Scalar.timestamp)),
  to: Q.param("to", Scalar.nullable(Scalar.timestamp)),
  zip: Q.param("zip", Scalar.nullable(Scalar.text)),
};
const filtered = Q.from(Trips).pipe(
  Q.where((trip) =>
    Q.and(
      ...tripPredicates.map(([key, field, op]) => {
        const matches =
          op === "eq"
            ? Q.eq(trip[field], params[key])
            : Q[op](trip[field], params[key]);
        return Q.or(Q.isNull(params[key]), matches);
      }),
    ),
  ),
);

const measures = (rows: Q.AggregateRows<typeof Trips>) => ({
  trips: rows.count(),
  revenue: Q.coalesce(
    rows.sum((trip) => trip.fare_amount),
    0,
  ),
  avg_fare: Q.coalesce(
    rows.avg((trip) => trip.fare_amount),
    0,
  ),
});

const summary = filtered.pipe(
  Q.aggregate(
    () => ({}),
    ({ rows }) => ({
      ...measures(rows),
      avg_distance: Q.coalesce(
        rows.avg((trip) => trip.trip_distance),
        0,
      ),
      avg_duration: Q.coalesce(
        rows.avg((t) =>
          Q.divide(
            Q.timestampDiffSeconds(
              t.tpep_pickup_datetime,
              t.tpep_dropoff_datetime,
            ),
            60,
          ),
        ),
        0,
      ),
    }),
  ),
);

export const breakdowns = filtered.pipe(
  Q.breakdowns(
    (t) => ({
      day: Q.dateOf(t.tpep_pickup_datetime),
      hour: Q.hour(t.tpep_pickup_datetime),
      zip: Q.coalesce(t.pickup_zip, "Unknown"),
    }),
    measures,
  ),
  Q.orderBy((r) => [
    Q.asc(r.day),
    Q.asc(r.hour),
    Q.desc(r.trips),
    Q.asc(r.zip),
  ]),
);

export function snapshotReports({
  schema,
  table,
}: {
  schema: string;
  table: string;
}) {
  const snapshot = Provider.table(Trips, "taxi", [schema, table]);
  return {
    summary: Q.provide(summary, snapshot),
    breakdowns: Q.provide(breakdowns, snapshot),
  };
}
