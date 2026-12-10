/**
 * Authoritative database URL & configuration resolver shared between `db.ts`
 * and security modules so the app and security layer never disagree on the
 * active backend (P3-02).
 */

export const SHARED_DB_ENV_KEYS = [
  "DATABASE_URL",
  "POSTGRES_URL",
  "NEON_DATABASE_URL",
] as const;

export type SharedDbEnvKey = (typeof SHARED_DB_ENV_KEYS)[number];

export type DbBackend = "postgres" | "pglite";

export interface DbConfig {
  backend: DbBackend;
  /** Set only when `backend === "postgres"`; already trimmed. */
  databaseUrl?: string;
  /** Which environment variable supplied the URL. */
  sourceKey?: SharedDbEnvKey;
  errors: string[];
}

function isValidPostgresUrl(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "is not a valid URL";
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return "must use postgres:// or postgresql://";
  }
  if (!parsed.hostname) return "is missing a host";
  return null;
}

/**
 * Resolve which database backend an environment selects.
 *
 * - No URL at all -> PGlite (development / single-instance fallback).
 * - One distinct valid URL -> Postgres.
 * - Multiple conflicting URLs or malformed URL -> Postgres with `errors`;
 *   callers MUST fail closed rather than silently picking one.
 */
export function resolveDbConfig(env: NodeJS.ProcessEnv = process.env): DbConfig {
  const configured: { key: SharedDbEnvKey; value: string }[] = [];
  for (const key of SHARED_DB_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value) configured.push({ key, value });
  }

  if (configured.length === 0) {
    return { backend: "pglite", errors: [] };
  }

  const errors: string[] = [];
  const first = configured[0]!;
  if (configured.length > 1) {
    const distinct = new Set(configured.map((entry) => entry.value));
    if (distinct.size > 1) {
      errors.push(
        `conflicting database URLs are set (${configured
          .map((entry) => entry.key)
          .join(", ")}); configure exactly one`,
      );
    }
  }

  const urlError = isValidPostgresUrl(first.value);
  if (urlError) errors.push(`${first.key} ${urlError}`);

  return {
    backend: "postgres",
    databaseUrl: first.value,
    sourceKey: first.key,
    errors,
  };
}
