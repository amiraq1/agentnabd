import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isMigrationFile, migrationName, pendingMigrations } from "./migration-plan.mjs";
import { projectRoot } from "./with-app-env.mjs";

const AUTH_MIGRATION = "0001_auth.sql";

/**
 * The auth-on copy of the Better Auth schema and its source, or null when the
 * app has kept the schema only in migrations/auth/ (the shipped state).
 */
function authSchemaCopy(root) {
  const copy = join(root, "migrations", AUTH_MIGRATION);
  const source = join(root, "migrations/auth", AUTH_MIGRATION);
  if (!existsSync(copy) || !existsSync(source)) return null;
  return { copy: readFileSync(copy, "utf8"), source: readFileSync(source, "utf8") };
}

test("_migrations keys on the path relative to migrations/, not the bare filename", () => {
  assert.equal(migrationName("/migrations/0002_todos.sql"), "0002_todos.sql");
  assert.equal(migrationName("migrations/auth/0001_auth.sql"), "auth/0001_auth.sql");
  assert.equal(migrationName("/migrations/auth/0001_auth.sql"), "auth/0001_auth.sql");
  assert.equal(migrationName("0001_auth.sql"), "0001_auth.sql");
});

test("Windows separators and ./ prefixes resolve to the same key", () => {
  assert.equal(migrationName("C:\\app\\migrations\\auth\\0001_auth.sql"), "auth/0001_auth.sql");
  assert.equal(migrationName("./migrations/0003_app.sql"), "0003_app.sql");
});

test("a file already applied by basename is not re-applied from a nested path", () => {
  // Older setups copied migrations/auth/0001_auth.sql into migrations/; a
  // database that already ran it must not run the nested copy a second time.
  assert.deepEqual(pendingMigrations(["/migrations/auth/0001_auth.sql"], ["0001_auth.sql"]), []);
  assert.deepEqual(
    pendingMigrations(["/migrations/auth/0001_auth.sql"], ["auth/0001_auth.sql"]),
    [],
  );
});

test("pending migrations are returned in deterministic path order", () => {
  assert.deepEqual(
    pendingMigrations(
      ["/migrations/0003_c.sql", "/migrations/auth/0001_auth.sql", "/migrations/0001_a.sql"],
      ["0001_a.sql"],
    ),
    [
      { name: "0003_c.sql", path: "/migrations/0003_c.sql" },
      { name: "auth/0001_auth.sql", path: "/migrations/auth/0001_auth.sql" },
    ],
  );
});

test("non-.sql entries are dropped (a directory walk also yields folder names)", () => {
  assert.equal(isMigrationFile("auth"), false);
  assert.equal(isMigrationFile("/migrations/auth/0001_auth.sql"), true);
  assert.deepEqual(pendingMigrations(["auth", "README.md"], []), []);
});

test("the recursive plan discovers the auth schema shipped in migrations/auth/", () => {
  const migrationsDir = join(projectRoot(), "migrations");
  const files = [
    ...readdirSync(join(migrationsDir, "auth")).map((name) => `auth/${name}`),
  ];
  assert.ok(files.includes("auth/0001_auth.sql"));
  assert.deepEqual(pendingMigrations(files, []), [
    { name: "auth/0001_auth.sql", path: "auth/0001_auth.sql" },
  ]);
});

test("this workspace's auth schema copy is byte-identical to its source", () => {
  // An edited copy diverges silently: basename keying skips it on a database
  // that already ran the original, and applies it on a fresh PGLite preview.
  const pair = authSchemaCopy(projectRoot());
  if (pair === null) return; // no copy left behind — the nested source is applied as-is
  assert.equal(
    pair.copy,
    pair.source,
    "migrations/0001_auth.sql has been edited — it must stay a verbatim copy of migrations/auth/0001_auth.sql",
  );
});

test("the copy check reads both files and catches an edit", () => {
  const root = mkdtempSync(join(tmpdir(), "auth-schema-"));
  mkdirSync(join(root, "migrations/auth"), { recursive: true });
  writeFileSync(join(root, "migrations/auth", AUTH_MIGRATION), "create table t ();\n");
  assert.equal(authSchemaCopy(root), null);

  writeFileSync(join(root, "migrations", AUTH_MIGRATION), "create table t ();\n");
  const same = authSchemaCopy(root);
  assert.equal(same.copy, same.source);

  writeFileSync(join(root, "migrations", AUTH_MIGRATION), "create table t (x int);\n");
  const drifted = authSchemaCopy(root);
  assert.notEqual(drifted.copy, drifted.source);
});
