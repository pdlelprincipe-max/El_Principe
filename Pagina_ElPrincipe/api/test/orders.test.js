import test from "node:test";
import assert from "node:assert/strict";
import { requireCustomer } from "../src/auth.js";
import { createOrderInTransaction, OrderError, parseOrder } from "../src/routes/orders.js";

const branches = [
  { id: "centro", name: "Centro" },
  { id: "norte", name: "Norte" },
  { id: "oeste", name: "Oeste" },
  { id: "sur", name: "Sur" },
];

function createOrderClient(products, inventory) {
  const state = { orderParams: null, items: [], allocations: [], deductions: [] };
  let nextItemId = 1;
  return {
    state,
    async query(sql, params = []) {
      if (sql === "SELECT id, name FROM branches ORDER BY id") {
        return { rows: branches };
      }
      if (sql.includes("FROM products") && sql.includes("active = TRUE")) {
        const rows = sql.includes("branch_id = ANY($1::text[])")
          ? products.filter((product) => {
            const name = String(product.name ?? "")
              .normalize("NFD")
              .replace(/[\u0300-\u036f]/g, "")
              .trim()
              .replace(/\s+/g, " ")
              .toLowerCase();
            return params[0].includes(product.branch_id)
              && (params[1].includes(product.sku) || params[2].includes(name));
          })
          : products.filter((product) => params[0].includes(product.id));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("FROM inventory")) {
        const [productIds, branchIds] = params;
        return {
          rows: inventory
            .filter((stock) => productIds.includes(stock.productId) && branchIds.includes(stock.branch_id))
            .map(({ productId, branch_id, quantity }) => ({ product_id: productId, branch_id, quantity }))
            .sort((left, right) => left.product_id.localeCompare(right.product_id) || left.branch_id.localeCompare(right.branch_id)),
        };
      }
      if (sql.includes("INSERT INTO orders")) {
        state.orderParams = params;
        return { rows: [{ id: "order-1" }] };
      }
      if (sql.startsWith("INSERT INTO order_items")) {
        state.items.push(params);
        return { rows: [{ id: nextItemId++ }] };
      }
      if (sql.startsWith("UPDATE inventory")) {
        state.deductions.push(params);
        return { rowCount: 1 };
      }
      if (sql.startsWith("INSERT INTO order_allocations")) {
        state.allocations.push(params);
        return { rowCount: 1 };
      }
      assert.fail(`Unexpected query: ${sql}`);
    },
  };
}

test("only signed-in customer accounts can submit orders", () => {
  const invoke = (account) => {
    const response = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };
    let nextCalled = false;
    requireCustomer({ session: { account } }, response, () => { nextCalled = true; });
    return { response, nextCalled };
  };

  const guest = invoke(undefined);
  assert.equal(guest.response.statusCode, 401);
  assert.match(guest.response.body.error, /cuenta de cliente/);
  assert.equal(guest.nextCalled, false);

  const employee = invoke({ role: "employee" });
  assert.equal(employee.response.statusCode, 403);
  assert.equal(employee.nextCalled, false);

  const customer = invoke({ role: "customer" });
  assert.equal(customer.response.statusCode, 200);
  assert.equal(customer.nextCalled, true);
});

test("valid pickup orders combine repeated product lines", () => {
  const order = parseOrder({
    name: "Ana Pérez",
    phone: "999 123 456",
    fulfillment: "pickup",
    branchId: "centro",
    items: [
      { productId: "cloro", quantity: 1 },
      { productId: "cloro", quantity: 2 },
    ],
  });

  assert.equal(order.items.length, 1);
  assert.deepEqual(order.items[0], { productId: "cloro", quantity: 3 });
  assert.equal(order.branchId, "centro");
});

test("orders reject missing pickup branches and invalid quantities", () => {
  assert.throws(
    () => parseOrder({ name: "Ana", phone: "999123456", fulfillment: "pickup", items: [{ productId: "cloro", quantity: 1 }] }),
    (error) => error instanceof OrderError && /sede/.test(error.message),
  );
  assert.throws(
    () => parseOrder({ name: "Ana", phone: "999123456", fulfillment: "delivery", address: "Calle 123", district: "Centro", items: [{ productId: "cloro", quantity: 0 }] }),
    (error) => error instanceof OrderError && /cantidad/.test(error.message),
  );
});

test("pickup at any selected branch is allowed when all products have stock at all four branches", async () => {
  const products = [{ id: "multi", name: "Producto compartido", price: "10.00", sku: "SKU-MULTI", branch_id: null }];
  const inventory = branches.map((branch) => ({ productId: "multi", branch_id: branch.id, quantity: 8 }));
  const client = createOrderClient(products, inventory);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "pickup",
    branchId: "oeste",
    items: [{ productId: "multi", quantity: 2 }],
  });

  const result = await createOrderInTransaction(client, order, "account-1");

  assert.equal(result.centralized, false);
  assert.equal(result.pickupBranchId, "oeste");
  assert.equal(result.pickupBranchName, "Oeste");
  assert.equal(client.state.orderParams[4], "oeste");
  assert.deepEqual(client.state.allocations, [[1, "oeste", 2]]);
});

test("pickup allows a branch with enough stock when another branch cannot cover the requested quantity", async () => {
  const products = [{ id: "multi", name: "Producto compartido", price: "10.00", sku: "SKU-MULTI", branch_id: null }];
  const inventory = [
    { productId: "multi", branch_id: "centro", quantity: 3 },
    { productId: "multi", branch_id: "norte", quantity: 1 },
    { productId: "multi", branch_id: "oeste", quantity: 3 },
    { productId: "multi", branch_id: "sur", quantity: 3 },
  ];
  const client = createOrderClient(products, inventory);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "pickup",
    branchId: "sur",
    items: [{ productId: "multi", quantity: 2 }],
  });

  const result = await createOrderInTransaction(client, order, "account-1");

  assert.equal(result.centralized, false);
  assert.equal(result.pickupBranchId, "sur");
  assert.deepEqual(client.state.allocations, [[1, "sur", 2]]);
});

test("pickup centralizes mixed-branch products and reserves stock from their source branches", async () => {
  const products = [
    { id: "central-only", name: "Producto Centro", price: "10.00", sku: "SKU-CENTRO", branch_id: "centro" },
    { id: "north-only", name: "Producto Norte", price: "12.00", sku: "SKU-NORTE", branch_id: "norte" },
  ];
  const inventory = [
    { productId: "central-only", branch_id: "centro", quantity: 3 },
    { productId: "north-only", branch_id: "norte", quantity: 4 },
  ];
  const client = createOrderClient(products, inventory);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "pickup",
    branchId: "sur",
    items: [
      { productId: "central-only", quantity: 1 },
      { productId: "north-only", quantity: 2 },
    ],
  });

  const result = await createOrderInTransaction(client, order, "account-1");

  assert.equal(result.centralized, true);
  assert.equal(result.pickupBranchId, "centro");
  assert.equal(result.pickupBranchName, "Centro");
  assert.equal(client.state.orderParams[4], "centro");
  assert.deepEqual(client.state.allocations, [
    [1, "centro", 1],
    [2, "norte", 2],
  ]);
});

test("delivery still allocates inventory across branches without pickup centralization", async () => {
  const products = [{ id: "multi", name: "Producto compartido", price: "10.00", sku: "SKU-MULTI", branch_id: null }];
  const inventory = [
    { productId: "multi", branch_id: "centro", quantity: 1 },
    { productId: "multi", branch_id: "norte", quantity: 2 },
  ];
  const client = createOrderClient(products, inventory);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "delivery",
    address: "Calle 123",
    district: "Centro",
    items: [{ productId: "multi", quantity: 2 }],
  });

  const result = await createOrderInTransaction(client, order, "account-1");

  assert.equal(result.centralized, false);
  assert.equal(result.pickupBranchId, null);
  assert.equal(client.state.orderParams[4], null);
  assert.deepEqual(client.state.allocations, [
    [1, "centro", 1],
    [1, "norte", 1],
  ]);
});

test("pickup still rejects an order when total stock across all branches is insufficient", async () => {
  const products = [{ id: "single", name: "Producto sin stock", price: "10.00", sku: "SKU-SINGLE", branch_id: "centro" }];
  const client = createOrderClient(products, []);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "pickup",
    branchId: "norte",
    items: [{ productId: "single", quantity: 1 }],
  });

  await assert.rejects(
    createOrderInTransaction(client, order, "account-1"),
    (error) => error instanceof OrderError && error.status === 409,
  );
  assert.equal(client.state.orderParams, null);
});

test("the same SKU stocked as a branch-specific product in all four branches is pickable at any branch", async () => {
  const products = branches.map((branch) => ({
    id: `same-sku-${branch.id}`,
    name: "Producto repetido",
    price: "15.00",
    sku: "SKU-REPEATED",
    branch_id: branch.id,
  }));
  const inventory = products.map((product) => ({
    productId: product.id,
    branch_id: product.branch_id,
    quantity: 5,
  }));
  const client = createOrderClient(products, inventory);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "pickup",
    branchId: "sur",
    items: [{ productId: "same-sku-centro", quantity: 2 }],
  });

  const result = await createOrderInTransaction(client, order, "account-1");

  assert.equal(result.centralized, false);
  assert.equal(result.pickupBranchId, "sur");
  assert.equal(client.state.items[0][1], "same-sku-sur");
  assert.deepEqual(client.state.allocations, [[1, "sur", 2]]);
});

test("matching SKU copies in two or three branches allow pickup at any stocked copy", async (t) => {
  for (const availableBranches of [
    ["centro", "norte"],
    ["centro", "norte", "sur"],
  ]) {
    await t.test(`${availableBranches.length} branches`, async () => {
      const products = branches
        .filter((branch) => availableBranches.includes(branch.id))
        .map((branch) => ({
          id: `partial-sku-${branch.id}`,
          name: "Producto parcial",
          price: "15.00",
          sku: "SKU-PARTIAL",
          branch_id: branch.id,
        }));
      const inventory = products.map((product) => ({
        productId: product.id,
        branch_id: product.branch_id,
        quantity: 5,
      }));
      const client = createOrderClient(products, inventory);
      const order = parseOrder({
        name: "Ana",
        phone: "999123456",
        fulfillment: "pickup",
        branchId: "norte",
        items: [{ productId: "partial-sku-centro", quantity: 2 }],
      });

      const result = await createOrderInTransaction(client, order, "account-1");

      assert.equal(result.centralized, false);
      assert.equal(result.pickupBranchId, "norte");
      assert.equal(client.state.items[0][1], "partial-sku-norte");
      assert.deepEqual(client.state.allocations, [[1, "norte", 2]]);
    });
  }
});

test("a branch-owned product with incomplete identity fields remains available at its own branch", async () => {
  const products = [{
    id: "incomplete-product",
    name: "Producto con stock",
    price: "15.00",
    sku: "",
    unit: "",
    brand: "",
    category: "",
    branch_id: "sur",
  }];
  const inventory = [{ productId: "incomplete-product", branch_id: "sur", quantity: 3 }];
  const client = createOrderClient(products, inventory);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "pickup",
    branchId: "sur",
    items: [{ productId: "incomplete-product", quantity: 1 }],
  });

  const result = await createOrderInTransaction(client, order, "account-1");

  assert.equal(result.centralized, false);
  assert.equal(result.pickupBranchId, "sur");
  assert.equal(client.state.items[0][1], "incomplete-product");
  assert.deepEqual(client.state.allocations, [[1, "sur", 1]]);
});

test("pickup allows a shared branch that can fulfill every product in the cart", async () => {
  const products = [
    ...["centro", "norte"].map((branchId) => ({
      id: `product-a-${branchId}`,
      name: "Producto A",
      price: "10.00",
      sku: "SKU-A",
      branch_id: branchId,
    })),
    ...["norte", "sur"].map((branchId) => ({
      id: `product-b-${branchId}`,
      name: "Producto B",
      price: "12.00",
      sku: "SKU-B",
      branch_id: branchId,
    })),
  ];
  const inventory = products.map((product) => ({
    productId: product.id,
    branch_id: product.branch_id,
    quantity: 5,
  }));
  const client = createOrderClient(products, inventory);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "pickup",
    branchId: "norte",
    items: [
      { productId: "product-a-centro", quantity: 1 },
      { productId: "product-b-norte", quantity: 2 },
    ],
  });

  const result = await createOrderInTransaction(client, order, "account-1");

  assert.equal(result.centralized, false);
  assert.equal(result.pickupBranchId, "norte");
  assert.deepEqual(client.state.items.map((item) => item[1]).sort(), ["product-a-norte", "product-b-norte"]);
  assert.deepEqual(client.state.allocations.map((allocation) => allocation[1]), ["norte", "norte"]);
});

test("matching branch products by name and attributes allows pickup when their SKUs differ", async () => {
  const products = branches.map((branch, index) => ({
    id: `attribute-match-${branch.id}`,
    name: index % 2 ? "Producto UNICO" : "Producto Único",
    price: "15.00",
    sku: `SKU-${branch.id}`,
    unit: "UND",
    brand: "Marca",
    category: "Limpieza",
    branch_id: branch.id,
  }));
  const inventory = products.map((product) => ({
    productId: product.id,
    branch_id: product.branch_id,
    quantity: 5,
  }));
  const client = createOrderClient(products, inventory);
  const order = parseOrder({
    name: "Ana",
    phone: "999123456",
    fulfillment: "pickup",
    branchId: "sur",
    items: [{ productId: "attribute-match-centro", quantity: 2 }],
  });

  const result = await createOrderInTransaction(client, order, "account-1");

  assert.equal(result.centralized, false);
  assert.equal(result.pickupBranchId, "sur");
  assert.equal(client.state.items[0][1], "attribute-match-sur");
  assert.deepEqual(client.state.allocations, [[1, "sur", 2]]);
});
