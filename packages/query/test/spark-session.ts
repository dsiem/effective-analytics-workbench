import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export async function makeSparkSession(t: TestContext, python: string) {
  const cwd = await mkdtemp(join(tmpdir(), "effective-query-spark-"));
  const child = spawn(
    python,
    [fileURLToPath(new URL("./spark-session.py", import.meta.url))],
    {
      cwd,
      env: { ...process.env, SPARK_LOCAL_IP: "127.0.0.1" },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const replies = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const closed = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    try {
      const [code] = await closed;
      assert.equal(code, 0, "Spark session exited with an error");
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  });

  return async function requestRows(
    sql: string,
    args: Readonly<Record<string, unknown>> = {},
  ) {
    child.stdin.write(JSON.stringify({ sql, args }) + "\n");
    const line = await replies.next();
    assert.ok(!line.done, "Spark session ended before replying");
    const response: unknown = JSON.parse(line.value);
    assert.ok(response && typeof response === "object");
    if ("error" in response) throw new Error(String(response.error));
    assert.ok("rows" in response && Array.isArray(response.rows));
    return response.rows;
  };
}
