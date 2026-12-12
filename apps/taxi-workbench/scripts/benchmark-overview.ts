import { parseArgs } from "node:util";
import { Effect, Exit, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { Filters } from "@effective-analytics/taxi-contracts/filters";
import type { Overview } from "@effective-analytics/taxi-contracts/overview";
import { Settings } from "../server/src/settings.js";
import { Warehouse } from "../server/src/warehouse.js";
import { Workspace } from "../server/src/workspace.js";
import { makeTaxiSnapshot } from "../server/src/taxi/snapshot.js";
import { makeOverview } from "../server/src/taxi/overview.js";
import { makeOverview as makeReference } from "./reference-overview.js";

const usage = `Usage: node --env-file-if-exists=.env --conditions=analytics-source --import tsx scripts/benchmark-overview.ts [--runs 2] [--history] FILTER FILTER [FILTER ...]
Pass distinct query strings, such as '' 'zip=10001' 'from=2016-01-01&to=2016-01-07'.
The first filter runs on a fresh overview instance. Remaining filters run on that same instance.
Warehouse caches remain enabled. --history reports cache and execution metrics after timing.
Parity compares report fields and ignores the query timestamp.`;

const statementPath = "/api/2.0/sql/statements";
const responseHandle = Schema.Struct({
  statement_id: Schema.NonEmptyString,
  status: Schema.Struct({ state: Schema.String }),
});
const decodeHandle = Schema.decodeUnknownOption(responseHandle);
const optionalNumber = Schema.optionalKey(Schema.Finite);
const historyRow = Schema.Struct({
  query_id: Schema.NonEmptyString,
  status: Schema.String,
  duration: optionalNumber,
  metrics: Schema.optionalKey(
    Schema.Struct({
      total_time_ms: optionalNumber,
      compilation_time_ms: optionalNumber,
      execution_time_ms: optionalNumber,
      result_fetch_time_ms: optionalNumber,
      read_bytes: optionalNumber,
      read_remote_bytes: optionalNumber,
      read_cache_bytes: optionalNumber,
      task_total_time_ms: optionalNumber,
      pruned_files_count: optionalNumber,
      read_files_count: optionalNumber,
      result_from_cache: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
const historySchema = Schema.Struct({
  res: Schema.optionalKey(Schema.Array(historyRow)),
});

type Statement = {
  started: number;
  id?: string;
  state?: string;
  durationMs?: number;
};
type Sample = {
  variant: "reference" | "candidate";
  phase: "cold" | "warm";
  filter: Filters;
  round: number;
  durationMs: number;
  statements: readonly Omit<Statement, "started">[];
  outcome: "success" | "query failed" | "statement not observed";
};

let active: Statement[] | undefined;
const timedFetch: typeof fetch = async (input, init) => {
  const sample = active;
  const started = performance.now();
  const url = new URL(input instanceof Request ? input.url : input);
  const method =
    init?.method ?? (input instanceof Request ? input.method : "GET");
  const submit = method === "POST" && url.pathname === statementPath;
  const poll =
    method === "GET" &&
    /^\/api\/2\.0\/sql\/statements\/[^/]+$/.test(url.pathname);
  const submission: Statement = { started };
  if (submit) sample?.push(submission);
  const response = await fetch(input, init);
  const received = performance.now();
  if (sample && (submit || poll)) {
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => undefined);
    const handle = decodeHandle(body);
    if (handle._tag === "Some") {
      const { statement_id, status } = handle.value;
      const statement = submit
        ? submission
        : sample.find(({ id }) => id === statement_id);
      if (statement) {
        statement.id = statement_id;
        statement.state = status.state;
        if (status.state !== "PENDING" && status.state !== "RUNNING") {
          statement.durationMs = received - statement.started;
        }
      }
    }
  }
  return response;
};

const services = Warehouse.layer.pipe(
  Layer.provideMerge(Workspace.layer),
  Layer.provideMerge(Settings.layer),
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, timedFetch)),
);

function write(report: object) {
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

const sections = ["summary", "daily", "hourly", "zones"] as const;

function comparisonRows({ summary, daily, hourly, zones }: Overview) {
  return {
    summary: [summary],
    daily,
    hourly,
    zones: zones.toSorted((a, b) => a.zip.localeCompare(b.zip)),
  };
}

function mismatchPath(reference: Overview, candidate: Overview) {
  const expected = comparisonRows(reference);
  const actual = comparisonRows(candidate);
  for (const section of sections) {
    if (expected[section].length !== actual[section].length)
      return `${section}.length`;
    for (const [index, row] of expected[section].entries()) {
      const match = actual[section][index];
      if (!match) return `${section}[${index}]`;
      for (const [field, value] of Object.entries(row)) {
        const other: unknown = Reflect.get(match, field);
        if (value === other) continue;
        if (
          field !== "trips" &&
          field !== "hour" &&
          typeof value === "number" &&
          typeof other === "number" &&
          Math.abs(other - value) <=
            1e-9 * Math.max(1, Math.abs(value), Math.abs(other))
        )
          continue;
        return `${section}[${index}].${field}`;
      }
    }
  }
}

function measure(
  run: Effect.Effect<Overview, unknown>,
  context: Pick<Sample, "variant" | "phase" | "filter" | "round">,
) {
  return Effect.gen(function* () {
    const statements: Statement[] = [];
    active = statements;
    const started = performance.now();
    const result = yield* Effect.exit(run);
    const durationMs = performance.now() - started;
    active = undefined;
    const outcome = Exit.isFailure(result)
      ? "query failed"
      : statements.length > 0 &&
          statements.every(({ state }) => state === "SUCCEEDED")
        ? "success"
        : "statement not observed";
    return {
      sample: {
        ...context,
        durationMs,
        outcome,
        statements: statements.map(({ started: _, ...statement }) => statement),
      } satisfies Sample,
      result,
    };
  });
}

function history(
  statementIds: readonly string[],
  warehouseId: string,
  startTime: number,
) {
  return Effect.gen(function* () {
    const workspace = yield* Workspace;
    const found = new Set<string>();
    for (let offset = 0; offset < statementIds.length; offset += 25) {
      const ids = statementIds.slice(offset, offset + 25);
      const query = new URLSearchParams({
        include_metrics: "true",
        max_results: String(ids.length),
        "filter_by.query_start_time_range.start_time_ms": String(startTime),
        "filter_by.warehouse_ids": warehouseId,
      });
      for (const id of ids) query.append("filter_by.statement_ids", id);
      const result = yield* workspace
        .request(`/api/2.0/sql/history/queries?${query.toString()}`)
        .pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(historySchema)),
          Effect.exit,
        );
      if (Exit.isFailure(result)) {
        write({
          kind: "history",
          error: "Query History request failed",
          unreported: statementIds.length - found.size,
        });
        return;
      }
      for (const row of result.value.res ?? []) {
        if (!ids.includes(row.query_id)) continue;
        write({ kind: "history", ...row });
        found.add(row.query_id);
      }
    }
    write({
      kind: "history-coverage",
      found: found.size,
      requested: statementIds.length,
    });
  });
}

function benchmark(
  filters: readonly Filters[],
  rounds: number,
  withHistory: boolean,
) {
  return Effect.gen(function* () {
    const warehouse = yield* Warehouse;
    const { tripSnapshotTable, warehouseId } = yield* Settings;
    const taxi = makeTaxiSnapshot(warehouse, tripSnapshotTable);
    yield* taxi;
    const queryStartTime = Date.now() - 60_000;
    const samples: Sample[] = [];
    let mismatches = 0;
    for (let round = 1; round <= rounds; round++) {
      const reference = yield* makeReference(taxi);
      const candidate = yield* makeOverview(taxi);
      for (const [index, filter] of filters.entries()) {
        const phase = index === 0 ? "cold" : "warm";
        const variants = { reference, candidate };
        const order: readonly [Sample["variant"], Sample["variant"]] =
          round % 2 ? ["reference", "candidate"] : ["candidate", "reference"];
        const run = (variant: Sample["variant"]) =>
          measure(variants[variant].overview(filter), {
            variant,
            phase,
            filter,
            round,
          });
        const left = yield* run(order[0]);
        const right = yield* run(order[1]);
        for (const { sample } of [left, right]) {
          samples.push(sample);
          write({ kind: "sample", ...sample });
        }
        if (Exit.isSuccess(left.result) && Exit.isSuccess(right.result)) {
          const mismatch =
            order[0] === "reference"
              ? mismatchPath(left.result.value, right.result.value)
              : mismatchPath(right.result.value, left.result.value);
          if (mismatch) {
            mismatches++;
            write({ kind: "mismatch", filter, round, path: mismatch });
          }
        }
      }
    }
    for (const filter of filters) {
      for (const variant of ["reference", "candidate"]) {
        const matching = samples.filter(
          (sample) => sample.filter === filter && sample.variant === variant,
        );
        const times = matching
          .filter(({ outcome }) => outcome === "success")
          .map(({ durationMs }) => durationMs)
          .sort((a, b) => a - b);
        const median = times[Math.floor(times.length / 2)];
        const lower = times[Math.floor((times.length - 1) / 2)];
        write({
          kind: "summary",
          variant,
          filter,
          phase: matching[0]?.phase,
          successes: times.length,
          failures: matching.length - times.length,
          medianMs:
            median === undefined || lower === undefined
              ? null
              : (median + lower) / 2,
          minMs: times[0] ?? null,
          maxMs: times.at(-1) ?? null,
        });
      }
    }
    const failures = samples.filter(
      ({ outcome }) => outcome !== "success",
    ).length;
    write({ kind: "verdict", mismatches, failures });
    if (mismatches || failures) process.exitCode = 1;
    if (withHistory) {
      const ids = samples.flatMap(({ statements }) =>
        statements.flatMap(({ id }) => (id ? [id] : [])),
      );
      yield* history(ids, warehouseId, queryStartTime);
    }
  });
}

function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      runs: { type: "string", default: "2" },
      history: { type: "boolean" },
    },
  });
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return Effect.void;
  }
  const rounds = Number(values.runs);
  if (!Number.isSafeInteger(rounds) || rounds < 1 || positionals.length < 2) {
    throw new Error("Invalid arguments");
  }
  const decodeFilters = Schema.decodeUnknownSync(Filters, {
    onExcessProperty: "error",
  });
  const filters = positionals.map((input) =>
    decodeFilters(Object.fromEntries(new URLSearchParams(input))),
  );
  const keys = new Set(
    filters.map(({ from, to, zip }) => JSON.stringify([from, to, zip])),
  );
  if (keys.size !== filters.length) throw new Error("Filters must be distinct");
  return benchmark(filters, rounds, values.history ?? false).pipe(
    Effect.provide(services),
  );
}

try {
  const result = await Effect.runPromiseExit(main());
  if (Exit.isFailure(result)) {
    process.stderr.write(
      "Benchmark setup failed. Check warehouse and snapshot configuration.\n",
    );
    process.exitCode = 1;
  }
} catch {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 1;
}
