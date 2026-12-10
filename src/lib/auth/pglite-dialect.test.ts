import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { CompiledQuery, Kysely } from "kysely";
import ts from "typescript";

// pglite-dialect.ts uses a TS constructor parameter property (`private readonly`),
// which Node's strip-only loader does not strip without full TS compilation.
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith("/pglite-dialect.ts")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const transpiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      });
      return { format: "module", source: transpiled.outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { pgliteDialect } = await import("./pglite-dialect.ts");

describe("pgliteDialect (Kysely PGlite adapter and connection serialization)", () => {
  it("serializes acquire/release, handles transactions and query shapes, and preserves shared client on destroy", async () => {
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    let closed = false;
    const fakeClient = {
      async query(sql: string, params: unknown[] = []) {
        executed.push({ sql, params });
        if (sql.startsWith("update ")) {
          return { rows: [{ id: 1 }], affectedRows: 2 };
        }
        return { rows: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }], affectedRows: 0 };
      },
      async close() {
        closed = true;
      },
    };

    const dialect = pgliteDialect(() => fakeClient as unknown as PGlite);
    const driver = dialect.createDriver();
    await driver.init();

    const c1 = await driver.acquireConnection();
    let secondAcquired = false;
    const c2Promise = driver.acquireConnection().then((conn) => {
      secondAcquired = true;
      return conn;
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(secondAcquired, false, "Second acquireConnection must queue until releaseConnection");

    await assert.rejects(() => driver.releaseConnection({} as never), /Invalid connection/);
    await driver.releaseConnection(c1);
    const c2 = await c2Promise;
    assert.equal(c2, c1);

    await driver.beginTransaction(c2, { isolationLevel: "serializable" });
    await driver.commitTransaction(c2);
    await driver.beginTransaction(c2, {});
    await driver.rollbackTransaction(c2);

    const updateRes = await c2.executeQuery(CompiledQuery.raw("update items set x = 1"));
    assert.equal(updateRes.numAffectedRows, 2n);

    const selectRes = await c2.executeQuery(CompiledQuery.raw("select n from items"));
    assert.equal(selectRes.numAffectedRows, undefined);
    assert.equal(selectRes.rows.length, 5);

    const chunks: number[] = [];
    for await (const batch of c2.streamQuery(CompiledQuery.raw("select n from items"), 2)) {
      chunks.push(batch.rows.length);
    }
    assert.deepEqual(chunks, [2, 2, 1]);

    await assert.rejects(async () => {
      for await (const _ of c2.streamQuery(CompiledQuery.raw("select 1"), 0)) {
        // invalid chunkSize
      }
    }, /positive integer/);

    await driver.releaseConnection(c2);
    await driver.destroy();
    assert.equal(closed, false, "destroy() must not close the shared PGlite singleton");
    assert.equal(executed.some((q) => q.sql === "start transaction isolation level serializable"), true);
    assert.equal(executed.some((q) => q.sql === "begin"), true);
    assert.equal(executed.some((q) => q.sql === "commit"), true);
    assert.equal(executed.some((q) => q.sql === "rollback"), true);
  });

  it("executes real SQL queries and transactions via Kysely over in-memory PGlite", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    const db = new Kysely<{ items: { id: number; label: string } }>({
      dialect: pgliteDialect(() => pg),
    });
    try {
      await pg.exec("create table items (id int primary key, label text not null);");
      await db.transaction().execute(async (trx) => {
        await trx.insertInto("items").values({ id: 1, label: "أول" }).execute();
        await trx.insertInto("items").values({ id: 2, label: "ثان" }).execute();
      });
      const rows = await db.selectFrom("items").selectAll().orderBy("id").execute();
      assert.deepEqual(rows, [
        { id: 1, label: "أول" },
        { id: 2, label: "ثان" },
      ]);
    } finally {
      await db.destroy();
      await pg.close();
    }
  });
});
