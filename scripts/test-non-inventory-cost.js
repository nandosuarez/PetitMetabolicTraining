require("dotenv").config();

const { createSession, deleteSession } = require("../server/auth");
const { query, closePool } = require("../server/db");

const baseUrl = process.env.TEST_BASE_URL || "http://localhost:3000";
const runId = `test:non-inventory-cost:${Date.now()}`;
let token = "";
let supplierId = 0;
const productIds = [];

async function requestMovement(path, method, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Cookie: `petit_session=${encodeURIComponent(token)}`,
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
}

async function createProduct(name, tracksStock, currentStock = 0) {
  const result = await query(
    `
      insert into inventory_products (
        name, area, item_kind, tracks_stock, category, unit_name,
        current_stock, minimum_stock, cost_price, sale_price, notes, is_active
      )
      values ($1, 'Restaurante', 'Producto de venta', $2, 'Pruebas', 'Unidad',
        $3, 0, 1000, 0, $4, true)
      returning id
    `,
    [name, tracksStock, currentStock, runId]
  );
  const productId = Number(result.rows[0].id);
  productIds.push(productId);
  return productId;
}

async function main() {
  const setupResult = await query(
    `
      select
        (select id from app_users
          where role = 'administrador' and is_active = true
          order by id limit 1) as admin_id,
        (select value from catalog_items
          where group_name = 'mediosPago' and is_active = true
          order by sort_order, id limit 1) as payment_method,
        to_char(current_date, 'YYYY-MM-DD') as movement_date
    `
  );
  const setup = setupResult.rows[0] || {};
  if (!setup.admin_id || !setup.payment_method) {
    throw new Error("Faltan datos base para probar costos no inventariables.");
  }

  const supplierResult = await query(
    `
      insert into clients (
        full_name, alias, notes, is_active, is_client, is_supplier
      )
      values ($1, '', $2, true, false, true)
      returning id, full_name
    `,
    [`Proveedor temporal ${runId}`, runId]
  );
  supplierId = Number(supplierResult.rows[0].id);
  const supplierName = supplierResult.rows[0].full_name;

  const nonInventoryProductId = await createProduct(
    `Producto no inventariable ${runId}`,
    false
  );
  const inventoryProductId = await createProduct(
    `Producto inventariable ${runId}`,
    true,
    5
  );
  token = (await createSession(Number(setup.admin_id))).token;

  const basePayload = {
    linea: "Restaurante",
    fecha: setup.movement_date,
    tipo: "Costo",
    categoria: "Pruebas",
    businessProductId: 0,
    cliente: supplierName,
    descripcion: "Compra de producto no inventariable",
    medioPago: setup.payment_method,
    valorTotal: 24000,
    abono: 24000,
    observaciones: runId,
    inventoryProductId: nonInventoryProductId,
    inventoryQuantity: 3,
    inventoryEffect: "ninguno",
  };

  const created = await requestMovement("/api/movements", "POST", basePayload);
  if (!created.response.ok || !Number(created.payload.id || 0)) {
    throw new Error(
      created.payload.error || "No se pudo registrar el costo no inventariable."
    );
  }
  const movementId = Number(created.payload.id);

  const savedResult = await query(
    `
      select
        m.inventory_product_id,
        m.inventory_quantity,
        m.inventory_effect,
        ip.current_stock,
        (select count(*) from inventory_stock_movements ism
          where ism.source_movement_id = m.id)::integer as stock_movements
      from movements m
      join inventory_products ip on ip.id = m.inventory_product_id
      where m.id = $1
    `,
    [movementId]
  );
  const saved = savedResult.rows[0] || {};
  if (
    Number(saved.inventory_product_id || 0) !== nonInventoryProductId ||
    Number(saved.inventory_quantity || 0) !== 3 ||
    saved.inventory_effect !== "ninguno" ||
    Number(saved.current_stock || 0) !== 0 ||
    Number(saved.stock_movements || 0) !== 0
  ) {
    throw new Error(
      "El costo no inventariable no conservó el producto o modificó el stock."
    );
  }

  const invalidInventoryProduct = await requestMovement(
    "/api/movements",
    "POST",
    {
      ...basePayload,
      inventoryProductId,
      descripcion: "Intento incorrecto con producto inventariable",
    }
  );
  if (
    invalidInventoryProduct.response.status !== 400 ||
    !/inventariable/i.test(invalidInventoryProduct.payload.error || "")
  ) {
    throw new Error(
      "La API permitió registrar un producto inventariable sin mover stock."
    );
  }

  const invalidStockMovement = await requestMovement(
    "/api/movements",
    "POST",
    {
      ...basePayload,
      inventoryEffect: "entrada",
      descripcion: "Intento incorrecto de stock no inventariable",
    }
  );
  if (
    invalidStockMovement.response.status !== 400 ||
    !/no maneja inventario/i.test(invalidStockMovement.payload.error || "")
  ) {
    throw new Error(
      "La API permitió mover stock para un producto no inventariable."
    );
  }

  const updated = await requestMovement(
    `/api/movements/${movementId}`,
    "PUT",
    {
      ...basePayload,
      valorTotal: 27000,
      abono: 27000,
      observaciones: `${runId}:editado`,
    }
  );
  if (
    !updated.response.ok ||
    Number(updated.payload.inventoryProductId || 0) !== nonInventoryProductId ||
    Number(updated.payload.inventoryQuantity || 0) !== 3 ||
    updated.payload.inventoryEffect !== "ninguno"
  ) {
    throw new Error(
      updated.payload.error ||
        "La edición no conservó el producto no inventariable."
    );
  }

  console.log(
    "Prueba de costos no inventariables OK: producto y cantidad conservados sin modificar stock."
  );
}

async function cleanup() {
  await query("delete from movements where notes like $1", [`${runId}%`]);
  if (productIds.length) {
    await query("delete from inventory_products where id = any($1::bigint[])", [
      productIds,
    ]);
  }
  if (supplierId) {
    await query("delete from clients where id = $1", [supplierId]);
  }
  if (token) {
    await deleteSession(token);
  }
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
    await closePool();
  });
