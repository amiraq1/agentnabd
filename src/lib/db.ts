import { pendingMigrations } from "../../scripts/migration-plan.mjs";
import { resolveDbConfig } from "./nabd/db-config.server.ts";

/** Which database backend is active. */
export type DbSource = "neon" | "pglite";

// Authoritative resolver shared with the security layer (P3-02).
// An empty/whitespace URL means "unset"; conflicting or malformed URLs are
// retained as errors and every query fails closed instead of silently picking one.
const dbConfig = resolveDbConfig(
  typeof process !== "undefined" ? process.env : {},
);
const databaseUrl = dbConfig.databaseUrl;

/**
 * Active backend: real **Neon/Postgres** when a DB URL is set (deployed /
 * configured sandbox), otherwise a local embedded **PGLite** (Postgres compiled
 * to WASM) so the app has a working database even with nothing configured — the
 * live preview included. Swap in Neon later by just setting `DATABASE_URL`; no
 * code changes.
 */
export const dbSource: DbSource = dbConfig.backend === "postgres" ? "neon" : "pglite";

/**
 * Minimal shared SQL surface, satisfied by both Neon and PGLite. Both the
 * tagged-template and `.query()` forms resolve to an array of row objects:
 *
 *   const sql = await getSql();
 *   const rows = await sql`select * from todos where id = ${id}`; // parameterized
 *   const rows2 = await sql.query("select * from todos where id = $1", [id]);
 */
export interface Sql {
  <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
}

/**
 * Init state lives on globalThis as promises: dev HMR creates new instances of
 * this module, and two instances racing module-level state would open a second
 * pool or run two concurrent PGLite migration passes (whose duplicate
 * `_migrations` insert rejects — and would get memoized, poisoning every later
 * `getSql()`). A failed init clears its slot so the next call retries.
 */
const globalRef = globalThis as typeof globalThis & {
  __pgSqlPromise__?: Promise<Sql>;
  __pgliteInstance__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteMigrateChain__?: Promise<void>;
};

/**
 * Result-type parity: Postgres sends every value as text plus a type OID — the
 * JS value is the DRIVER's parsing choice, and pg and PGLite disagree (pg:
 * int8 -> string, date -> local-midnight Date; PGLite: int8 -> BigInt, which
 * JSON.stringify rejects, date -> UTC Date). Normalize both so preview and
 * production return identical, JSON-safe shapes:
 *   int8/bigint (incl. count(*)) -> number (past 2^53 loses precision — cast
 *                                   `::text` if you ever need huge integers)
 *   date                         -> 'YYYY-MM-DD' string
 *   interval                     -> Postgres interval text
 * numeric already comes back as a string on both (arbitrary precision).
 */
const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

type Run = <T>(text: string, params: unknown[]) => Promise<T[]>;

/** Wrap a query runner in the tagged-template + `.query()` `Sql` surface. */
function toSql(run: Run): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    // Rebuild with $1, $2, … placeholders so values stay parameterized.
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
}

function createNeonSql(): Promise<Sql> {
  globalRef.__pgSqlPromise__ ??= (async () => {
    // Regular Postgres driver: node-postgres (`pg`) — works directly with Neon's
    // pooled endpoint. One pool per process; warm serverless instances reuse it.
    const { Pool, types } = await import("pg");
    types.setTypeParser(OID_INT8, Number);
    types.setTypeParser(OID_DATE, identity);
    types.setTypeParser(OID_INTERVAL, identity);
    const pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      max: 10,
    });
    return toSql(async <T>(text: string, params: unknown[]) => {
      const res = await pool.query(text, params);
      return res.rows as T[];
    });
  })().catch((err) => {
    globalRef.__pgSqlPromise__ = undefined;
    throw err;
  });
  return globalRef.__pgSqlPromise__;
}

async function createPgliteSql(): Promise<Sql> {
  // Embedded Postgres, imported on demand so it never loads on the Neon path.
  // One in-memory instance per process, shared across HMR module instances, so
  // data survives source edits (it resets on dev-server restart).
  globalRef.__pgliteInstance__ ??= (async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite({
      parsers: {
        [OID_INT8]: Number,
        [OID_DATE]: identity,
        [OID_INTERVAL]: identity,
      },
    });
    await pg.waitReady;
    await pg.exec(
      "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    return pg;
  })().catch((err) => {
    globalRef.__pgliteInstance__ = undefined;
    throw err;
  });
  const pg = await globalRef.__pgliteInstance__;

  // Apply migrations/ (the single schema source) so preview matches production.
  // SQL is inlined by the bundler via import.meta.glob (no runtime fs); applied
  // files are tracked in _migrations. The glob is RECURSIVE (migrations/**), so
  // migrations/auth/0001_auth.sql is applied too — the same set, in the same
  // deterministic order, as scripts/migrate.mjs. Runs once per module instance
  // — so an HMR reload after adding a migration file applies it live — with
  // passes serialized on a global chain so concurrent callers never
  // double-apply.
  const migrate = async (): Promise<void> => {
    let migrations: Record<string, string>;
    try {
      migrations = import.meta.glob("/migrations/**/*.sql", {
        query: "?raw",
        import: "default",
        eager: true,
      }) as Record<string, string>;
    } catch {
      // Fallback for Node.js test execution outside Vite's bundler transform.
      const { readdir, readFile } = await import("node:fs/promises");
      const { dirname, join, resolve } = await import("node:path");
      const { fileURLToPath } = await import("node:url");
      const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../../migrations");
      const loaded: Record<string, string> = {};
      const walk = async (cur: string, relPrefix = ""): Promise<void> => {
        const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          const full = join(cur, entry.name);
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            await walk(full, rel);
          } else if (entry.isFile() && entry.name.endsWith(".sql")) {
            loaded[`/migrations/${rel}`] = await readFile(full, "utf8");
          }
        }
      };
      await walk(dir);
      migrations = loaded;
    }
    const doneRows = await pg.query<{ name: string }>(
      "select name from _migrations",
    );
    const done = doneRows.rows.map((r) => r.name);
    for (const { name, path } of pendingMigrations(Object.keys(migrations), done)) {
      // Apply + record atomically (parity with scripts/migrate.mjs) so a failed
      // statement can't leave a file half-applied but untracked.
      await pg.transaction(async (tx) => {
        await tx.exec(migrations[path]);
        await tx.query("insert into _migrations (name) values ($1)", [name]);
      });
    }
  };
  const pass = (globalRef.__pgliteMigrateChain__ ?? Promise.resolve())
    .catch(() => undefined) // an earlier failed pass must not wedge the chain
    .then(migrate);
  globalRef.__pgliteMigrateChain__ = pass;
  await pass;

  return toSql(async <T>(text: string, params: unknown[]) => {
    const result = await pg.query<T>(text, params);
    return result.rows;
  });
}

let sqlPromise: Promise<Sql> | null = null;

/**
 * Tools whose safety depends on a durable, cross-instance store: approvals must
 * survive between the request that asks and the request that approves, and
 * revoked session ids must be visible to every instance. The embedded PGlite
 * fallback is in-memory and per-process, so enabling these in production would
 * silently lose approvals and re-validate logged-out cookies (NABD-203/501).
 */
const PERSISTENCE_REQUIRED_ENV_KEYS = [
  // GitHub write reads GITHUB_TOKEN (github-write.server.ts, tools.server.ts);
  // NABD_GITHUB_TOKEN is accepted as a deployment alias if a token is wired to it.
  "GITHUB_TOKEN",
  "NABD_GITHUB_TOKEN",
  "NABD_TERMINAL_ENABLED",
  "NABD_MCP_SERVERS_ALLOWLIST",
] as const;

/**
 * Refuse to boot production on the in-memory PGlite fallback when a
 * write-capable tool is enabled. Development and test keep working unchanged
 * (single process, no cross-instance exposure).
 */
export function assertProductionPersistence(env: NodeJS.ProcessEnv = process.env): void {
  const cfg = resolveDbConfig(env);
  if (cfg.backend !== "pglite") return;
  const isProduction =
    env.NODE_ENV === "production" ||
    env.VERCEL === "1" ||
    env.VERCEL_ENV === "production";
  if (!isProduction) return;
  const enabled = PERSISTENCE_REQUIRED_ENV_KEYS.filter((key) => env[key]?.trim());
  if (enabled.length === 0) return;
  throw new Error(
    "[db] Refusing to start: the in-memory PGlite fallback cannot persist approvals " +
      "or session revocations across instances/restarts, but " +
      `${enabled.join(", ")} is set. Configure DATABASE_URL (Postgres/Neon) ` +
      "or disable those tools.",
  );
}

async function createSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db is server-only — call getSql() from a createServerFn handler " +
        "or a server route loader, never from client code.",
    );
  }
  if (dbConfig.errors.length > 0) {
    throw new Error(
      `[db] invalid database configuration: ${dbConfig.errors.join("; ")}`,
    );
  }
  assertProductionPersistence();
  return dbSource === "neon" ? createNeonSql() : createPgliteSql();
}

/**
 * Get the shared, **server-only** SQL client. Neon when `DATABASE_URL` is set,
 * otherwise the local PGLite fallback. Memoized — safe to call per request.
 *
 * Schema comes from every `.sql` file under `migrations/` (recursively),
 * auto-applied before the first query
 * on both backends — define tables there, never inline in server functions.
 */
export function getSql(): Promise<Sql> {
  sqlPromise ??= createSql().catch((err) => {
    sqlPromise = null; // don't memoize failures — let the next call retry
    throw err;
  });
  return sqlPromise;
}

/**
 * The shared PGLite instance (preview only), with every migration applied.
 * Lets Better Auth persist to the SAME embedded DB as app data in preview (via a
 * Kysely dialect). Throws when `DATABASE_URL` is set (that path uses Neon).
 */
export async function getPglite(): Promise<import("@electric-sql/pglite").PGlite> {
  if (dbSource !== "pglite") {
    throw new Error("getPglite() is only available on the PGLite fallback (no DATABASE_URL)");
  }
  await getSql();
  const pg = await globalRef.__pgliteInstance__;
  if (!pg) throw new Error("PGLite instance failed to initialize");
  return pg;
}

/**
 * Finish DB bootstrap before the server handles traffic.
 *
 * - **PGLite** (preview / no `DATABASE_URL`): open the in-memory DB and apply
 *   every `.sql` file under `migrations/`. Idempotent — concurrent callers share
 *   one promise.
 * - **Neon**: no-op (pool is created lazily on first query).
 *
 * Vite `configureServer` awaits this at dev startup; production imports of this
 * module kick it off immediately (see bottom of file).
 */
export function ensureDbReady(): Promise<void> {
  if (dbSource !== "pglite") return Promise.resolve();
  return getSql().then(() => undefined);
}

// Server-only eager start: kick PGLite bootstrap as soon as this module loads in
// Node. Client bundles never hit this path (`getSql` throws in the browser).
const globalBoot = globalThis as typeof globalThis & {
  __pgBootstrapPromise__?: Promise<void>;
};
if (typeof window === "undefined" && dbSource === "pglite") {
  globalBoot.__pgBootstrapPromise__ ??= ensureDbReady().catch((err) => {
    globalBoot.__pgBootstrapPromise__ = undefined;
    console.error("[db] PGLite bootstrap failed:", err);
    // Deliberately NOT rethrown: a failed embedded-DB bootstrap must not
    // crash requests that never touch the DB (plain chat runs without one —
    // the no-DB deployment relies on this). Callers that do need the DB
    // still fail loudly at call time: getSql() retries the bootstrap and
    // surfaces the error there instead of killing the process.
  });
}
