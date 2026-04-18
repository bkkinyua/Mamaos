const express = require('express');
const { query, queryOne } = require('../db/pool');
const { getMenuProfitability } = require('../services/recipeEngine');

const dashRouter = express.Router();
const staffRouter = express.Router();

// GET /api/dashboard
dashRouter.get('/', async (req, res) => {
  try {
    const [salesToday, expensesToday, lowStock, topItems, recentOrders] = await Promise.all([
      queryOne(`
        SELECT COUNT(*) AS order_count, COALESCE(SUM(total_kes), 0) AS total_sales,
               COALESCE(AVG(total_kes), 0) AS avg_order
        FROM orders WHERE payment_status = 'paid' AND created_at >= CURRENT_DATE
      `),
      queryOne(`
        SELECT COALESCE(SUM(total_kes), 0) AS total_expenses
        FROM purchases WHERE created_at >= CURRENT_DATE
      `),
      query(`SELECT * FROM v_low_stock LIMIT 5`),
      query(`
        SELECT oi.menu_item_name, COUNT(*) AS order_count, SUM(oi.total_price_kes) AS revenue
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        WHERE o.payment_status = 'paid' AND o.created_at >= CURRENT_DATE
        GROUP BY oi.menu_item_name
        ORDER BY order_count DESC
        LIMIT 5
      `),
      query(`
        SELECT o.id, o.total_kes, o.payment_method, o.created_at, o.table_number,
               s.name AS staff_name,
               array_agg(oi.menu_item_name) AS item_names
        FROM orders o
        LEFT JOIN staff s ON s.id = o.staff_id
        LEFT JOIN order_items oi ON oi.order_id = o.id
        WHERE o.payment_status = 'paid'
        GROUP BY o.id, s.name
        ORDER BY o.created_at DESC LIMIT 10
      `)
    ]);

    const totalSales = parseFloat(salesToday.total_sales);
    const totalExpenses = parseFloat(expensesToday.total_expenses);

    res.json({
      today: {
        sales: Math.round(totalSales),
        expenses: Math.round(totalExpenses),
        profit: Math.round(totalSales - totalExpenses),
        orderCount: parseInt(salesToday.order_count),
        avgOrder: Math.round(parseFloat(salesToday.avg_order))
      },
      lowStock: lowStock.rows,
      topItems: topItems.rows,
      recentOrders: recentOrders.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/dashboard/profitability
dashRouter.get('/profitability', async (_req, res) => {
  try {
    const data = await getMenuProfitability();
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Staff Performance ─────────────────────────────────────

// GET /api/staff/performance?period=today|week|month
staffRouter.get('/performance', async (req, res) => {
  try {
    const { period = 'today' } = req.query;
    const intervals = { today: 'CURRENT_DATE', week: 'NOW() - INTERVAL \'7 days\'', month: 'NOW() - INTERVAL \'30 days\'' };
    const since = intervals[period] || 'CURRENT_DATE';

    // Owners see all; staff see only themselves
    const staffFilter = req.role !== 'owner' ? `AND s.id = '${req.staffId}'` : '';

    const result = await query(`
      SELECT
        s.id, s.name, s.role,
        COUNT(o.id)::int AS order_count,
        COALESCE(SUM(o.total_kes), 0)::int AS total_sales,
        COALESCE(AVG(o.total_kes), 0)::int AS avg_order,
        RANK() OVER (ORDER BY COALESCE(SUM(o.total_kes), 0) DESC)::int AS rank
      FROM staff s
      LEFT JOIN orders o ON o.staff_id = s.id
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
staffRouter.get('/list', async (_req, res) => {
  try {
    const result = await query(`SELECT id, name, role, is_active, created_at FROM staff ORDER BY name`);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = dashRouter;
