const express = require('express');
const { query, queryOne } = require('../db/pool');
const { requireOwner } = require('../middleware/auth');

const router = express.Router();

// GET /api/staff/performance?period=today|week|month
router.get('/performance', async (req, res) => {
  try {
    const { period = 'today' } = req.query;
    const intervals = {
      today: 'CURRENT_DATE',
      week:  `NOW() - INTERVAL '7 days'`,
      month: `NOW() - INTERVAL '30 days'`
    };
    const since = intervals[period] || 'CURRENT_DATE';
    const staffFilter = req.role !== 'owner' ? `AND s.id = '${req.staffId}'` : '';

    const result = await query(`
      SELECT
        s.id, s.name, s.role,
        COUNT(o.id)::int                              AS order_count,
        COALESCE(SUM(o.total_kes), 0)::int            AS total_sales,
        COALESCE(AVG(o.total_kes), 0)::int            AS avg_order,
        RANK() OVER (ORDER BY COALESCE(SUM(o.total_kes),0) DESC)::int AS rank
      FROM staff s
      LEFT JOIN orders o
        ON o.staff_id = s.id
        AND o.payment_status = 'paid'
        AND o.created_at >= ${since}
      WHERE s.is_active = true AND s.role != 'owner' ${staffFilter}
      GROUP BY s.id, s.name, s.role
      ORDER BY total_sales DESC
    `);

    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/staff/list
router.get('/list', async (_req, res) => {
  try {
    const result = await query(
      `SELECT id, name, role, is_active, created_at FROM staff ORDER BY name`
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/staff/:id/sales?period=today
router.get('/:id/sales', async (req, res) => {
  try {
    // Staff can only see their own; owner can see all
    if (req.role !== 'owner' && req.staffId !== req.params.id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const { period = 'today' } = req.query;
    const since = period === 'week' ? `NOW() - INTERVAL '7 days'`
                : period === 'month' ? `NOW() - INTERVAL '30 days'`
                : 'CURRENT_DATE';

    const orders = await query(`
      SELECT o.id, o.total_kes, o.created_at, o.table_number,
             json_agg(oi.menu_item_name) AS items
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      WHERE o.staff_id = $1 AND o.payment_status = 'paid'
        AND o.created_at >= ${since}
      GROUP BY o.id
      ORDER BY o.created_at DESC
    `, [req.params.id]);

    const summary = await queryOne(`
      SELECT COUNT(*)::int AS order_count,
             COALESCE(SUM(total_kes),0)::int AS total_sales,
             COALESCE(AVG(total_kes),0)::int AS avg_order
      FROM orders
      WHERE staff_id = $1 AND payment_status = 'paid'
        AND created_at >= ${since}
    `, [req.params.id]);

    res.json({ summary, orders: orders.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/staff/:id — deactivate (owner only)
router.delete('/:id', requireOwner, async (req, res) => {
  try {
    await query(`UPDATE staff SET is_active = false WHERE id = $1`, [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
