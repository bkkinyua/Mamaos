const express = require('express');
const { query, queryOne, withTransaction } = require('../db/pool');

const router = express.Router();

// GET /api/stock — all ingredients with current levels
router.get('/', async (_req, res) => {
  try {
    const result = await query(`
      SELECT
        i.id, i.name, i.stock_qty, i.reorder_at,
        i.cost_per_base_unit, i.weighted_avg_cost,
        u.name AS unit, u.base_unit,
        CASE
          WHEN i.stock_qty <= 0           THEN 'out'
          WHEN i.stock_qty <= i.reorder_at THEN 'low'
          WHEN i.stock_qty <= i.reorder_at * 1.5 THEN 'warn'
          ELSE 'ok'
        END AS status,
        ROUND((i.stock_qty / NULLIF(i.reorder_at, 0)) * 100) AS pct_of_reorder
      FROM ingredients i
      JOIN units u ON u.id = i.unit_id
      WHERE i.is_active = true
      ORDER BY status DESC, i.name
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stock/low — only low/out items
router.get('/low', async (_req, res) => {
  try {
    const result = await query(`SELECT * FROM v_low_stock`);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stock/:id — single ingredient detail + recent movements
router.get('/:id', async (req, res) => {
  try {
    const ingredient = await queryOne(`
      SELECT i.*, u.name AS unit, u.base_unit, u.conversion_factor
      FROM ingredients i JOIN units u ON u.id = i.unit_id
      WHERE i.id = $1
    `, [req.params.id]);
    if (!ingredient) return res.status(404).json({ error: 'Not found' });

    const movements = await query(`
      SELECT sm.*, s.name AS staff_name
      FROM stock_movements sm
      LEFT JOIN staff s ON s.id = sm.staff_id
      WHERE sm.ingredient_id = $1
      ORDER BY sm.created_at DESC LIMIT 30
    `, [req.params.id]);

    res.json({ ...ingredient, movements: movements.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/stock/adjust — manual adjustment (waste, correction, etc.)
router.post('/adjust', async (req, res) => {
  try {
    const { ingredientId, qty, movementType = 'manual', notes } = req.body;
    if (!ingredientId || qty === undefined) return res.status(400).json({ error: 'ingredientId and qty required' });

    const validTypes = ['manual', 'waste', 'adjustment'];
    if (!validTypes.includes(movementType)) return res.status(400).json({ error: 'Invalid movement type' });

    await withTransaction(async (client) => {
      const current = await client.query(
        `SELECT stock_qty FROM ingredients WHERE id = $1`, [ingredientId]
      );
      if (!current.rows.length) throw new Error('Ingredient not found');

      const qtyBefore = parseFloat(current.rows[0].stock_qty);
      const qtyChange = parseFloat(qty);
      const qtyAfter = qtyBefore + qtyChange;

      if (qtyAfter < 0) throw new Error('Stock cannot go below zero with manual adjustment');

      await client.query(
        `UPDATE ingredients SET stock_qty = $1, updated_at = NOW() WHERE id = $2`,
        [qtyAfter, ingredientId]
      );

      await client.query(
        `INSERT INTO stock_movements (ingredient_id, movement_type, qty_change, qty_before, qty_after, staff_id, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ingredientId, movementType, qtyChange, qtyBefore, qtyAfter, req.staffId, notes || null]
      );
    });

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// PUT /api/stock/:id — update ingredient details (reorder level, cost, name)
router.put('/:id', async (req, res) => {
  try {
    if (req.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    const { name, reorderAt, costPerBaseUnit } = req.body;

    const ingredient = await queryOne(`
      UPDATE ingredients
      SET name              = COALESCE($1, name),
          reorder_at        = COALESCE($2, reorder_at),
          cost_per_base_unit = COALESCE($3, cost_per_base_unit),
          updated_at        = NOW()
      WHERE id = $4 RETURNING *
    `, [name, reorderAt, costPerBaseUnit, req.params.id]);

    if (!ingredient) return res.status(404).json({ error: 'Not found' });
    res.json(ingredient);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/stock — create new ingredient
router.post('/', async (req, res) => {
  try {
    if (req.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    const { name, unitId, reorderAt, costPerBaseUnit } = req.body;
    if (!name || !unitId) return res.status(400).json({ error: 'name and unitId required' });

    const ingredient = await queryOne(
      `INSERT INTO ingredients (name, unit_id, reorder_at, cost_per_base_unit, weighted_avg_cost)
       VALUES ($1, $2, $3, $4, $4) RETURNING *`,
      [name, unitId, reorderAt || 0, costPerBaseUnit || 0]
    );
    res.status(201).json(ingredient);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stock/movements/today — all movements today
router.get('/movements/today', async (req, res) => {
  try {
    const result = await query(`
      SELECT sm.*, i.name AS ingredient_name, s.name AS staff_name,
             u.name AS unit
      FROM stock_movements sm
      JOIN ingredients i ON i.id = sm.ingredient_id
      JOIN units u ON u.id = i.unit_id
      LEFT JOIN staff s ON s.id = sm.staff_id
      WHERE sm.created_at >= CURRENT_DATE
      ORDER BY sm.created_at DESC
      LIMIT 100
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stock/units — all available units
router.get('/meta/units', async (_req, res) => {
  try {
    const result = await query(`SELECT * FROM units ORDER BY base_unit, name`);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
