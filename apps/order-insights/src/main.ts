import { createServer } from "node:http";
import { Effect, Option } from "effect";
import { localReport, liveReport, parseFilters } from "./report.js";
import { page } from "./page.js";

const mode = process.env.ORDER_SOURCE ?? "demo";
if (mode !== "demo" && mode !== "databricks")
  throw new Error("ORDER_SOURCE must be demo or databricks");
const live = mode === "databricks";
const host = process.env.APP_BIND_HOST ?? "127.0.0.1";
const port = Number(process.env.DATABRICKS_APP_PORT ?? 3080);

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const run = yield* live ? liveReport : localReport;
      const server = createServer((request, response) => {
        const url = URL.parse(request.url ?? "/", "http://localhost");
        if (request.method !== "GET" || url?.pathname !== "/") {
          response.writeHead(404).end();
          return;
        }
        const filters = parseFilters(url.searchParams);
        if (Option.isNone(filters)) {
          response
            .writeHead(400, { "Content-Type": "text/plain" })
            .end(
              "Choose a valid date range and order status. Go back to edit the filters.",
            );
          return;
        }
        const input = filters.value;
        const controller = new AbortController();
        response.once("close", () => controller.abort());
        void Effect.runPromise(run(input), { signal: controller.signal })
          .then((rows) => {
            response
              .writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-store",
              })
              .end(page(input, rows, live));
          })
          .catch(() => {
            if (!controller.signal.aborted)
              response
                .writeHead(503)
                .end("Order report unavailable. Please try again.");
          });
      });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, host, () =>
              process.stdout.write(
                `Order insights (${mode}) on http://${host}:${port}\n`,
              ),
            );
            const stop = () => server.close(() => resolve());
            process.once("SIGINT", stop);
            process.once("SIGTERM", stop);
          }),
      );
    }),
  ),
);
