const express = require('express');
const { query, queryOne } = require('../db/pool');

const router = express.Router();

// GET /api/settings
router.get('/', async (_req, res) => {
  try {
    const result = await query(`SELECT key, value FROM settings ORDER BY key`);
    // Return as object
    const settings = Object.fromEntries(result.rows.map(r => [r.key, r.value]));
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings — bulk update (owner only)
router.put('/', async (req, res) => {
  try {
    if (req.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    const updates = req.body; // { key: value, ... }

    for (const [key, value] of Object.entries(updates)) {
      await query(
        `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
        [key, String(value)]
      );
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/:key — single key update
router.put('/:key', async (req, res) => {
  try {
    if (req.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    const { value } = req.body;
    await query(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [req.params.key, String(value)]
    );
    res.json({ key: req.params.key, value });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
