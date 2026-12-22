import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { pool } from "../src/db.js";
import staffProductsRouter from "../src/routes/staff-products.js";

async function withStaffProductsServer(run) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { account: { role: "employee" } };
    next();
  });
  app.use("/", staffProductsRouter);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("bulk product visibility publishes the selected products in one transaction", async () => {
  const originalConnect = pool.connect;
  const queries = [];
  pool.connect = async () => ({
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.startsWith("UPDATE products")) {
        return { rowCount: params[1].length, rows: params[1].map((id) => ({ id, active: params[0] })) };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  });

  try {
    await withStaffProductsServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/products/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productIds: ["producto-a", "producto-b", "producto-a"], active: true }),
      });

      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        products: [
          { id: "producto-a", active: true },
          { id: "producto-b", active: true },
        ],
      });
      assert.deepEqual(queries.map(({ sql }) => sql), [
        "BEGIN",
        "UPDATE products SET active = $1 WHERE id = ANY($2::text[]) RETURNING id, active",
        "COMMIT",
      ]);
      assert.deepEqual(queries[1].params, [true, ["producto-a", "producto-b"]]);
    });
  } finally {
    pool.connect = originalConnect;
  }
});

test("bulk product visibility rolls back when any selected product is missing", async () => {
  const originalConnect = pool.connect;
  const queries = [];
  pool.connect = async () => ({
    async query(sql, params) {
      queries.push(sql);
      if (sql.startsWith("UPDATE products")) {
        return { rowCount: params[1].length - 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  });

  try {
    await withStaffProductsServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/products/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productIds: ["producto-a", "producto-b"], active: true }),
      });

      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), {
        error: "No se encontraron todos los productos seleccionados; no se aplicaron cambios.",
      });
      assert.deepEqual(queries, [
        "BEGIN",
        "UPDATE products SET active = $1 WHERE id = ANY($2::text[]) RETURNING id, active",
        "ROLLBACK",
      ]);
    });
  } finally {
    pool.connect = originalConnect;
  }
});
