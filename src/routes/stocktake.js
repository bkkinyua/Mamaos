const express = require('express');
const { query, queryOne, withTransaction } = require('../db/pool');

const router = express.Router();

// POST /api/stocktake/start
router.post('/start', async (req, res) => {
  try {
    // Get all current stock levels as expected values
    const ingredients = await query(`
      SELECT i.id, i.name, i.stock_qty AS expected_qty, u.name AS unit
      FROM ingredients i
      JOIN units u ON u.id = i.unit_id
      WHERE i.is_active = true
      ORDER BY i.name
    `);

    const stocktake = await queryOne(
      `INSERT INTO stocktakes (conducted_by, status, period_start)
       VALUES ($1, 'in_progress', NOW()) RETURNING id`,
      [req.staffId]
    );

    // Create stocktake items with expected quantities
    for (const ing of ingredients.rows) {
      await query(
        `INSERT INTO stocktake_items (stocktake_id, ingredient_id, expected_qty)
         VALUES ($1, $2, $3)`,
        [stocktake.id, ing.id, ing.expected_qty]
      );
    }

    res.status(201).json({
      stocktakeId: stocktake.id,
      items: ingredients.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/stocktake/:id/submit
router.post('/:id/submit', async (req, res) => {
  try {
    const { items } = req.body; // [{ ingredientId, actualQty }]
    if (!items?.length) return res.status(400).json({ error: 'No items' });

    const result = await withTransaction(async (client) => {
      const flagThreshold = 0.1; // flag if >10% variance
      const highValueCostThreshold = 500; // KES per kg - stricter flagging

      const reconciliation = [];

      for (const item of items) {
        if (item.actualQty === null || item.actualQty === undefined) continue;

        const actual = parseFloat(item.actualQty);

        // Get expected
        const st = await client.query(
          `SELECT si.expected_qty, i.weighted_avg_cost, i.name
           FROM stocktake_items si
           JOIN ingredients i ON i.id = si.ingredient_id
           WHERE si.stocktake_id = $1 AND si.ingredient_id = $2`,
          [req.params.id, item.ingredientId]
        );
        if (!st.rows.length) continue;

        const { expected_qty: expected, weighted_avg_cost: cost, name } = st.rows[0];
        const variance = actual - expected;
        const variancePct = expected > 0 ? (variance / expected) * 100 : 0;
        const varianceCost = Math.abs(variance) * (cost || 0);
        const isFlagged = Math.abs(variancePct) > flagThreshold * 100;

        // Update stocktake item
        await client.query(
          `UPDATE stocktake_items
           SET actual_qty = $1, variance = $2, variance_pct = $3,
               variance_cost_kes = $4, is_flagged = $5
           WHERE stocktake_id = $6 AND ingredient_id = $7`,
          [actual, variance, variancePct, varianceCost, isFlagged, req.params.id, item.ingredientId]
        );

        // Adjust stock to actual count
        const currentStock = await client.query(
          `SELECT stock_qty FROM ingredients WHERE id = $1`, [item.ingredientId]
        );
        const qtyBefore = currentStock.rows[0].stock_qty;

        await client.query(
          `UPDATE ingredients SET stock_qty = $1, updated_at = NOW() WHERE id = $2`,
          [actual, item.ingredientId]
        );

        // Log the adjustment
        await client.query(
          `INSERT INTO stock_movements (ingredient_id, movement_type, qty_change, qty_before,
            qty_after, ref_id, staff_id, notes)
           VALUES ($1, 'stocktake_adjustment', $2, $3, $4, $5, $6, $7)`,
          [item.ingredientId, variance, qtyBefore, actual, req.params.id, req.staffId,
           `Stocktake adjustment: ${variance >= 0 ? '+' : ''}${variance.toFixed(2)}`]
        );

        reconciliation.push({
          name,
          expected: Math.round(expected * 100) / 100,
          actual,
          variance: Math.round(variance * 100) / 100,
          variancePct: Math.round(variancePct * 10) / 10,
          varianceCost: Math.round(varianceCost),
          isFlagged
        });
      }

      // Mark stocktake complete
      await client.query(
        `UPDATE stocktakes SET status = 'submitted', submitted_at = NOW(), period_end = NOW()
         WHERE id = $1`,
        [req.params.id]
      );

      return reconciliation;
    });

    // Generate AI insights for flagged items
    const flagged = result.filter(r => r.isFlagged);

    res.json({
      success: true,
      summary: {
        totalItems: result.length,
        flaggedItems: flagged.length,
        totalVarianceCost: result.reduce((s, r) => s + r.varianceCost, 0),
        reconciliation: result
      },
      flagged
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stocktake/history
router.get('/history', async (_req, res) => {
  try {
    const result = await query(`
      SELECT s.id, s.created_at, s.submitted_at, s.status,
        st.name AS conducted_by,
        COUNT(si.id) AS total_items,
        COUNT(CASE WHEN si.is_flagged THEN 1 END) AS flagged_items,
        SUM(si.variance_cost_kes) AS total_variance_cost
      FROM stocktakes s
      LEFT JOIN staff st ON st.id = s.conducted_by
      LEFT JOIN stocktake_items si ON si.stocktake_id = s.id
      GROUP BY s.id, st.name
      ORDER BY s.created_at DESC
      LIMIT 20
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
