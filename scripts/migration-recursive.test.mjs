/**
 * Recursive migration discovery, end to end: the deploy migrator's own file
 * walk must find `migrations/auth/0001_auth.sql`, and applying what it finds
 * must succeed against Postgres (PGLite here) and be recorded once.
 */
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { listMigrationFiles } from "./migration-files.mjs";
import { pendingMigrations } from "./migration-plan.mjs";
import { projectRoot } from "./with-app-env.mjs";

const migrationsDir = join(projectRoot(), "migrations");
const AUTH_MIGRATION = "auth/0001_auth.sql";

test("listMigrationFiles walks migrations/ recursively, in stable order", async () => {
  const files = await listMigrationFiles(migrationsDir);
  assert.ok(files.includes(AUTH_MIGRATION), `expected ${AUTH_MIGRATION} in ${files.join(", ")}`);
  assert.deepEqual(files, [...files].sort());
  assert.equal(
    files.some((file) => file.includes("\\")),
    false,
    "paths must use forward slashes on every platform",
  );
});

test("a missing migrations/ directory is empty, not an error", async () => {
  const root = mkdtempSync(join(tmpdir(), "no-migrations-"));
  assert.deepEqual(await listMigrationFiles(join(root, "migrations")), []);
});

test("nested directories are discovered at any depth", async () => {
  const root = mkdtempSync(join(tmpdir(), "deep-migrations-"));
  mkdirSync(join(root, "migrations", "auth", "vendor"), { recursive: true });
  writeFileSync(join(root, "migrations", "0002_app.sql"), "select 1;\n");
  writeFileSync(join(root, "migrations", "auth", "vendor", "0003_more.sql"), "select 1;\n");
  writeFileSync(join(root, "migrations", "auth", "notes.txt"), "ignored\n");

  const files = await listMigrationFiles(join(root, "migrations"));
  assert.deepEqual(files, ["0002_app.sql", "auth/vendor/0003_more.sql"]);
  assert.deepEqual(
    pendingMigrations(files, []).map((migration) => migration.name),
    ["0002_app.sql", "auth/vendor/0003_more.sql"],
  );
});

test("the deploy migrator applies the nested auth schema and records it once", async () => {
  const files = await listMigrationFiles(migrationsDir);
  const pending = pendingMigrations(files, []);
  assert.ok(pending.some((migration) => migration.name === AUTH_MIGRATION));

  const pg = new PGlite();
  await pg.waitReady;
  try {
    await pg.exec(
      "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    for (const { name } of pending) {
      const text = readFileSync(join(migrationsDir, ...name.split("/")), "utf8");
      await pg.transaction(async (tx) => {
        await tx.exec(text);
        await tx.query("insert into _migrations (name) values ($1)", [name]);
      });
    }

    const applied = await pg.query("select name from _migrations order by name");
    const appliedNames = applied.rows.map((row) => row.name);
    assert.ok(appliedNames.includes(AUTH_MIGRATION), `applied: ${appliedNames.join(", ")}`);

    const tables = await pg.query(
      "select table_name from information_schema.tables where table_schema = 'public'",
    );
    const tableNames = tables.rows.map((row) => row.table_name);
    for (const table of ["user", "session", "account", "verification"]) {
      assert.ok(tableNames.includes(table), `missing table ${table}`);
    }

    // A second deploy pass must be a no-op — the whole point of _migrations.
    assert.deepEqual(pendingMigrations(files, appliedNames), []);
  } finally {
    await pg.close();
  }
});
