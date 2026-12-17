#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-json-in-effect -- Standalone maintainer script.
// Runs this tree's migrations on a copy of a real state database, so an upgrade build's first launch
// is rehearsed before it touches ~/.t3. The copy is taken with SQLite's online backup, which is safe
// while the installed app is using the source.
//
//   node apps/server/scripts/rehearse-migrations.ts <copy-dir> [source]

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../src/persistence/Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const [copyDir, source = NodePath.join(NodeOS.homedir(), ".t3/userdata/statev2.sqlite")] =
  process.argv.slice(2);
if (copyDir === undefined) {
  console.error("usage: rehearse-migrations.ts <copy-dir> [source]");
  process.exit(2);
}
const target = NodePath.join(copyDir, "statev2.sqlite");
if (NodePath.resolve(target) === NodePath.resolve(source)) {
  console.error("The copy would overwrite the source.");
  process.exit(2);
}
NodeFS.mkdirSync(copyDir, { recursive: true });
for (const suffix of ["", "-wal", "-shm"]) NodeFS.rmSync(target + suffix, { force: true });

const started = Date.now();
NodeChildProcess.execFileSync("sqlite3", [`file:${source}?mode=ro`, `.backup '${target}'`], {
  stdio: "inherit",
});
const copied = Date.now();

const rehearse = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const latest = () =>
    sql<{ id: number; name: string }>`
      SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id DESC LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]));
  const before = yield* latest();
  yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
  const executed = yield* runMigrations();
  const after = yield* latest();
  const [check] = yield* sql<{ quick_check: string }>`PRAGMA quick_check`;
  yield* Console.log(
    JSON.stringify({
      source,
      copy: target,
      copySeconds: (copied - started) / 1000,
      migrateSeconds: (Date.now() - copied) / 1000,
      before,
      after,
      executed: executed.length,
      quickCheck: check?.quick_check,
    }),
  );
  if (check?.quick_check !== "ok") return yield* Effect.die("quick_check failed");
}).pipe(Effect.provide(NodeSqliteClient.layer({ filename: target })));

NodeRuntime.runMain(rehearse);
