import { Effect } from "effect";
import {
  decodeExactlyOne,
  makePlans,
  planRecord,
  prepareReads,
  type SqlValue,
  type ReadCell,
} from "./compute-plans.js";
import type { SparkTarget } from "./planner.js";
import type { Command, Query } from "./query.js";
import {
  catalogObservations,
  describeTable,
  validateSparkCatalog,
} from "./spark-catalog.js";
import type { Plan, Compute } from "./spark.js";

export type ExecuteOrdered<E> = (
  statement: string,
  values: readonly SqlValue[],
) => Effect.Effect<readonly object[], E>;

export function makeSpark<const Target extends string, E>(
  executeSql: ExecuteOrdered<E>,
  target: SparkTarget & { readonly id: Target },
  readCell?: ReadCell,
): Compute<Target, E> {
  const describe = describeTable(executeSql);
  const { checked, planDynamic, planWith } = makePlans(
    { ...target, dialect: "spark" },
    {},
    (sources) => validateSparkCatalog(describe, sources),
    readCell,
  );
  const submit = <Q extends Query | Command>(
    plan: Plan<Q, Target>,
    input: unknown,
    kind: "read" | "command",
  ) =>
    Effect.gen(function* () {
      const program = yield* checked(plan, kind);
      const values = yield* program.encode(input);
      const rows = yield* executeSql(program.sql, values);
      return { rows, decode: program.decode };
    });

  const execute = <Q extends Query>(plan: Plan<Q, Target>, input: unknown) =>
    Effect.gen(function* () {
      const { rows, decode } = yield* submit(plan, input, "read");
      return yield* Effect.forEach(rows, decode);
    });
  const batchPlanner = () => {
    const observations = catalogObservations();
    return planWith((sources) =>
      validateSparkCatalog(describe, sources, observations),
    );
  };
  const exactlyOne = <Q extends Query>(plan: Plan<Q, Target>, input: unknown) =>
    Effect.flatMap(submit(plan, input, "read"), ({ rows, decode }) =>
      decodeExactlyOne(rows, decode),
    );
  return {
    plan: planDynamic,
    prepare: prepareReads(batchPlanner, execute, exactlyOne),
    planTogether: (statements, options) =>
      Effect.suspend(() => planRecord(statements, batchPlanner(), options)),
    planDynamic,
    run: (query, ...[input = {}]) =>
      Effect.flatMap(planDynamic(query), (plan) => execute(plan, input)),
    execute,
    exactlyOne,
    write: (plan, input) => Effect.asVoid(submit(plan, input, "command")),
  };
}
