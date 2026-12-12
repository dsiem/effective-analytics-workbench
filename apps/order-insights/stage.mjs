import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

const { name, dependencies } = JSON.parse(readFileSync("package.json", "utf8"));
const target = resolve("dist/app");
mkdirSync(target, { recursive: true });
cpSync("dist/src", target + "/src", { recursive: true });
copyFileSync("app.yaml", target + "/app.yaml");
const runtime = { effect: dependencies.effect };
for (const pkg of ["sql-warehouse", "query"]) {
  const file = execFileSync(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--cache",
      resolve("dist/npm-cache"),
      "--loglevel",
      "error",
      "--pack-destination",
      target,
    ],
    {
      cwd: resolve("../../packages", pkg),
      encoding: "utf8",
    },
  ).trim();
  runtime["@effective-analytics/" + pkg] = "file:" + file;
}
writeFileSync(
  target + "/package.json",
  JSON.stringify(
    {
      name,
      private: true,
      type: "module",
      dependencies: runtime,
    },
    null,
    2,
  ) + "\n",
);
