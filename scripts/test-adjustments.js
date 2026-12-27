require("dotenv").config();
const assert = require("node:assert/strict");
const { withClient, closePool } = require("../server/db");
const { adjustCash, adjustStock, calculatePaymentBoxBalancesFromClient } = require("../server/adjustments");

async function run(client) {
  // All writes and locks apply only to this connection's temporary tables.
  await client.query(`
    create temp table catalog_items (group_name text, value text, is_active boolean, sort_order int);
    create temp table movements (id int, movement_type text, payment_method text, paid_amount numeric);
    create temp table movement_collections (movement_id int, payment_method text, amount numeric);
    create temp table box_transfers (source_payment_method text, target_payment_method text, amount numeric);
    create temp table box_balance_adjustments (
      id bigserial, payment_method text, balance_before numeric, balance_after numeric,
      reason text, registered_by_user_id int, created_at timestamptz default now()
    );
    create temp table inventory_products (
      id int, is_active boolean, tracks_stock boolean, item_kind text,
      current_stock numeric, cost_price numeric, updated_at timestamptz
    );
    create temp table inventory_stock_movements (
      id bigserial, inventory_product_id int, movement_date date, movement_type text,
      quantity numeric, unit_cost numeric, cost_before numeric, cost_after numeric,
      stock_before numeric, stock_after numeric, reference text, notes text,
      registered_by_user_id int
    );
    insert into catalog_items values ('mediosPago','Efectivo',true,1), ('mediosPago','Banco',true,2);
    insert into movements values (1,'Ingreso','Efectivo',80000), (2,'Gasto','Banco',5000);
    insert into movement_collections values (1,'Banco',50000);
    insert into box_transfers values ('Banco','Efectivo',10000);
    insert into inventory_products values (1,true,true,'Insumo',12.5,3500,null),
      (2,true,false,'Servicio',0,0,null);
  `);
  const cash = { boxName: "Efectivo", expected: 40000, target: 30000, reason: "  Arqueo  " };
  assert.equal((await adjustCash(client, cash, 7)).delta, -10000);
  assert.deepEqual(await calculatePaymentBoxBalancesFromClient(client), { Efectivo: 30000, Banco: 35000 });
  await assert.rejects(adjustCash(client, cash, 7), { status: 409 });
  for (const invalid of [{ reason: " " }, { target: "" }, { target: -1 }, { target: "1.234" }, { target: 30000 }]) {
    await assert.rejects(adjustCash(client, { ...cash, expected: 30000, ...invalid }, 7), { status: 400 });
  }
  const { rows: [audit] } = await client.query("select * from box_balance_adjustments");
  assert.equal(audit.reason, "Arqueo");
  assert.equal(audit.registered_by_user_id, 7);
  const count = { expected: 12.5, target: 0, reason: "Conteo" };
  await adjustStock(client, 1, count, 7);
  await assert.rejects(adjustStock(client, 1, count, 7), { status: 409 });
  await assert.rejects(adjustStock(client, 2, count, 7), { status: 400 });
  await adjustStock(client, 1, { ...count, expected: 0, target: 2.75 }, 7);
  const { rows } = await client.query("select * from inventory_stock_movements order by id");
  assert.deepEqual(rows.map((row) => [row.movement_type, Number(row.quantity), Number(row.stock_after)]),
    [["ajuste_negativo", 12.5, 0], ["ajuste_positivo", 2.75, 2.75]]);
  assert.ok(rows.every((row) => Number(row.cost_after) === 3500 && row.registered_by_user_id === 7));
  const { rows: [product] } = await client.query("select * from inventory_products where id = 1");
  assert.equal(Number(product.current_stock), 2.75);
  assert.equal(Number(product.cost_price), 3500);
  console.log("Ajustes de caja e inventario OK.");
}

if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL).hostname)) {
  throw new Error("Esta prueba requiere PostgreSQL local.");
}
withClient(run).finally(closePool).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
