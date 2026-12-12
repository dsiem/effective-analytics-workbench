# Typed reports on a Databricks warehouse

Use the [Databricks adapter](../packages/query/README.md#run-a-report-on-a-databricks-sql-warehouse)
for read-only reports that fit in inline JSON. Start with `warehouse.run(query, input)`
for a single read. When a service reuses a set of reports, prepare them together.

```ts
const warehouse = Databricks.make(sql, {
  catalogs: { taxi: location.catalog },
});
const { summary, breakdowns } =
  yield * warehouse.prepare(snapshotReports(location));
const input = tripInput(filters);
const [total, groups] =
  yield *
  Effect.all([run(summary.exactlyOne(input)), run(breakdowns.all(input))], {
    concurrency: 2,
  });
```

Here `run` is the [app's warehouse admission and timeout policy](../apps/taxi-workbench/server/src/warehouse.ts).
The [server](../apps/taxi-workbench/server/src/taxi/overview.ts) applies it to
preparation and each read. A prepared report holds its compute and exposes
`.plan.sql` and `.plan.explanation`. Preparation shares a catalog lookup per
physical table and checks each report's declaration separately. It reads
fresh metadata each time it runs.

The Spark planner supplies SQL, parameter order and result types. The REST
adapter passes ordered values to the warehouse client and converts each cell
according to its planned type. ZIP codes retain leading zeros and exact
decimals retain precision. Native Spark executors receive named arguments.

## Why Taxi uses two statements

The [overview reports](../apps/taxi-workbench/server/src/taxi/reports.ts)
share one filtered relation and one definition of count, revenue and average
fare. The [selection](../apps/taxi-workbench/server/src/taxi/selection.ts)
also supplies the SQL endpoints with the same fields, comparisons and values.
The bounds cover midnight through the last microsecond of the final day in
the snapshot's local wall-clock time. Missing ZIPs display as `Unknown`.

- `Q.aggregate` returns one summary even for an empty selection. Only this
  query needs distance and drop-off time. Duration uses whole elapsed seconds
  divided by 60.
- `Q.breakdowns` groups by day, hour and ZIP independently in one statement.
  Its `dimension` label identifies the active key even for a null value.
  Empty input returns no groups. The app sorts within each section and
  validates the response against the existing HTTP contract.

The app caches successful preparations for five minutes and responses for one
minute. Failures are immediately retryable. These counts cover a successful
overview request, excluding dataset metadata and other endpoints.

| Request                   | Original SQL | Four typed reports at `cd419b4` | Current reports |
| ------------------------- | -----------: | ------------------------------: | --------------: |
| Fresh plans               |            4 |                               5 |               3 |
| Reused plans, new filters |            4 |                               4 |               2 |
| Cached response           |            0 |                               0 |               0 |

A fresh preparation adds one `DESCRIBE`. The two reads can run concurrently
and can observe different versions if the table changes between them.
Use a stable snapshot when the sections must agree.

On a local Spark Parquet fixture, `EXPLAIN FORMATTED` showed one scan per
statement. Both scans pushed down the two date bounds and ZIP equality.
The breakdown scan read only pickup time, ZIP and fare. Spark expands each
row for the grouping sets, which can increase shuffle work. Each group
also computes all three shared measures, even when the response uses only
two. Statement counts alone cannot predict latency or spend.

[Order Insights](../apps/order-insights/src/report.ts) uses the same
`prepare` and `.all` calls for one order report. It binds synthetic DuckDB
rows locally or `samples.tpch.orders` on a warehouse. It prepares once at
startup, so restart it after a schema change.

## Measuring the overview

The [local checks and warehouse benchmark](../apps/taxi-workbench/README.md#benchmark-the-typed-overview)
cover different questions. DuckDB checks fixtures against a physical table.
The optional Spark test compares the overview with the SQL patterns endpoint
for all eight combinations of date and ZIP filters and an empty selection.

For latency and scan metrics, run the benchmark on a stable warehouse snapshot.
It compares the app with the [original SQL](../apps/taxi-workbench/scripts/reference-overview.ts),
alternates which version runs first and creates fresh overview instances each
round. Distinct filters avoid the app's response cache. Warehouse caches remain
enabled. With `--history`, the script fetches statement metrics after timing.

The comparison ignores the request timestamp and matches ZIPs by key. Counts,
dates, hours and ZIPs must agree exactly. Floating-point measures may differ
by at most `1e-9 * max(1, abs(reference), abs(candidate))` because aggregation
order can change.

The [earlier timing sample](https://github.com/dsiem/effective-analytics/blob/cd419b4/docs/databricks-query.md)
measured four typed statements. The two-statement version still needs a live
benchmark. To estimate spend, measure representative workloads on an isolated
warehouse and compare billed usage over equal windows.
