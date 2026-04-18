/**
 * Recipe Engine
 * Deducts ingredients from stock when an order is paid.
 * All quantities stored in base units (g / ml / piece).
 */

const { query, queryOne, withTransaction } = require('../db/pool');
const logger = require('../utils/logger');

/**
 * Convert a quantity from a given unit to base unit
 */
const toBaseUnit = async (qty, unitId, client = null) => {
  const db = client || require('../db/pool');
  const unit = await db.queryOne
    ? db.queryOne(`SELECT base_unit, conversion_factor FROM units WHERE id = $1`, [unitId])
    : (await db.query(`SELECT base_unit, conversion_factor FROM units WHERE id = $1`, [unitId])).rows[0];

  if (!unit) throw new Error(`Unit ${unitId} not found`);
  return qty * unit.conversion_factor;
};

/**
 * Deduct all ingredients for a paid order.
 * Called after M-Pesa callback confirms payment.
 */
const deductStockForOrder = async (orderId, staffId) => {
  return withTransaction(async (client) => {
    // Get all order items
    const orderItems = await client.query(
      `SELECT oi.menu_item_id, oi.quantity
       FROM order_items oi
       WHERE oi.order_id = $1`,
      [orderId]
    );

    for (const orderItem of orderItems.rows) {
      // Get recipe for this menu item
      const recipeIngredients = await client.query(
        `SELECT ri.ingredient_id, ri.qty, ri.unit_id,
                i.stock_qty, i.name AS ingredient_name, i.weighted_avg_cost
         FROM recipe_ingredients ri
         JOIN ingredients i ON i.id = ri.ingredient_id
         WHERE ri.menu_item_id = $1`,
        [orderItem.menu_item_id]
      );

      for (const ingredient of recipeIngredients.rows) {
        const deductQty = ingredient.qty * orderItem.quantity;

        // Check if sufficient stock
        if (ingredient.stock_qty < deductQty) {
          logger.warn(`Low stock during deduction: ${ingredient.ingredient_name}`, {
            available: ingredient.stock_qty,
            required: deductQty,
            orderId
          });
          // Continue anyway - allow negative stock, flag it
        }

        const qtyBefore = ingredient.stock_qty;
        const qtyAfter = qtyBefore - deductQty;

        // Deduct from stock
        await client.query(
          `UPDATE ingredients SET stock_qty = stock_qty - $1, updated_at = NOW() WHERE id = $2`,
          [deductQty, ingredient.ingredient_id]
        );

        // Log movement
        await client.query(
          `INSERT INTO stock_movements
            (ingredient_id, movement_type, qty_change, qty_before, qty_after, unit_cost, ref_id, staff_id)
           VALUES ($1, 'sale', $2, $3, $4, $5, $6, $7)`,
          [
            ingredient.ingredient_id,
            -deductQty,
            qtyBefore,
            qtyAfter,
            ingredient.weighted_avg_cost,
            orderId,
            staffId
          ]
        );
      }
    }

    logger.info(`Stock deducted for order ${orderId}`);
    return true;
  });
};

/**
 * Calculate the cost of a menu item based on its recipe
 */
const calculateDishCost = async (menuItemId) => {
  const ingredients = await query(
    `SELECT ri.qty, i.weighted_avg_cost
     FROM recipe_ingredients ri
     JOIN ingredients i ON i.id = ri.ingredient_id
     WHERE ri.menu_item_id = $1`,
    [menuItemId]
  );

  return ingredients.rows.reduce((total, ing) => {
    return total + (ing.qty * (ing.weighted_avg_cost || 0));
  }, 0);
};

/**
 * Update weighted average cost when a purchase is made
 * Formula: ((existing_qty * old_cost) + (new_qty * new_cost)) / (existing_qty + new_qty)
 */
const updateWeightedAvgCost = async (ingredientId, newQty, newCostPerBase, client) => {
  const ingredient = await client.query(
    `SELECT stock_qty, weighted_avg_cost FROM ingredients WHERE id = $1`,
    [ingredientId]
  );
  const { stock_qty: existingQty, weighted_avg_cost: oldCost } = ingredient.rows[0];

  const newAvg = existingQty > 0
    ? ((existingQty * (oldCost || 0)) + (newQty * newCostPerBase)) / (existingQty + newQty)
    : newCostPerBase;

  await client.query(
    `UPDATE ingredients SET weighted_avg_cost = $1 WHERE id = $2`,
    [newAvg, ingredientId]
  );

  return newAvg;
};

/**
 * Get estimated cost for multiple menu items (for dashboard profitability)
 */
const getMenuProfitability = async () => {
  const menuItems = await query(
    `SELECT m.id, m.name, m.price_kes FROM menu_items m WHERE m.is_available = true`
  );

  const result = [];
  for (const item of menuItems.rows) {
    const cost = await calculateDishCost(item.id);
    const margin = item.price_kes > 0 ? ((item.price_kes - cost) / item.price_kes) * 100 : 0;
    result.push({
      id: item.id,
      name: item.name,
      price: item.price_kes,
      cost: Math.round(cost * 100) / 100,
      margin: Math.round(margin * 10) / 10,
      profit: Math.round((item.price_kes - cost) * 100) / 100
    });
  }

  return result.sort((a, b) => b.profit - a.profit);
};

module.exports = {
  deductStockForOrder,
  calculateDishCost,
  updateWeightedAvgCost,
  getMenuProfitability,
  toBaseUnit
};
