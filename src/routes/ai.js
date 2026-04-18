const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const { queryOne, query } = require('../db/pool');

const router = express.Router();
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Build real-time context from DB for the AI
const buildRestaurantContext = async () => {
  const [sales, expenses, stock, topItems, staffPerf, lastStocktake] = await Promise.all([
    queryOne(`SELECT COALESCE(SUM(total_kes),0) AS sales, COUNT(*)::int AS orders FROM orders WHERE payment_status='paid' AND created_at>=CURRENT_DATE`),
    queryOne(`SELECT COALESCE(SUM(total_kes),0) AS expenses FROM purchases WHERE created_at>=CURRENT_DATE`),
    query(`SELECT name, stock_qty, reorder_at, (SELECT name FROM units WHERE id=unit_id) AS unit FROM ingredients WHERE is_active=true ORDER BY (stock_qty/NULLIF(reorder_at,1)) ASC LIMIT 10`),
    query(`SELECT oi.menu_item_name, COUNT(*)::int AS cnt FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.payment_status='paid' AND o.created_at>=CURRENT_DATE GROUP BY oi.menu_item_name ORDER BY cnt DESC LIMIT 5`),
    query(`SELECT s.name, COUNT(o.id)::int AS orders, COALESCE(SUM(o.total_kes),0)::int AS sales FROM staff s LEFT JOIN orders o ON o.staff_id=s.id AND o.payment_status='paid' AND o.created_at>=CURRENT_DATE WHERE s.is_active=true AND s.role!='owner' GROUP BY s.id,s.name ORDER BY sales DESC`),
    query(`SELECT si.name AS ingredient, si.variance, si.variance_pct, si.is_flagged FROM stocktake_items sti JOIN stocktakes st ON st.id=sti.stocktake_id JOIN ingredients si ON si.id=sti.ingredient_id WHERE st.status='submitted' AND sti.is_flagged=true ORDER BY st.created_at DESC LIMIT 5`)
  ]);

  const salesKes = Math.round(parseFloat(sales.sales));
  const expensesKes = Math.round(parseFloat(expenses.expenses));
  const profitKes = salesKes - expensesKes;
  const lowStock = stock.rows.filter(s => parseFloat(s.stock_qty) <= parseFloat(s.reorder_at));

  return `
You are the AI assistant for ${process.env.RESTAURANT_NAME || "Mama's Kitchen"} restaurant in Nairobi, Kenya.
You have access to live restaurant data. Answer in simple, direct English (2-4 sentences max).
Use KES for currency. Be specific with numbers. Occasionally use a Swahili word naturally.

LIVE DATA:
- Today's sales: KES ${salesKes.toLocaleString()} (${sales.orders} orders)
- Today's expenses: KES ${expensesKes.toLocaleString()}
- Today's profit: KES ${profitKes.toLocaleString()}
- Avg order value: KES ${sales.orders > 0 ? Math.round(salesKes / sales.orders) : 0}

TOP ITEMS TODAY:
${topItems.rows.map((i, n) => `${n + 1}. ${i.menu_item_name} (${i.cnt} orders)`).join('\n')}

STAFF PERFORMANCE TODAY:
${staffPerf.rows.map((s, n) => `${n + 1}. ${s.name}: KES ${s.sales.toLocaleString()} (${s.orders} orders)`).join('\n')}

STOCK (lowest first):
${stock.rows.map(s => `- ${s.name}: ${s.stock_qty}${s.unit} ${parseFloat(s.stock_qty) <= parseFloat(s.reorder_at) ? '⚠️ LOW' : ''}`).join('\n')}

LOW STOCK ITEMS: ${lowStock.length > 0 ? lowStock.map(s => s.name).join(', ') : 'None'}

RECENT STOCKTAKE VARIANCES:
${lastStocktake.rows.length > 0 ? lastStocktake.rows.map(r => `- ${r.name}: ${r.variance > 0 ? '+' : ''}${r.variance} (${r.variance_pct?.toFixed(1)}%)`).join('\n') : 'No recent stocktake'}

Suggest actionable steps when relevant. Keep responses short and practical.
`;
};

// POST /api/ai/query
router.post('/query', async (req, res) => {
  try {
    const { question, conversationHistory = [] } = req.body;
    if (!question?.trim()) return res.status(400).json({ error: 'No question provided' });

    const systemContext = await buildRestaurantContext();

    // Build messages with conversation history (max last 10 exchanges)
    const recentHistory = conversationHistory.slice(-10);
    const messages = [
      ...recentHistory,
      { role: 'user', content: question }
    ];

    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 300,
      system: systemContext,
      messages
    });

    const answer = response.content[0].text;

    res.json({
      answer,
      usage: response.usage
    });
  } catch (err) {
    res.status(500).json({ error: 'AI assistant unavailable. Please try again.' });
  }
});

module.exports = router;
