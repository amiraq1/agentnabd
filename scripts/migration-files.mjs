// @ts-check
/**
 * Recursive `migrations/**` file discovery, shared by the deploy migrator and
 * its tests. Kept separate from `migration-plan.mjs` so that module stays
 * dependency-free (it is imported from `src/lib/db.ts`, which the bundler also
 * sees) and so importing this one never runs a migration.
 *
 * Paths are returned relative to `migrations/` with forward slashes, in
 * deterministic byte order — the same shape `pendingMigrations` expects.
 */
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/**
 * @param {string} dir
 * @param {string} base
 * @param {string[]} out
 * @returns {Promise<string[]>}
 */
async function walk(dir, base, out) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, base, out);
    } else if (entry.isFile() && entry.name.endsWith(".sql")) {
      out.push(relative(base, full).split(sep).join("/"));
    }
  }
  return out;
}

/**
 * Every `.sql` file under `migrationsDir`, recursively, as relative paths.
 * A missing directory is "no migrations", not an error.
 * @param {string} migrationsDir
 * @returns {Promise<string[]>}
 */
export async function listMigrationFiles(migrationsDir) {
  let files;
  try {
    files = await walk(migrationsDir, migrationsDir, []);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === "ENOENT") return [];
    throw err;
  }
  return files.sort((a, b) => {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  });
}
