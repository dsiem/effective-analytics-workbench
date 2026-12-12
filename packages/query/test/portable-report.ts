import assert from "node:assert/strict";
import { Effect } from "effect";
import { type Compute, Provider, Q, Scalar } from "@effective-analytics/query";

const numbers = Q.relation("Numbers", { 0: Scalar.int4 }, [["0"]]);
const source = Q.union(
  Q.values({ 0: Scalar.int4 }, [{ 0: 1 }, { 0: 2 }]),
  Q.values({ "0": Scalar.int4 }, [{ "0": 2 }, { "0": 3 }]),
);
const minimum = Q.param("minimum", Scalar.int4);

function countExcept(excluded: readonly number[]) {
  const visible = Q.where(Q.from(numbers), (row) => {
    const matches = excluded.map((n) => Q.eq(row[0], n));
    return Q.and(Q.gte(row[0], minimum), Q.not(Q.or(...matches)));
  });
  return Q.provide(
    Q.groupCount(visible, () => ({}), "count"),
    Provider.bind(numbers, source),
  );
}

export function checkPortableReport<
  T extends string,
  D extends Compute.Dialect,
  E,
>(compute: Compute.QueryOperations<T, D, E>) {
  return Effect.gen(function* () {
    const events = Q.values({ at: Scalar.timestamp, amount: Scalar.double }, [
      { at: "2024-02-29 23:59:59.123456", amount: 1.25 },
      { at: "2024-02-29 00:00:00", amount: 3.75 },
      { at: "2024-03-01 00:00:00", amount: 5 },
    ]);
    const daily = Q.aggregate(
      Q.where(events, (row) =>
        Q.eq(Q.dateOf(row.at), Q.param("day", Scalar.date)),
      ),
      (row) => ({ day: Q.dateOf(row.at) }),
      ({ key, rows }) => ({
        day: key.day,
        last: rows.max((row) => row.at),
        total: rows.sum((row) => row.amount),
        average: rows.avg((row) => row.amount),
      }),
    );
    assert.deepEqual(yield* compute.run(daily, { day: "2024-02-29" }), [
      {
        day: "2024-02-29",
        last: "2024-02-29 23:59:59.123456",
        total: 5,
        average: 2.5,
      },
    ]);
    const sales = Q.values(
      {
        region: Scalar.nullable(Scalar.text),
        day: Scalar.int4,
        amount: Scalar.double,
      },
      [
        { region: null, day: 1, amount: 2 },
        { region: "west", day: 1, amount: 4 },
        { region: "west", day: 2, amount: 6 },
      ],
    );
    const byDimension = sales.pipe(
      Q.breakdowns(
        ({ region, day }) => ({ region, day }),
        (rows) => ({
          n: rows.count(),
          total: rows.sum((row) => row.amount),
        }),
      ),
      Q.orderBy((r) => [Q.asc(r.dimension), Q.asc(r.day), Q.asc(r.region)]),
    );
    assert.deepEqual(yield* compute.run(byDimension), [
      { dimension: "day", region: null, day: 1, n: 2n, total: 6 },
      { dimension: "day", region: null, day: 2, n: 1n, total: 6 },
      { dimension: "region", region: "west", day: null, n: 2n, total: 10 },
      { dimension: "region", region: null, day: null, n: 1n, total: 2 },
    ]);
    const empty = Q.values(sales.fields, []).pipe(
      Q.breakdowns(
        (row) => ({ day: row.day }),
        (rows) => ({ n: rows.count() }),
      ),
    );
    assert.deepEqual(yield* compute.run(empty), []);
    const durations = Q.values(
      {
        start: Scalar.nullable(Scalar.timestamp),
        end: Scalar.nullable(Scalar.timestamp),
        divisor: Scalar.nullable(Scalar.double),
      },
      [
        {
          start: "2024-02-29 23:59:59.900001",
          end: "2024-03-01 00:00:01.100002",
          divisor: 2,
        },
        {
          start: "2024-03-01 00:00:01.100002",
          end: "2024-02-29 23:59:59.900001",
          divisor: 2,
        },
        {
          start: "2024-02-29 12:00:00.900000",
          end: "2024-02-29 12:00:01.100000",
          divisor: 2,
        },
        {
          start: "2024-02-29 12:00:01.100000",
          end: "2024-02-29 12:00:00.900000",
          divisor: 2,
        },
        {
          start: "2024-02-28 01:00:00",
          end: "2024-03-01 02:00:00",
          divisor: 4,
        },
        { start: null, end: "2024-03-01 00:00:00", divisor: null },
        { start: "2024-03-01 00:00:00", end: null, divisor: 1 },
      ],
    );
    const elapsed = Q.select(durations, (row) => ({
      hour: Q.hour(row.start),
      seconds: Q.timestampDiffSeconds(row.start, row.end),
      quotient: Q.divide(
        Q.timestampDiffSeconds(row.start, row.end),
        row.divisor,
      ),
      fallback: Q.coalesce(row.divisor, Q.literal(Scalar.double, 3.5)),
      nullable: Q.coalesce(row.start, row.end),
    }));
    const elapsedRows = yield* compute.run(elapsed);
    assert.deepEqual(
      elapsedRows.map(({ hour, seconds, quotient, fallback }) => ({
        hour,
        seconds: seconds === 0 ? 0 : seconds,
        quotient: quotient === 0 ? 0 : quotient,
        fallback,
      })),
      [
        { hour: 23, seconds: 1, quotient: 0.5, fallback: 2 },
        { hour: 0, seconds: -1, quotient: -0.5, fallback: 2 },
        { hour: 12, seconds: 0, quotient: 0, fallback: 2 },
        { hour: 12, seconds: 0, quotient: 0, fallback: 2 },
        { hour: 1, seconds: 176400, quotient: 44100, fallback: 4 },
        { hour: null, seconds: null, quotient: null, fallback: 3.5 },
        { hour: 0, seconds: null, quotient: null, fallback: 1 },
      ],
    );
    assert.deepEqual(
      elapsedRows.map((row) => row.nullable),
      [
        "2024-02-29 23:59:59.900001",
        "2024-03-01 00:00:01.100002",
        "2024-02-29 12:00:00.9",
        "2024-02-29 12:00:01.1",
        "2024-02-28 01:00:00",
        "2024-03-01 00:00:00",
        "2024-03-01 00:00:00",
      ],
    );
    const emptyAverage = Q.aggregate(
      Q.values({ value: Scalar.double }, []),
      () => ({}),
      ({ rows }) => ({
        mean: Q.coalesce(
          rows.avg((row) => row.value),
          Q.literal(Scalar.double, 0),
        ),
      }),
    );
    assert.deepEqual(yield* compute.run(emptyAverage), [{ mean: 0 }]);
    const all = yield* compute.plan(countExcept([]));
    assert.deepEqual(yield* compute.exactlyOne(all, { minimum: 1 }), {
      count: 3n,
    });
    assert.deepEqual(yield* compute.exactlyOne(all, { minimum: 2 }), {
      count: 2n,
    });
    assert.deepEqual(yield* compute.run(countExcept([2]), { minimum: 2 }), [
      { count: 1n },
    ]);
  });
}
