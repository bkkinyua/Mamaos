const express = require('express');
const { query, queryOne, withTransaction } = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// GET /api/menu — public (used by customer QR web + mobile POS)
router.get('/', async (_req, res) => {
  try {
    const result = await query(`
      SELECT
        m.id, m.name, m.description, m.price_kes, m.is_available, m.image_url,
        c.name AS category_name, c.sort_order
      FROM menu_items m
      JOIN menu_categories c ON c.id = m.category_id
      WHERE m.is_available = true
      ORDER BY c.sort_order, m.name
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/menu/all — includes unavailable (owner/staff only)
router.get('/all', requireAuth, async (_req, res) => {
  try {
    const result = await query(`
      SELECT m.*, c.name AS category_name
      FROM menu_items m
      JOIN menu_categories c ON c.id = m.category_id
      ORDER BY c.sort_order, m.name
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/menu/:id — single item with recipe
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const item = await queryOne(`
      SELECT m.*, c.name AS category_name FROM menu_items m
      JOIN menu_categories c ON c.id = m.category_id
      WHERE m.id = $1
    `, [req.params.id]);
    if (!item) return res.status(404).json({ error: 'Not found' });

    const recipe = await query(`
      SELECT ri.qty, u.name AS unit, i.id AS ingredient_id, i.name AS ingredient_name,
             i.stock_qty, i.weighted_avg_cost
      FROM recipe_ingredients ri
      JOIN ingredients i ON i.id = ri.ingredient_id
      JOIN units u ON u.id = COALESCE(ri.unit_id, i.unit_id)
      WHERE ri.menu_item_id = $1
    `, [req.params.id]);

    res.json({ ...item, recipe: recipe.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/menu — create item (owner only)
router.post('/', requireAuth, async (req, res) => {
  try {
    if (req.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    const { name, categoryId, priceKes, description } = req.body;
    if (!name || !categoryId || !priceKes) return res.status(400).json({ error: 'name, categoryId, priceKes required' });

    const item = await queryOne(
      `INSERT INTO menu_items (name, category_id, price_kes, description)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [name, categoryId, priceKes, description || null]
    );
    res.status(201).json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/menu/:id — update item
router.put('/:id', requireAuth, async (req, res) => {
  try {
    if (req.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    const { name, priceKes, isAvailable, description } = req.body;

    const item = await queryOne(`
      UPDATE menu_items
      SET name = COALESCE($1, name),
          price_kes = COALESCE($2, price_kes),
          is_available = COALESCE($3, is_available),
          description = COALESCE($4, description)
      WHERE id = $5 RETURNING *
    `, [name, priceKes, isAvailable, description, req.params.id]);

    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/menu/:id/toggle — toggle availability quickly
router.post('/:id/toggle', requireAuth, async (req, res) => {
  try {
    const item = await queryOne(
      `UPDATE menu_items SET is_available = NOT is_available WHERE id = $1 RETURNING id, name, is_available`,
      [req.params.id]
    );
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/menu/:id/recipe — save full recipe for a menu item
router.put('/:id/recipe', requireAuth, async (req, res) => {
  try {
    if (req.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    const { ingredients } = req.body; // [{ ingredientId, qty, unitId }]

    await withTransaction(async (client) => {
      // Delete existing recipe
      await client.query(`DELETE FROM recipe_ingredients WHERE menu_item_id = $1`, [req.params.id]);
      // Insert new
      for (const ing of ingredients) {
        await client.query(
          `INSERT INTO recipe_ingredients (menu_item_id, ingredient_id, qty, unit_id)
           VALUES ($1, $2, $3, $4)`,
          [req.params.id, ing.ingredientId, ing.qty, ing.unitId || null]
        );
      }
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/menu/categories
router.get('/meta/categories', async (_req, res) => {
  try {
    const cats = await query(`SELECT * FROM menu_categories ORDER BY sort_order`);
    res.json(cats.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/menu/qr/:tableNumber — generate QR data URL
router.get('/qr/:tableNumber', requireAuth, async (req, res) => {
  try {
    const { tableNumber } = req.params;
    const baseUrl = process.env.CUSTOMER_WEB_URL || 'https://yourrestaurant.co.ke';
    const url = `${baseUrl}/order?table=${tableNumber}`;
    // Return URL — client renders QR from this
    res.json({ url, tableNumber });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
