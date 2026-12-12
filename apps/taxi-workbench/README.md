# NYC Taxi Workbench

Build a TypeScript analytics app on Databricks with Effect and Effect UI.
The starter uses NYC taxi trips to show how a chart, a record browser, and
a conversation with Genie can all answer questions about the same data.

[Try the read-only demo](https://dsiem.github.io/effective-analytics/taxi/) ·
[Deploy to Databricks](DEPLOYMENT.md) ·
[Adapt the app](../../docs/integration.md) ·
[Reuse a package](#reuse-a-package)

Try following one number through the demo. In **Trip overview**, set both
pickup dates to `2016-01-04`, enter ZIP code `10001`, and select **Apply**.
The average fare is **$7.50**. Open **Trip explorer** and you'll find the two
trips behind that number. Their fares were **$7** and **$8**.

![The taxi demo shows daily fare revenue, trips sorted by distance, a trip detail, and a route reliability report.](../../.github/assets/nyc-taxi-demo.webp)

## Explore trip patterns

Open **Trip patterns** with all dates and pickup ZIP codes. In the demo,
select the heatmap cell for **4–5 miles** and **$15–18**. The duration chart
shows how long those 44 trips took. Select a duration to narrow the results,
then choose **View trips** to inspect the records in Trip explorer.

Switch between **Trips** and **Revenue** to see how the same journeys
contribute to volume and fares. Each range includes its lower bound and
excludes its upper bound. Copy the page URL to share the chart selection.
Saved views keep the pickup dates and ZIP.

## Run the demo locally

The public demo uses synthetic trips and a sample analysis report. You can
run the same UI on your machine without a Databricks account.

From the repository root, use nvm and Corepack to pick up the versions in
[.nvmrc](../../.nvmrc) and [package.json](../../package.json).

```sh
nvm install
nvm use
corepack enable
pnpm install --frozen-lockfile
pnpm run build:pages
pnpm exec vite preview --outDir dist/pages
```

Open the local URL that Vite prints and choose **NYC Taxi Workbench**. To experiment with the sample data, edit
[the fixtures](client/demo/fixtures.ts) and rebuild the preview.

## Work with live data

[Set up a Databricks target](DEPLOYMENT.md#set-up-a-target) to run the full app.
You can then [develop locally](DEPLOYMENT.md#develop-locally) against the same resources.

- Databricks SQL computes the charts and map over the filtered snapshot.
  **Trip explorer** previews up to 10,000 matching trips.
  [Table filters and sorting](../../docs/table/README.md) work locally by default. You can rerun them across all matching trips.
- Genie answers questions about your selection and shows the SQL behind query results.
- Lakebase stores private and shared views, their findings, and shared trip comments.
  New views start private. Search saved views by creator name or email.
- Databricks Jobs runs analyses you can reopen by URL. In **Analysis runs**,
  select **New run**, choose two weeks and a minimum trip count, then select
  **Run analysis**. The report compares 90th-percentile journey times by
  pickup ZIP, drop-off ZIP, and time of day.

The deployed app queries data as its service principal. Before sharing private
data, [decide what each viewer may see](../../docs/integration.md#decide-who-can-see-the-data).

## Benchmark the typed overview

The [overview reports](server/src/taxi/reports.ts) share a filtered trip
relation. One statement returns totals and another groups by day, hour and ZIP.
The server caches successful plans for five minutes and results
for one minute. To test locally with DuckDB, run these from the repository root.

```sh
pnpm --filter '@effective-analytics/taxi-workbench^...' run build
pnpm --filter @effective-analytics/taxi-workbench exec node --conditions=analytics-source --import tsx --test server/test/typed-zones.test.ts
```

To compare the typed overview with the SQL patterns endpoint locally, set
`SPARK_TEST_PYTHON` to a Python executable with PySpark 4 installed and
configure `JAVA_HOME` for Spark. Run the following from the repository root
after the build above.

```sh
pnpm --filter @effective-analytics/taxi-workbench exec node --conditions=analytics-source --import tsx --test server/test/overview.test.ts
```

With the [local warehouse configuration](DEPLOYMENT.md#develop-locally)
in place, compare the current overview with its previous SQL. Each round runs
both versions for every distinct query string. The first filter includes
planning and subsequent filters reuse plans. Warehouse caches stay enabled.
The command incurs warehouse usage and exits unsuccessfully on a query failure
or mismatched results. Omit `--history` to skip statement metric collection.

```sh
pnpm --filter @effective-analytics/taxi-workbench run benchmark:overview --runs 2 --history 'from=2016-01-08&to=2016-01-08' 'from=2016-01-04&to=2016-02-20' 'zip=10001' ''
```

The [benchmark notes](../../docs/databricks-query.md) explain the timings
and comparison tolerance. An empty filter string scans the whole snapshot.

## Use your own data

Start with one measure you can check by hand. The [integration guide](../../docs/integration.md)
traces average fare from SQL to the screen. Once your first measure agrees
with the warehouse, add the filters and record details people need to explain it.

If you're adapting the whole app, replace the [taxi snapshot](jobs/seed-trip-snapshot.sql),
[Genie instructions](resources/genie.yml), and [route analysis](jobs/route-reliability.sql)
with your own data and questions. The [bundle](databricks.yml) defines the
workspace resources. [Run the checks](DEPLOYMENT.md#verify-the-app) as you go.

## Reuse a package

| If you need to…                                            | Start with                                                |
| ---------------------------------------------------------- | --------------------------------------------------------- |
| Query a SQL warehouse and decode JSON or Arrow results     | [SQL Warehouse](../../packages/sql-warehouse/README.md)   |
| Add an interactive table to an Effect UI app               | [Table](../../packages/table/README.md)                   |
| Add calendars, selects, and fields to an Effect UI app     | [UI controls](../../packages/ui-controls/README.md)       |
| Share filters across queries, store comments, or run a job | [Workbench core](../../packages/workbench-core/README.md) |
| Build a report, record browser, or workspace in Effect UI  | [Workbench UI](../../packages/workbench-ui/README.md)     |
| Ask Genie questions from a Node server                     | [Genie client](../../packages/genie-client/README.md)     |

[Taxi data and asset sources](client/public/SOURCES.md) · [License](../../LICENSE)

This project is independently maintained and is not affiliated with or endorsed by Databricks, Inc.
