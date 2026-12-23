import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { requireCustomer } from "../auth.js";
import { pool } from "../db.js";

const router = Router();
const orderLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Se alcanzó el límite temporal de pedidos. Inténtalo más tarde." },
});

export class OrderError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function normalizePickupIdentity(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("es");
}

function samePickupProduct(left, right) {
  if (Number(left.price) !== Number(right.price)) return false;
  const leftSku = normalizePickupIdentity(left.sku);
  if (leftSku && leftSku === normalizePickupIdentity(right.sku)) return true;
  return ["name", "brand", "category", "unit"].every((field) => {
    const leftValue = normalizePickupIdentity(left[field]);
    return leftValue && leftValue === normalizePickupIdentity(right[field]);
  });
}

export function parseOrder(body) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const phone = typeof body?.phone === "string" ? body.phone.trim() : "";
  if (name.length < 2 || name.length > 70) throw new OrderError("Escribe tu nombre para el pedido.");
  if (phone.length < 7 || phone.length > 24) throw new OrderError("Escribe un teléfono de contacto válido.");
  if (!["pickup", "delivery"].includes(body.fulfillment)) {
    throw new OrderError("Selecciona recojo en sede o delivery.");
  }
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 30) {
    throw new OrderError("El carrito no contiene productos válidos.");
  }

  const itemMap = new Map();
  for (const item of body.items) {
    if (typeof item?.productId !== "string" || !/^[a-z0-9-]{1,60}$/.test(item.productId)) {
      throw new OrderError("Hay un producto inválido en el carrito.");
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) {
      throw new OrderError("La cantidad de un producto no es válida.");
    }
    itemMap.set(item.productId, (itemMap.get(item.productId) ?? 0) + item.quantity);
  }
  if ([...itemMap.values()].some((quantity) => quantity > 99)) {
    throw new OrderError("La cantidad solicitada supera el límite por producto.");
  }

  const branchId = typeof body.branchId === "string" ? body.branchId : "";
  const address = typeof body.address === "string" ? body.address.trim() : "";
  const district = typeof body.district === "string" ? body.district.trim() : "";
  if (body.fulfillment === "pickup" && !/^[a-z0-9-]{1,30}$/.test(branchId)) {
    throw new OrderError("Selecciona una sede para recoger tu pedido.");
  }
  if (body.fulfillment === "delivery" && (address.length < 5 || address.length > 120 || district.length < 2 || district.length > 70)) {
    throw new OrderError("Completa una dirección y una zona válidas para el delivery.");
  }

  return {
    name,
    phone,
    fulfillment: body.fulfillment,
    branchId,
    address,
    district,
    reference: typeof body.reference === "string" ? body.reference.trim().slice(0, 120) : "",
    items: [...itemMap.entries()].map(([productId, quantity]) => ({ productId, quantity })).sort((a, b) => a.productId.localeCompare(b.productId)),
  };
}

export async function createOrderInTransaction(client, order, accountId) {
  if (!accountId) {
    throw new OrderError("Regístrate o inicia sesión con una cuenta de cliente para realizar un pedido.", 401);
  }

  const branchResult = await client.query("SELECT id, name FROM branches ORDER BY id");
  const branches = branchResult.rows;
  const branchIds = branches.map((branch) => branch.id);
  const productIds = order.items.map((item) => item.productId);
  const productResult = await client.query(
    "SELECT id, name, price, sku, unit, brand, category, branch_id FROM products WHERE active = TRUE AND id = ANY($1::text[]) ORDER BY id",
    [productIds],
  );
  if (productResult.rowCount !== order.items.length) {
    throw new OrderError("Uno o más productos ya no están disponibles.");
  }

  const skus = [...new Set(productResult.rows.map((product) => product.sku).filter(Boolean))];
  const productNames = [...new Set(productResult.rows.map((product) => normalizePickupIdentity(product.name)))];
  const branchProductResult = await client.query(
    `SELECT id, name, price, sku, unit, brand, category, branch_id
     FROM products
     WHERE active = TRUE AND branch_id = ANY($1::text[])
       AND (
         sku = ANY($2::text[])
         OR translate(regexp_replace(lower(btrim(name)), '[[:space:]]+', ' ', 'g'), 'áéíóúüñ', 'aeiouun') = ANY($3::text[])
       )
     ORDER BY id`,
    [branchIds, skus, productNames],
  );
  const productsById = new Map(
    [...productResult.rows, ...branchProductResult.rows].map((product) => [product.id, product]),
  );
  const productsByBranch = new Map();
  for (const product of branchProductResult.rows) {
    const branchProducts = productsByBranch.get(product.branch_id) ?? [];
    branchProducts.push(product);
    productsByBranch.set(product.branch_id, branchProducts);
  }
  const inventoryResult = await client.query(
    `SELECT product_id, branch_id, quantity
     FROM inventory
     WHERE product_id = ANY($1::text[]) AND branch_id = ANY($2::text[])
     ORDER BY product_id, branch_id
     FOR UPDATE`,
    [[...productsById.keys()], branchIds],
  );
  const inventoryByProduct = new Map();
  for (const stock of inventoryResult.rows) {
    const stockRows = inventoryByProduct.get(stock.product_id) ?? [];
    stockRows.push(stock);
    inventoryByProduct.set(stock.product_id, stockRows);
  }

  const productAtBranch = (product, branch) => {
    if (product.branch_id === branch.id) return product;
    return productsByBranch.get(branch.id)?.find((candidate) => samePickupProduct(product, candidate))
      ?? (product.branch_id ? null : product);
  };

  const pickupBranches = order.fulfillment === "pickup"
    ? branches.filter((branch) => {
      const quantitiesByProduct = new Map();
      for (const item of order.items) {
        const sourceProduct = productsById.get(item.productId);
        const branchProduct = productAtBranch(sourceProduct, branch);
        if (!branchProduct || Number(branchProduct.price) !== Number(sourceProduct.price)) return false;
        quantitiesByProduct.set(
          branchProduct.id,
          (quantitiesByProduct.get(branchProduct.id) ?? 0) + item.quantity,
        );
      }
      return [...quantitiesByProduct.entries()].every(([productId, quantity]) => (
        (inventoryByProduct.get(productId) ?? []).some((stock) => (
          stock.branch_id === branch.id && stock.quantity >= quantity
        ))
      ));
    })
    : [];

  let pickupBranch = null;
  const centralized = order.fulfillment === "pickup" && pickupBranches.length === 0;
  if (order.fulfillment === "pickup") {
    pickupBranch = centralized
      ? branches.find((branch) => branch.id === "centro")
      : pickupBranches.find((branch) => branch.id === order.branchId);
    if (!pickupBranch) {
      throw new OrderError(
        centralized
          ? "No se encontró la sede central para asignar el pedido."
          : "La sede seleccionada no puede cubrir todos los productos y cantidades del pedido.",
        centralized ? 503 : 409,
      );
    }
  }
  const allocationBranchIds = order.fulfillment === "delivery" || centralized
    ? branchIds
    : [pickupBranch.id];
  const fulfillmentItemsByProduct = new Map();
  for (const item of order.items) {
    const sourceProduct = productsById.get(item.productId);
    const product = order.fulfillment === "pickup" && !centralized
      ? productAtBranch(sourceProduct, pickupBranch)
      : sourceProduct;
    const existing = fulfillmentItemsByProduct.get(product.id);
    if (existing) {
      existing.quantity += item.quantity;
    } else {
      fulfillmentItemsByProduct.set(product.id, { product, quantity: item.quantity });
    }
  }
  const fulfillmentItems = [...fulfillmentItemsByProduct.values()];
  const stockRowsByProduct = new Map();
  for (const item of fulfillmentItems) {
    const stockRows = (inventoryByProduct.get(item.product.id) ?? [])
      .filter((stock) => allocationBranchIds.includes(stock.branch_id));
    const totalStock = stockRows.reduce((sum, stock) => sum + stock.quantity, 0);
    if (totalStock < item.quantity) {
      throw new OrderError(`No hay stock suficiente de ${item.product.name} para este pedido.`, 409);
    }
    stockRowsByProduct.set(item.product.id, stockRows);
  }
  const total = fulfillmentItems.reduce(
    (sum, item) => sum + Number(item.product.price) * item.quantity,
    0,
  );

  const orderResult = await client.query(
    `INSERT INTO orders (account_id, customer_name, customer_phone, fulfillment, pickup_branch_id,
                         delivery_address, delivery_district, delivery_reference, total)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      accountId,
      order.name,
      order.phone,
      order.fulfillment,
      pickupBranch?.id ?? null,
      order.fulfillment === "delivery" ? order.address : null,
      order.fulfillment === "delivery" ? order.district : null,
      order.fulfillment === "delivery" ? order.reference : null,
      total,
    ],
  );
  const orderId = orderResult.rows[0].id;

  for (const item of fulfillmentItems) {
    const itemResult = await client.query(
      "INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [orderId, item.product.id, item.product.name, item.quantity, Number(item.product.price)],
    );
    let remaining = item.quantity;
    const stockRows = stockRowsByProduct.get(item.product.id);
    for (const stock of stockRows) {
      if (remaining === 0) break;
      const allocated = Math.min(remaining, stock.quantity);
      if (allocated === 0) continue;
      await client.query(
        "UPDATE inventory SET quantity = quantity - $1, updated_at = NOW() WHERE product_id = $2 AND branch_id = $3",
        [allocated, item.product.id, stock.branch_id],
      );
      await client.query(
        "INSERT INTO order_allocations (order_item_id, branch_id, quantity) VALUES ($1, $2, $3)",
        [itemResult.rows[0].id, stock.branch_id, allocated],
      );
      remaining -= allocated;
    }
  }

  return {
    orderId,
    total,
    pickupBranchId: pickupBranch?.id ?? null,
    pickupBranchName: pickupBranch?.name ?? null,
    centralized,
  };
}

router.post("/", requireCustomer, orderLimiter, async (req, res, next) => {
  let order;
  try {
    order = parseOrder(req.body);
  } catch (error) {
    if (error instanceof OrderError) return res.status(error.status).json({ error: error.message });
    return next(error);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await createOrderInTransaction(
      client,
      order,
      req.session.account?.role === "customer" ? req.session.account.id : null,
    );
    await client.query("COMMIT");
    return res.status(201).json(result);
  } catch (error) {
    await client.query("ROLLBACK");
    if (error instanceof OrderError) return res.status(error.status).json({ error: error.message });
    return next(error);
  } finally {
    client.release();
  }
});

export default router;
