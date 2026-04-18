const express = require('express');
const { query, queryOne, withTransaction } = require('../db/pool');
const { deductStockForOrder } = require('../services/recipeEngine');
const { broadcast } = require('../services/websocket');

const router = express.Router();

// POST /api/orders - create a new order (POS or QR)
router.post('/', async (req, res) => {
  try {
    const { items, tableNumber, orderSource = 'pos', paymentMethod = 'mpesa' } = req.body;
    if (!items?.length) return res.status(400).json({ error: 'No items in order' });

    // Fetch menu items to get current prices
    const menuIds = items.map(i => i.menuItemId);
    const menuResult = await query(
      `SELECT id, name, price_kes, is_available FROM menu_items WHERE id = ANY($1)`,
      [menuIds]
    );
    const menuMap = Object.fromEntries(menuResult.rows.map(m => [m.id, m]));

    // Validate all items exist and are available
    for (const item of items) {
      const menuItem = menuMap[item.menuItemId];
      if (!menuItem) return res.status(400).json({ error: `Menu item not found: ${item.menuItemId}` });
      if (!menuItem.is_available) return res.status(400).json({ error: `${menuItem.name} is not available` });
    }

    // Calculate totals
    let subtotal = 0;
    const orderItems = items.map(item => {
      const menuItem = menuMap[item.menuItemId];
      const lineTotal = menuItem.price_kes * item.quantity;
      subtotal += lineTotal;
      return { ...item, name: menuItem.name, unitPrice: menuItem.price_kes, total: lineTotal };
    });

    const order = await withTransaction(async (client) => {
      // Create order
      const newOrder = await client.query(
        `INSERT INTO orders (staff_id, staff_session_id, table_number, order_source,
          subtotal_kes, total_kes, payment_method, payment_status)
         VALUES ($1, $2, $3, $4, $5, $5, $6, 'pending') RETURNING *`,
        [req.staffId, req.sessionId, tableNumber || null, orderSource, subtotal, paymentMethod]
      );
      const order = newOrder.rows[0];

      // Insert order items
      for (const item of orderItems) {
        await client.query(
          `INSERT INTO order_items (order_id, menu_item_id, menu_item_name, quantity, unit_price_kes, total_price_kes)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [order.id, item.menuItemId, item.name, item.quantity, item.unitPrice, item.total]
        );
      }

      return order;
    });

    broadcast({ type: 'NEW_ORDER', orderId: order.id, total: subtotal, tableNumber });

    res.status(201).json({
      orderId: order.id,
      total: subtotal,
      status: 'pending',
      paymentMethod
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/orders/today
router.get('/today', async (req, res) => {
  try {
    const staffFilter = req.role !== 'owner' ? 'AND o.staff_id = $1' : '';
    const params = req.role !== 'owner' ? [req.staffId] : [];

    const result = await query(`
      SELECT
        o.id, o.table_number, o.order_source, o.total_kes,
        o.payment_method, o.payment_status, o.mpesa_receipt_number,
        o.created_at, o.paid_at,
        s.name AS staff_name,
        json_agg(json_build_object('name', oi.menu_item_name, 'qty', oi.quantity, 'price', oi.total_price_kes)) AS items
      FROM orders o
      LEFT JOIN staff s ON s.id = o.staff_id
      LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.created_at >= CURRENT_DATE ${staffFilter}
      GROUP BY o.id, s.name
      ORDER BY o.created_at DESC
      LIMIT 100
    `, params);

    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/orders/:id
router.get('/:id', async (req, res) => {
  try {
    const order = await queryOne(`
      SELECT o.*, s.name AS staff_name,
        json_agg(json_build_object('name', oi.menu_item_name, 'qty', oi.quantity, 'price', oi.total_price_kes)) AS items
      FROM orders o
      LEFT JOIN staff s ON s.id = o.staff_id
      LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.id = $1
      GROUP BY o.id, s.name
    `, [req.params.id]);

    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/orders/:id/pay-cash - mark cash payment immediately
router.post('/:id/pay-cash', async (req, res) => {
  try {
    const order = await queryOne(
      `UPDATE orders SET payment_method='cash', payment_status='paid', paid_at=NOW()
       WHERE id = $1 AND payment_status = 'pending' RETURNING *`,
      [req.params.id]
    );
    if (!order) return res.status(404).json({ error: 'Order not found or already processed' });

    // Deduct stock
    await deductStockForOrder(req.params.id, req.staffId);

    broadcast({ type: 'ORDER_PAID', orderId: order.id, method: 'cash' });
    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/orders/pending/qr - pending QR orders for kitchen display
router.get('/pending/qr', async (_req, res) => {
  try {
    const result = await query(`
      SELECT o.id, o.table_number, o.created_at,
        json_agg(json_build_object('name', oi.menu_item_name, 'qty', oi.quantity) ORDER BY oi.id) AS items
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      WHERE o.payment_status = 'paid' AND o.order_source = 'qr'
        AND o.created_at >= NOW() - INTERVAL '2 hours'
      GROUP BY o.id
      ORDER BY o.paid_at ASC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
