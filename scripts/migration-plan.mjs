// @ts-check
/**
 * Migration bookkeeping shared by the two appliers — `scripts/migrate.mjs`
 * (deploy, recursive `readdir`) and `src/lib/db.ts` (PGLite preview,
 * `import.meta.glob`).
 *
 * Both appliers walk `migrations/` RECURSIVELY, so `migrations/auth/0001_auth.sql`
 * is discovered and applied as-is; nothing has to be copied up into the top level
 * (a copy that is still there is tolerated — see below).
 *
 * Applied files are keyed by their path relative to `migrations/` (e.g.
 * `auth/0001_auth.sql`), which is unambiguous and keeps the order stable. A file
 * whose BASENAME was already applied from another directory is skipped, so a
 * database that ran `0001_auth.sql` from the top level does not run the nested
 * copy again after this change.
 */

/**
 * The `_migrations` key for a migration path: its path relative to the
 * `migrations/` directory, with forward slashes (Windows paths included).
 * @param {string} path
 * @returns {string}
 */
export function migrationName(path) {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const marker = "/migrations/";
  const markerIndex = normalized.lastIndexOf(marker);
  if (markerIndex !== -1) return normalized.slice(markerIndex + marker.length);
  if (normalized.startsWith("migrations/")) return normalized.slice("migrations/".length);
  return normalized;
}

/**
 * @param {string} name
 * @returns {string}
 */
function basename(name) {
  return name.split("/").pop() ?? name;
}

/**
 * @param {string} path
 * @returns {boolean}
 */
export function isMigrationFile(path) {
  return migrationName(path).endsWith(".sql");
}

/**
 * Deterministic byte-order comparison — never locale collation, so the deploy
 * applier and the PGLite applier always agree on the order of two names.
 * @param {{ name: string }} a
 * @param {{ name: string }} b
 * @returns {number}
 */
function compareMigrations(a, b) {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

/**
 * Migrations in `paths` that are not yet in `applied`, in apply order.
 * Non-`.sql` entries (a directory walk also yields folder names) are dropped.
 * @param {Iterable<string>} paths
 * @param {Iterable<string>} applied
 * @returns {Array<{ name: string, path: string }>}
 */
export function pendingMigrations(paths, applied) {
  const done = new Set([...applied].map(migrationName));
  const doneBasenames = new Set([...done].map(basename));
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Array<{ name: string, path: string }>} */
  const pending = [];

  for (const path of paths) {
    if (!isMigrationFile(path)) continue;
    const name = migrationName(path);
    if (seen.has(name)) continue;
    seen.add(name);
    // Same file applied earlier under its bare name (e.g. a copy that used to
    // live in migrations/): do not run it a second time.
    if (done.has(name) || doneBasenames.has(basename(name))) continue;
    pending.push({ name, path });
  }

  return pending.sort(compareMigrations);
}
