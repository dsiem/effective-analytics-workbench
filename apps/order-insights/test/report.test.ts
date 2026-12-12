import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect, Option } from "effect";
import { localReport, parseFilters } from "../src/report.js";
import { page } from "../src/page.js";

test("rejects malformed, reversed and out-of-domain filters", () => {
  for (const search of [
    "from=1992-02-31",
    "from=1996-01-01&to=1995-01-01",
    "status=Z",
  ]) {
    assert.ok(Option.isNone(parseFilters(new URLSearchParams(search))));
  }
});

test("DuckDB binds both inclusive bounds and status on the same plan", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const run = yield* localReport;
        const day = { from: "1992-01-15", to: "1992-01-15" };
        assert.deepEqual(yield* run({ ...day, status: "P" }), [
          { priority: "1-URGENT", status: "P", orders: 1n },
        ]);
        const empty = { ...day, status: "F" } as const;
        const rows = yield* run(empty);
        assert.deepEqual(rows, []);
        assert.match(page(empty, rows, false), /No matching orders/);
        const defaults = Option.getOrThrow(parseFilters(new URLSearchParams()));
        const all = yield* run(defaults);
        assert.equal(
          all.reduce((sum, row) => sum + row.orders, 0n),
          71n,
        );
        assert.match(page(defaults, all, false), /DuckDB · Demo data/);
      }),
    ),
  );
});

test("each order contributes to one visible status bucket", () => {
  const filters = Option.getOrThrow(parseFilters(new URLSearchParams()));
  const priority = "1-URGENT";
  const open = { priority, status: "O", orders: 2n };
  const mixed = page(
    filters,
    [
      open,
      { priority, status: null, orders: 3n },
      { priority, status: "Z", orders: 4n },
    ],
    false,
  );
  assert.match(
    mixed,
    /<td>2<\/td><td>0<\/td><td>0<\/td><td>7<\/td>\s*<td><strong>9<\/strong>/,
  );
  const filtered = page({ ...filters, status: "O" }, [open], false);
  assert.doesNotMatch(filtered, /class="(?:F|P|other)"/);
  assert.match(filtered, /<td>2<\/td>\s*<td><strong>2<\/strong>/);
});
