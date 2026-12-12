# Order Insights

Compare order counts by priority and fulfillment status. Both dates are inclusive.
The [report](src/report.ts) uses one logical `Orders` relation. A provider binds
it to synthetic rows in DuckDB or to `samples.tpch.orders` in Databricks SQL.
Each server plans the read once and binds the filters on every request.

## Run the demo

From the repository root, use the workspace versions of Node.js and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm --filter @effective-analytics/order-insights... run build
cd apps/order-insights
pnpm start
```

Open [Order Insights](http://127.0.0.1:3080/). The demo shows 71 orders.
Select **Open** and click **Apply filters** to see 18 orders. Use **Reset**
to restore the full date range. Run `pnpm test` from this directory to check
the filters against DuckDB.

## Read the Databricks sample data locally

Give your identity access to the sample table and **CAN USE** on a SQL warehouse.
Set `DATABRICKS_HOST` and `DATABRICKS_WAREHOUSE_ID` in the server environment.
Supply either `DATABRICKS_TOKEN` or both `DATABRICKS_CLIENT_ID` and
`DATABRICKS_CLIENT_SECRET` through your secret manager. A token takes precedence.

Stop the demo and run the following command from `apps/order-insights`.

```sh
ORDER_SOURCE=databricks pnpm start
```

The header shows **Databricks SQL · TPC-H**. The planner checks the catalog
at startup. If startup fails, check table access and warehouse permissions.
Live mode never falls back to synthetic data.

## Deploy as a separate Databricks App

1. After the workspace build above, run `pnpm run stage` in `apps/order-insights`.
   The [staging script](stage.mjs) packs both workspace libraries and writes
   the app files to `dist/app`.
2. Create a Databricks App with a SQL warehouse resource named `warehouse`.
   Grant **CAN USE** on that warehouse. Ensure the app service principal
   can read `samples.tpch.orders`.
3. Upload the contents of `dist/app` to a dedicated workspace directory.
   Deploy that directory as the app source. Use the included [app.yaml](app.yaml).
   The app reads the managed OAuth credentials and `DATABRICKS_APP_PORT` from
   its environment.
4. Open the app and check that the header shows **Databricks SQL · TPC-H**.
   Everyone with access to the app sees aggregates under the app identity.
