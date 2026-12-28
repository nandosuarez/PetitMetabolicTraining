const { requiredReason, withLockedCash } = require("./adjustments");

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function lockActiveMovement(client, id) {
  const { rows: [row] } = await client.query(
    "select * from movements where id = $1 and voided_at is null for update", [id]
  );
  if (!row) throw httpError(409, "El movimiento no existe o ya fue anulado.");
  return row;
}

async function voidMovement(client, id, reason, userId) {
  reason = requiredReason(reason);
  await lockActiveMovement(client, id);
  const { rows: [links] } = await client.query(
    `select exists(select 1 from promotion_registrations where movement_id = $1)
      or exists(select 1 from wodbuster_payment_imports where movement_id = $1) as linked`, [id]
  );
  if (links.linked) {
    throw httpError(409, "El movimiento está vinculado a una promoción o a WodBuster. Revisa el vínculo antes de anular.");
  }
  await revertMovementInventoryLink(client, id, { reason, userId });
  await client.query(
    "update movements set voided_at = now(), voided_by_user_id = $2, void_reason = $3 where id = $1",
    [id, userId, reason]
  );
}

async function voidTransfer(client, id, reason, userId) {
  return withLockedCash(client, async () => {
    const result = await client.query(
      `update box_transfers set voided_at = now(), voided_by_user_id = $2, void_reason = $3
        where id = $1 and voided_at is null returning id`, [id, userId, requiredReason(reason)]
    );
    if (!result.rowCount) throw httpError(409, "El traslado no existe o ya fue anulado.");
  });
}

async function revertMovementInventoryLink(client, movementId, cancellation) {
  const linkResult = await client.query(
    `
      select
        ism.*,
        ip.name as product_name,
        ip.current_stock,
        ip.cost_price
      from inventory_stock_movements ism
      join inventory_products ip
        on ip.id = ism.inventory_product_id
      where ism.source_movement_id = $1
      order by ism.id desc
      for update of ism, ip
    `,
    [movementId]
  );

  if (!linkResult.rows.length) {
    return [];
  }

  const currentStocks = new Map();
  const currentCosts = new Map();

  for (const linkRow of linkResult.rows) {
    const productId = Number(linkRow.inventory_product_id || 0);
    const delta = Number(
      (
        Number(linkRow.stock_after || 0) - Number(linkRow.stock_before || 0)
      ).toFixed(2)
    );
    const currentStock = currentStocks.has(productId)
      ? Number(currentStocks.get(productId) || 0)
      : Number(linkRow.current_stock || 0);
    const currentCost = currentCosts.has(productId)
      ? Number(currentCosts.get(productId) || 0)
      : Number(linkRow.cost_price || 0);
    const revertedStock = Number((currentStock - delta).toFixed(2));

    if (revertedStock < 0) {
      throw httpError(
        400,
        `No se puede modificar este movimiento porque el inventario de ${linkRow.product_name} ya fue consumido y quedaria negativo.`
      );
    }

    const unitCost = Number(linkRow.unit_cost || 0);
    const currentValue = currentStock * currentCost;
    const revertedValue = currentValue - delta * unitCost;
    const revertedCost =
      revertedStock > 0
        ? Number(Math.max(revertedValue / revertedStock, 0).toFixed(2))
        : Number(linkRow.cost_before || currentCost || 0);

    await client.query(
      `
        update inventory_products
        set
          current_stock = $2,
          cost_price = $3,
          updated_at = now()
        where id = $1
      `,
      [productId, revertedStock, revertedCost]
    );

    if (cancellation) {
      await client.query(
        `insert into inventory_stock_movements (
          inventory_product_id, source_movement_id, movement_date, movement_type,
          quantity, unit_cost, cost_before, cost_after, stock_before, stock_after,
          reference, notes, registered_by_user_id, reversal_of_id
        ) values ($1, $2, (now() at time zone 'America/Bogota')::date, $3,
          $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [productId, movementId, delta > 0 ? "ajuste_negativo" : "ajuste_positivo",
          Math.abs(delta), unitCost, currentCost, revertedCost, currentStock, revertedStock,
          `Anulación de movimiento #${movementId}`, cancellation.reason, cancellation.userId, linkRow.id]
      );
    }
    currentStocks.set(productId, revertedStock);
    currentCosts.set(productId, revertedCost);
  }

  if (!cancellation) await client.query(
    `
      delete from inventory_stock_movements
      where source_movement_id = $1
    `,
    [movementId]
  );

  return linkResult.rows;
}

module.exports = { lockActiveMovement, voidMovement, voidTransfer, revertMovementInventoryLink };
