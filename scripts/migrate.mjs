#!/usr/bin/env node
/**
 * Deploy-time database migrator (node-postgres, `pg`).
 *
 * Runs during `npm run release` (`db:migrate`) as a standalone release step — applying pending files
 * in ../migrations to DATABASE_URL. All pending files are applied inside ONE
 * transaction, together with their `_migrations` bookkeeping rows, so either the
 * whole batch lands or none of it does; `pg_advisory_xact_lock` keeps concurrent
 * deployers from interleaving. Each file is recorded in `_migrations` once it
 * succeeds, so re-runs skip it.
 *
 * The connection is borrowed from a `pg.Pool` of size 1 and released in a
 * `finally` block; `pool.end()` follows in the caller.
 *
 * The read is RECURSIVE (migrations/**), so the auth schema shipped in
 * migrations/auth/0001_auth.sql is applied without being moved into the top
 * level. Files are keyed by their path relative to migrations/ and ordered
 * deterministically by `pendingMigrations`.
 *
 * No DATABASE_URL (local / preview builds) -> skip; the PGLite fallback applies
 * the same files at startup instead (see src/lib/db.ts).
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import pg from "pg";
import { listMigrationFiles } from "./migration-files.mjs";
import { pendingMigrations } from "./migration-plan.mjs";

export const MIGRATION_LOCK_KEY = 782461091;

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/**
 * Apply pending migrations inside a single transaction guarded by `pg_advisory_xact_lock`
 * so transaction-mode poolers (Neon `-pooler`, Supabase pooler, PgBouncer) keep the
 * lock pinned cleanly for the transaction and auto-release it on COMMIT/ROLLBACK.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ name: string }> }> }} client
 * @param {string[]} entries
 * @param {(name: string) => Promise<string>} readSql
 * @param {number} [lockKey]
 * @returns {Promise<number>}
 */
export async function applyMigrationsWithClient(
  client,
  entries,
  readSql,
  lockKey = MIGRATION_LOCK_KEY,
) {
  await client.query("BEGIN");
  try {
    await client.query("SAVEPOINT nabd_advisory_lock");
    try {
      await client.query("SELECT pg_advisory_xact_lock($1)", [lockKey]);
      await client.query("RELEASE SAVEPOINT nabd_advisory_lock");
    } catch (err) {
      // Ignore only if the Postgres/proxy feature explicitly disables advisory locks (0A000);
      // roll back to savepoint so the transaction does not remain aborted (25P02).
      if (/** @type {{ code?: string }} */ (err)?.code !== "0A000") throw err;
      await client.query("ROLLBACK TO SAVEPOINT nabd_advisory_lock");
      await client.query("RELEASE SAVEPOINT nabd_advisory_lock");
    }

    await client.query(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const applied = (await client.query("SELECT name FROM _migrations")).rows.map(
      (r) => r.name,
    );

    let count = 0;
    for (const { name } of pendingMigrations(entries, applied)) {
      const text = await readSql(name);
      try {
        // pg's simple-query protocol runs a whole multi-statement file inside this transaction.
        await client.query(text);
        await client.query(
          "INSERT INTO _migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING",
          [name],
        );
      } catch (err) {
        console.error(`[migrate] error applying ${name}`);
        throw err;
      }
      console.log(`[migrate] applied ${name}`);
      count += 1;
    }
    await client.query("COMMIT");
    return count;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ROLLBACK fails when the connection died — keep the original error.
    }
    throw err;
  }
}

async function main() {
  const dbEnvKeys = ["DATABASE_URL", "POSTGRES_URL", "NEON_DATABASE_URL"];
  const configured = dbEnvKeys
    .map((key) => ({ key, value: process.env[key]?.trim() }))
    .filter((entry) => Boolean(entry.value));
  if (configured.length === 0) {
    console.log(
      "[migrate] DATABASE_URL not set — skipping (the PGLite fallback migrates itself).",
    );
    return;
  }
  const distinct = new Set(configured.map((entry) => entry.value));
  if (distinct.size > 1) {
    throw new Error(
      `Conflicting database URLs configured (${configured.map((e) => e.key).join(", ")}); configure exactly one.`,
    );
  }
  const databaseUrl = configured[0].value;

  const entries = await listMigrationFiles(migrationsDir);
  // An app with no schema of its own must not pay for a database connection.
  if (pendingMigrations(entries, []).length === 0) {
    console.log("[migrate] no migrations — nothing to do.");
    return;
  }

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    const count = await applyMigrationsWithClient(client, entries, (name) =>
      readFile(join(migrationsDir, ...name.split("/")), "utf8"),
    );
    console.log(count ? `[migrate] done — ${count} migration(s) applied.` : "[migrate] up to date.");
  } finally {
    client.release();
    await pool.end();
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[migrate] failed:", err?.message || err);
    // pg errors carry the context needed to debug a bad SQL file.
    for (const key of ["code", "detail", "hint", "position", "where"]) {
      if (err?.[key] != null) console.error(`[migrate]   ${key}: ${err[key]}`);
    }
    process.exit(1);
  });
}
