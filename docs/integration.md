# Adapt the workbench to your data

If you only need a report, start with the [inventory quickstart](../packages/workbench-ui/README.md).
It runs on local rows. If you want the taxi app's filters, navigation, and
shared workspace, start by changing one measure.

## Trace a measure from SQL to the screen

The [demo walkthrough](../apps/taxi-workbench/README.md) gives you two fares you can average by
hand. In the demo, [the fixtures](../apps/taxi-workbench/client/demo/fixtures.ts) calculate that
average in the browser. In a deployed app, the warehouse does the calculation
over the full selection, even if the explorer shows only a preview.

For a first change, try adding **Highest fare** beside **Average fare**.
Follow `avg_fare` through the app.

1. **Define the result.** The [overview schemas](../apps/taxi-workbench/contracts/src/overview.ts)
   give `Summary.avg_fare` the type `Schema.Finite`. Add `max_fare` alongside it.
   If you're adding a separate request, declare its inputs, result, and errors
   in [AppApi](../apps/taxi-workbench/contracts/src/api.ts). Both the server and the
   browser use this contract.
2. **Calculate it.** In the [overview reports](../apps/taxi-workbench/server/src/taxi/reports.ts),
   add `max_fare: Q.coalesce(rows.max((trip) => trip.fare_amount), 0)` beside
   `avg_distance` in the summary. Put a measure in `measures` only if every
   breakdown needs it. The [trip selection](../apps/taxi-workbench/server/src/taxi/selection.ts)
   defines the date and ZIP filters for both typed and SQL reads. The
   [overview service](../apps/taxi-workbench/server/src/taxi/overview.ts) checks
   the result against the contract. If zero would mislead readers, omit
   `Q.coalesce`, allow `null` in the schema and display “No trips”.
3. **Follow the request.** The [handler](../apps/taxi-workbench/server/src/routes.ts) serves
   `GET /api/overview`. The [client query](../apps/taxi-workbench/client/src/features/overview/query.ts)
   calls it with the applied filters. Adding a summary field needs no extra
   request. For a new endpoint, wire its handler to a service in the
   [server layers](../apps/taxi-workbench/server/src/main.ts).
4. **Show the value.** Follow `avg_fare` in the [metric definitions](../apps/taxi-workbench/client/src/features/overview/report.ts).
   Give your measure a label and units. If Genie should explain it, include
   the same value and units in the [relevant context](../apps/taxi-workbench/client/src/features/overview/context.ts).
5. **Check both data sources.** Calculate the maximum in the [demo fixtures](../apps/taxi-workbench/client/demo/fixtures.ts)
   and update any test data that builds a summary. Rebuild the demo. The
   two-trip example should show **$8.00** as the highest fare. Try an empty
   selection too. Run the [local checks](../apps/taxi-workbench/DEPLOYMENT.md#verify-the-app),
   then compare the live value with the maximum for the same pickups in SQL.

For a new dataset, start at the [snapshot definition](../apps/taxi-workbench/server/src/taxi/snapshot.ts).
Point it at your relation and bind filter values as SQL parameters. The
[seed job](../apps/taxi-workbench/jobs/seed-trip-snapshot.sql) prepares taxi-specific columns and
ZIP labels. If you already have a suitable table, grant the app access to it
and update the [app configuration](../apps/taxi-workbench/resources/app.yml) and any jobs that
refer to the snapshot.

## Decide who can see the data

The deployed app queries Databricks as its service principal. Two viewers
with the same filters can receive the same cached result. The app uses the viewer's
identity for attribution on saved views, comments, and runs. Trip comments
are shared across viewers.

New saved views default to **Private**. Only the creator can open or change
a private view. Everyone can open a **Shared** view and use **Save a copy**
to start a private copy with the same filters and finding. Only the creator
can edit, pin, delete, or change access to the original. Making a view private
again leaves existing copies intact.

The server checks the [Databricks proxy user ID](https://docs.databricks.com/aws/en/dev-tools/databricks-apps/http-headers)
on each request. Serve the app behind a trusted proxy that sets these headers.
The creator label uses the username or, if unavailable, email. Search matches
both. Creating a view requires a stable user ID, even when sharing it. Direct local development
uses a separate identity from the workspace profile. Use the local proxy to
access views saved under your hosted identity. Restrict direct Lakebase access
to trusted principals because the app enforces visibility.

| Identity              | What it needs                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| Setup identity        | Create bundle resources, seed data, grant access, and initialize Lakebase.                        |
| Release identity      | Deploy the bundle and start the app.                                                              |
| App service principal | Use the warehouse, Genie space, Lakebase tables, and analysis job.                                |
| Analysis job identity | Read the SQL file and input table, use the warehouse, and write reports.                          |
| Viewer                | Open the app. The proxy supplies the identity used for attribution and Genie conversation access. |

Check the [app resource grants](../apps/taxi-workbench/resources/app.yml), [table grants](../apps/taxi-workbench/jobs/grant-trip-access.sql),
and [Lakebase setup](../apps/taxi-workbench/server/src/lakebase-schema.ts) together. For production,
set `run_as.service_principal_name` on the [analysis job](../apps/taxi-workbench/resources/jobs.yml)
to the execution principal's application ID. By default, the job runs as its creator.

If viewers need different Unity Catalog permissions, configure
[Databricks user authorization](https://docs.databricks.com/aws/en/dev-tools/databricks-apps/auth).
Require the viewer's token on each affected route and use it for the query.
Disable shared caching there or include the authorization context in the
cache key. Check record details, saved snapshots, reports, and exports too.
Test the same filters with two viewers who have different grants.
See [viewer lookup](../apps/taxi-workbench/server/src/current-user.ts) and the [overview cache](../apps/taxi-workbench/server/src/taxi/overview.ts).

## Add a filter that follows the reader

Keep the text someone is typing in the form. Put the validated selection in
the URL so a colleague can open the same view.

- Define the field and cross-field checks in [Filters](../apps/taxi-workbench/contracts/src/filters.ts).
  Update the [route](../apps/taxi-workbench/client/src/app/route.ts) and form together. Try an
  invalid link, such as a reversed date range. The reader should be able to
  correct it before the page requests filtered data.
- Apply the predicate in the [dataset](../apps/taxi-workbench/server/src/taxi/snapshot.ts) so
  totals and individual records agree. Include every input that changes the
  result in the query key. The [overview page](../apps/taxi-workbench/client/src/features/overview/page.ts)
  reads the result for the applied filters and invalidates that entry on retry.
- Save and reopen a view, then try the browser's Back button. Check the chart,
  record list, and any context sent to Genie. The [filter tests](../apps/taxi-workbench/client/test/browser/filter-validation.spec.ts)
  cover malformed links.

## Let people inspect a record

Use a stable ID that still identifies the same record after a refresh.
A table only needs a summary. Fetch the full record when someone opens it.
The [trip list](../apps/taxi-workbench/server/src/taxi/trips.ts) and [inspector](../apps/taxi-workbench/client/src/features/trips/page.ts)
show how to display the first rows while later pages arrive.

For example, `GET /api/trips?limit=500` selects up to 500 sorted rows. The
default is 10,000. Two fields answer different questions.

| Field            | Meaning                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `nextCursor`     | More rows are available **within** the limit. Fetch `/api/trips/pages/:cursor` until the cursor is `null`. |
| `hasMoreMatches` | More rows matched **beyond** the limit. Narrow the filters or request a larger preview.                    |

Trip explorer keeps local rules in the browser URL as `preview`. Only an
explicit full query sends rules to the API in `refine`, a URL-encoded JSON
string. The warehouse combines them with workspace filters before ordering
and limiting the result. For example, pass the following object through
`JSON.stringify` and `URLSearchParams` to find the shortest trips costing at
least $20.

```json
{
  "match": "all",
  "filters": [{ "field": "fare", "op": "gte", "values": ["20"] }],
  "sorts": [{ "field": "distance", "direction": "asc" }]
}
```

The [rule schema](../apps/taxi-workbench/contracts/src/trip-refinement.ts) limits
fields, operators, values and query size. The existing `sort` preset breaks ties.

If a cursor expires or the app process restarts, begin again at `/api/trips`.
Paging still counts toward the warehouse's 25 MiB inline result limit. For
wide rows, select fewer columns or use [Arrow](../packages/sql-warehouse/README.md#choose-a-result-format),
as the [map query](../apps/taxi-workbench/server/src/taxi/hotspots.ts) does.

For comments and saved views, decide what should survive navigation. The
[workspace](../apps/taxi-workbench/client/src/app/component.ts) keeps drafts and pending writes
while the page owns reads. That lets someone leave a trip while a comment
posts. Reuse the posting ID on retry and check access before showing cached
comments. See the [comment editor](../apps/taxi-workbench/client/src/features/trips/comment-editor.ts)
and [saved views](../apps/taxi-workbench/client/src/features/saved-views/update.ts).

## Run an analysis that takes longer than a request

Give the reader a link as soon as the job starts. They can close the tab
and come back for the report.

1. **Submit once.** The [job binding](../apps/taxi-workbench/server/src/analysis-runs.ts) uses
   the job ID, request ID, and inputs to identify a submission. Keep the
   request ID if a timeout leaves the outcome uncertain. On acceptance,
   the API returns HTTP 202 and the app opens `/analysis?run=<id>`.
2. **Poll status.** The [run queries](../apps/taxi-workbench/client/src/features/analysis-runs/queries.ts)
   poll every three seconds while the job waits or runs. The workspace
   counts visits to a run so reopening the link checks access afresh.
   Changing only the filters leaves the current visit alone.
3. **Read the report.** The [SQL job](../apps/taxi-workbench/jobs/route-reliability.sql) stores
   the report by run ID. Before reading the report, the API checks that
   the run succeeded and belongs to the configured job. If the read fails, retry that read without starting another job.

For a calculation that fits in one PostgreSQL transaction, consider
[local runs](../packages/workbench-core/README.md#submit-a-local-sql-analysis).

## Give Genie the context behind a question

Configure the [space](../apps/taxi-workbench/resources/genie.yml) for your tables and terminology.
The full app needs `DATABRICKS_HOST` and `GENIE_SPACE_ID` at startup. Both
Chat and Agent use that space and keep separate conversations.

Capture the filters and visible evidence when the reader sends the question.
They may switch charts before the answer arrives. The
[conversation provider](../apps/taxi-workbench/client/src/features/genie/conversation.ts) keeps
the turn alive across pages. The [turn handler](../apps/taxi-workbench/client/src/features/genie/update.ts)
keeps the operation IDs so the tab can resume polling after a reload. If the
submission response is lost before those IDs arrive, check Genie before asking again.

In the deployed app, the [Genie service](../apps/taxi-workbench/server/src/genie/access.ts) checks a
signed grant for the current viewer before follow-ups, result reads, cancellation,
and CSV export. Queries still use the app's data permissions. For a single-user
report, the [Genie client](../packages/genie-client/README.md) has a smaller example.

## Keep requests within a deadline

One overview request can run several SQL queries. The [warehouse service](../apps/taxi-workbench/server/src/warehouse.ts)
shares a concurrency limit across queries in each app process. Genie has a
separate limit for submissions. Include time spent waiting for a slot in the
[request deadline](../apps/taxi-workbench/server/src/admission.ts), so an expired request cannot
start fresh work. Keep the [Lakebase pool](../apps/taxi-workbench/server/src/lakebase.ts) open
for the server's lifetime so requests can reuse connections.

Before sharing the app, [run the hosted browser tests](../apps/taxi-workbench/DEPLOYMENT.md#run-hosted-browser-tests).
The deployment health check confirms that the app serves its home page.
The browser tests exercise the workspace grants and connections for SQL,
Lakebase, and Genie.
