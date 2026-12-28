function error(status, message) {
  return Object.assign(new Error(message), { status });
}

function cents(value, allowNegative = false) {
  const raw = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  if (!/^-?\d{1,12}(?:\.\d{1,2})?$/.test(raw) || (!allowNegative && raw.startsWith("-"))) {
    throw error(400, "Ingresa un valor válido con máximo dos decimales.");
  }
  return Math.round(Number(raw) * 100);
}

function requiredReason(value) {
  const reason = typeof value === "string" ? value.trim() : "";
  if (!reason || reason.length > 500) {
    throw error(400, "Escribe un motivo de hasta 500 caracteres.");
  }
  return reason;
}

function prepareAdjustment(body, current) {
  const reason = requiredReason(body?.reason);
  const target = cents(body.target);
  const before = Math.round(Number(current) * 100);
  if (cents(body.expected, true) !== before) {
    throw error(409, "El saldo cambió. Recarga los datos y revisa el conteo antes de confirmar.");
  }
  if (target === before) {
    throw error(400, "El conteo coincide con el registro. No se requiere ajuste.");
  }
  return { before: before / 100, after: target / 100, delta: (target - before) / 100, reason };
}

async function transaction(client, work) {
  await client.query("begin");
  try {
    const result = await work();
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback");
    throw err;
  }
}

async function withLockedCash(client, work) {
  return transaction(client, async () => {
    // Ordinary payment writes must not slip between reading the balance and saving the difference.
    await client.query("set local lock_timeout = '5s'");
    await client.query(`lock table movements, movement_collections, box_transfers,
      box_balance_adjustments, box_closures in share row exclusive mode`);
    return work();
  });
}

async function adjustStock(client, productId, body, userId) {
  return transaction(client, async () => {
    const { rows: [product] } = await client.query(
      "select * from inventory_products where id = $1 for update", [productId]
    );
    if (!product?.is_active || !product.tracks_stock || product.item_kind === "Servicio") {
      throw error(400, "Selecciona un producto activo que maneje inventario.");
    }
    const change = prepareAdjustment(body, product.current_stock);
    const { rows: [record] } = await client.query(
      `insert into inventory_stock_movements (
        inventory_product_id, movement_date, movement_type, quantity, unit_cost,
        cost_before, cost_after, stock_before, stock_after, reference, notes, registered_by_user_id
      ) values ($1, (now() at time zone 'America/Bogota')::date, $2, $3, $4,
        $4, $4, $5, $6, 'Conteo físico', $7, $8) returning id`,
      [productId, change.delta > 0 ? "ajuste_positivo" : "ajuste_negativo",
        Math.abs(change.delta), product.cost_price, change.before, change.after, change.reason, userId]
    );
    await client.query(
      "update inventory_products set current_stock = $2, updated_at = now() where id = $1",
      [productId, change.after]
    );
    return { id: record.id, ...change };
  });
}

async function listActivePaymentMethodsFromClient(client) {
  const result = await client.query(
    `
      select value
      from catalog_items
      where group_name = 'mediosPago'
        and is_active = true
      order by sort_order asc, value asc
    `
  );

  return result.rows.map((row) => row.value);
}

async function calculatePaymentBoxBalancesFromClient(client) {
  // A collection belongs to its own box, not to the box of the original payment.
  const { rows } = await client.query(`
    with collections as (
      select movement_id, sum(amount) as total from movement_collections group by movement_id
    ), entries as (
      select m.payment_method, greatest(m.paid_amount - coalesce(c.total, 0), 0)
        * case when m.movement_type = 'Ingreso' then 1 else -1 end as amount
      from movements m left join collections c on c.movement_id = m.id
      where m.voided_at is null
      union all
      select mc.payment_method, mc.amount * case when m.movement_type = 'Ingreso' then 1 else -1 end
      from movement_collections mc join movements m on m.id = mc.movement_id
      where m.voided_at is null
      union all select source_payment_method, -amount from box_transfers where voided_at is null
      union all select target_payment_method, amount from box_transfers where voided_at is null
      union all select payment_method, balance_after - balance_before from box_balance_adjustments
    )
    select trim(payment_method) as box, sum(amount) as balance
    from entries where trim(payment_method) <> '' group by trim(payment_method)
  `);
  return Object.fromEntries(rows.map((row) => [row.box, Number(row.balance)]));
}

async function getActiveBalance(client, box) {
  if (!(await listActivePaymentMethodsFromClient(client)).includes(box)) {
    throw error(400, "Selecciona una caja activa.");
  }
  return (await calculatePaymentBoxBalancesFromClient(client))[box] ?? 0;
}

async function recordAdjustment(client, box, change, userId) {
  const { rows: [record] } = await client.query(
    `insert into box_balance_adjustments
      (payment_method, balance_before, balance_after, reason, registered_by_user_id)
      values ($1, $2, $3, $4, $5) returning id, created_at`,
    [box, change.before, change.after, change.reason, userId]
  );
  return { id: record.id, createdAt: record.created_at, ...change };
}

async function adjustCash(client, body, userId) {
  return withLockedCash(client, async () => {
    const box = body?.boxName;
    return recordAdjustment(client, box, prepareAdjustment(body, await getActiveBalance(client, box)), userId);
  });
}

async function submitClosure(client, body, userId) {
  return withLockedCash(client, async () => {
    const box = body?.boxName;
    const current = await getActiveBalance(client, box);
    const counted = cents(body.counted);
    if (cents(body.expected, true) !== cents(current, true)) {
      throw error(409, "El saldo cambió. Recarga y revisa el conteo.");
    }
    const notes = typeof body.notes === "string" ? body.notes.trim() : "";
    if (notes.length > 500) throw error(400, "La nota admite hasta 500 caracteres.");
    const { rows: [record] } = await client.query(
      `insert into box_closures (payment_method, expected, counted, notes, registered_by_user_id)
       select $1, $2, $3, $4, $5
       where not exists (
         select 1 from box_closures where payment_method = $1
           and (status = 'pending' or (status = 'approved' and closure_date = (now() at time zone 'America/Bogota')::date))
       ) returning id`,
      [box, current, counted / 100, notes, userId]
    );
    if (!record) throw error(409, "Esta caja ya tiene un cierre pendiente o aprobado hoy.");
    return record;
  });
}

async function reviewClosure(client, id, body, userId) {
  return withLockedCash(client, async () => {
    const { rows: [record] } = await client.query("select * from box_closures where id = $1 for update", [id]);
    if (!record || record.status !== "pending") throw error(409, "El cierre no está pendiente.");
    const status = body?.status;
    if (!["approved", "rejected"].includes(status)) throw error(400, "Decisión inválida.");
    let adjustmentId = null;
    let reason = "";
    if (status === "rejected") {
      reason = requiredReason(body.reason);
    } else {
      const current = await getActiveBalance(client, record.payment_method);
      if (cents(current, true) !== cents(record.expected, true)) {
        throw error(409, "El saldo cambió desde el conteo. Rechaza este cierre y solicita uno nuevo.");
      }
      if (cents(record.counted) !== cents(current, true)) {
        reason = requiredReason(body.reason);
        const change = prepareAdjustment({ expected: record.expected, target: record.counted, reason }, current);
        adjustmentId = (await recordAdjustment(client, record.payment_method, change, userId)).id;
      }
    }
    await client.query(
      `update box_closures set status = $2, reviewed_at = now(), reviewed_by_user_id = $3,
        review_reason = $4, adjustment_id = $5 where id = $1`,
      [id, status, userId, reason, adjustmentId]
    );
    return { id, status, adjustmentId };
  });
}

module.exports = {
  prepareAdjustment, withLockedCash, adjustStock, adjustCash, requiredReason, submitClosure, reviewClosure,
  listActivePaymentMethodsFromClient, calculatePaymentBoxBalancesFromClient,
};
