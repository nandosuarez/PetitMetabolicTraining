require("dotenv").config();
const assert = require("node:assert/strict");
const { withClient, closePool } = require("../server/db");
const { adjustCash, adjustStock, calculatePaymentBoxBalancesFromClient,
  submitClosure, reviewClosure, withLockedCash } = require("../server/adjustments");
const { voidMovement, voidTransfer } = require("../server/voids");
const { readFinancialAnalysis } = require("../server/financial-analysis");

async function run(client) {
  // All writes and locks apply only to this connection's temporary tables.
  await client.query(`
    create temp table catalog_items (group_name text, value text, is_active boolean, sort_order int);
    create temp table movements (id int, movement_type text, payment_method text, paid_amount numeric);
    create temp table movement_collections (movement_id int, payment_method text, amount numeric);
    create temp table box_transfers (source_payment_method text, target_payment_method text, amount numeric, id serial);
    create temp table app_users (id bigint primary key);
    create temp table promotion_registrations (movement_id bigint);
    create temp table wodbuster_payment_imports (movement_id bigint);
    create temp table box_balance_adjustments (
      id bigserial primary key, payment_method text, balance_before numeric, balance_after numeric,
      reason text, registered_by_user_id int, created_at timestamptz default now()
    );
    create temp table inventory_products (
      id int, is_active boolean, tracks_stock boolean, item_kind text,
      current_stock numeric, cost_price numeric, updated_at timestamptz, name text
    );
    create temp table inventory_stock_movements (
      id bigserial primary key, inventory_product_id int, movement_date date, movement_type text,
      quantity numeric, unit_cost numeric, cost_before numeric, cost_after numeric,
      stock_before numeric, stock_after numeric, reference text, notes text,
      registered_by_user_id int, source_movement_id bigint
    );
    insert into app_users values (7), (8);
    insert into catalog_items values ('mediosPago','Efectivo',true,1), ('mediosPago','Banco',true,2);
    insert into movements values (1,'Ingreso','Efectivo',80000), (2,'Gasto','Banco',5000);
    insert into movement_collections values (1,'Banco',50000);
    insert into box_transfers values ('Banco','Efectivo',10000);
    insert into inventory_products values (1,true,true,'Insumo',12.5,3500,null),
      (2,true,false,'Servicio',0,0,null);
  `);
  const migration = require("node:fs").readFileSync(require.resolve("../server/cash-controls.sql"), "utf8");
  const tempMigration = migration.replace("create table if not exists box_closures", "create temp table if not exists box_closures");
  await client.query(tempMigration);
  await client.query(tempMigration);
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
  const closure = { boxName: "Efectivo", expected: 30000, counted: 27000 };
  const pending = await submitClosure(client, closure, 8);
  await assert.rejects(submitClosure(client, closure, 8), { status: 409 });
  assert.equal((await calculatePaymentBoxBalancesFromClient(client)).Efectivo, 30000);
  await assert.rejects(reviewClosure(client, pending.id, { status: "approved" }, 7), { status: 400 });
  const approved = await reviewClosure(client, pending.id, { status: "approved", reason: "Faltante" }, 7);
  assert.ok(approved.adjustmentId);
  assert.equal((await calculatePaymentBoxBalancesFromClient(client)).Efectivo, 27000);
  await assert.rejects(reviewClosure(client, pending.id, { status: "approved" }, 7), { status: 409 });
  await assert.rejects(submitClosure(client, { ...closure, expected: 27000 }, 8), { status: 409 });
  const bank = await submitClosure(client, { boxName: "Banco", expected: 35000, counted: 35000 }, 8);
  await voidTransfer(client, 1, "Duplicado", 7);
  await assert.rejects(reviewClosure(client, bank.id, { status: "approved" }, 7), { status: 409 });
  await reviewClosure(client, bank.id, { status: "rejected", reason: "Nuevo conteo" }, 7);
  const recount = await submitClosure(client, { boxName: "Banco", expected: 45000, counted: 45000 }, 8);
  assert.equal((await reviewClosure(client, recount.id, { status: "approved" }, 7)).adjustmentId, null);
  await client.query(`insert into inventory_stock_movements
    (source_movement_id, inventory_product_id, stock_before, stock_after, unit_cost, quantity, movement_type)
    values (1, 1, 4.75, 2.75, 3500, 2, 'salida')`);
  const cancel = (reason) => withLockedCash(client, () => voidMovement(client, 1, reason, 7));
  await assert.rejects(cancel(" "), { status: 400 });
  await cancel("Venta duplicada");
  await assert.rejects(cancel("Segundo intento"), { status: 409 });
  const { rows: [history] } = await client.query(`select m.void_reason, m.voided_by_user_id,
    ip.current_stock, (select count(*) from movement_collections) as payments,
    (select count(*) from inventory_stock_movements where source_movement_id = 1) as stock_rows
    from movements m cross join inventory_products ip where m.id = 1 and ip.id = 1`);
  assert.equal(history.void_reason, "Venta duplicada");
  assert.equal(Number(history.voided_by_user_id), 7);
  assert.equal(Number(history.current_stock), 4.75);
  assert.equal(Number(history.payments), 1);
  assert.equal(Number(history.stock_rows), 2);
  assert.deepEqual(await calculatePaymentBoxBalancesFromClient(client), { Efectivo: -13000, Banco: -5000 });
  await client.query(`
    alter table app_users add column full_name text, add column username text;
    create temp table business_products (id bigint, name text);
    alter table inventory_products add column category text, add column area text, add column unit_name text;
    alter table movements add column movement_date date default current_date,
      add column business_line text default 'Restaurante', add column category text,
      add column client_name text, add column description text, add column sale_quantity numeric default 1,
      add column business_product_id bigint, add column registered_by_user_id bigint,
      add column total_amount numeric, add column balance_due numeric;
    alter table movement_collections add column id bigserial, add column collection_date date default current_date,
      add column registered_by_user_id bigint;
    alter table box_transfers add column transfer_date date default current_date,
      add column registered_by_user_id bigint;
    update inventory_stock_movements set movement_date = current_date where source_movement_id = 1;
  `);
  let queue = Promise.resolve();
  const { source } = await readFinancialAnalysis((...args) => queue = queue.then(() => client.query(...args)), {
    from: "2000-01-01", to: "2099-12-31", line: "Restaurante",
  });
  assert.deepEqual(source.movements.map((item) => Number(item.id)), [2]);
  assert.equal(source.collections.length, 0);
  assert.equal(source.transfers.length, 0);
  await client.query(`insert into inventory_stock_movements
    (source_movement_id, inventory_product_id, stock_before, stock_after, unit_cost, quantity, movement_type)
    values (2, 1, 0, 8, 3500, 8, 'entrada')`);
  await assert.rejects(withLockedCash(client, () => voidMovement(client, 2, "Compra", 7)), { status: 400 });
  const { rows: [unchanged] } = await client.query("select voided_at from movements where id = 2");
  assert.equal(unchanged.voided_at, null);
  assert.deepEqual(await calculatePaymentBoxBalancesFromClient(client), { Efectivo: -13000, Banco: -5000 });
  await client.query("insert into wodbuster_payment_imports values (2)");
  await assert.rejects(withLockedCash(client, () => voidMovement(client, 2, "Vinculado", 7)), { status: 409 });
  console.log("Cierres y anulaciones OK.");
  console.log("Ajustes de caja e inventario OK.");
}

if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL).hostname)) {
  throw new Error("Esta prueba requiere PostgreSQL local.");
}
withClient(run).finally(closePool).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
