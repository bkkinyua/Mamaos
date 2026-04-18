const express = require('express');
const multer = require('multer');
const Tesseract = require('tesseract.js');
const Fuse = require('fuse.js');
const { query, queryOne, withTransaction } = require('../db/pool');
const { updateWeightedAvgCost } = require('../services/recipeEngine');
const logger = require('../utils/logger');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ─── NLP Purchase Parser ───────────────────────────────────
/**
 * Parse natural language purchase input into structured data.
 * Handles patterns like:
 *   "Bought 5kg rice at 120 per kg"
 *   "2 crates eggs 900 each"
 *   "10L milk at 60"
 *   "Sukuma wiki 3 bunches 20 bob each"
 */
const parsePurchaseText = (text) => {
  const t = text.toLowerCase().trim();
  const results = [];

  // Normalize common Kenyan terms
  const normalized = t
    .replace(/bob|shillings?|kes|ksh/g, '')
    .replace(/\beat\b|\beach\b|\bper\b/g, ' ')
    .replace(/\s+/g, ' ');

  // Patterns: qty unit item price
  const patterns = [
    // "5 kg beef 280" or "5kg beef 280"
    /(\d+\.?\d*)\s*(kg|g|l|ml|litres?|liters?|crates?|sacks?|bunches?|pcs?|pieces?|bottles?|tins?|debes?)?\s+([\w\s]+?)\s+(\d+\.?\d*)/gi,
    // "beef 2kg 280"
    /([\w\s]+?)\s+(\d+\.?\d*)\s*(kg|g|l|ml|crates?|sacks?|bunches?|pcs?)\s+(\d+\.?\d*)/gi,
  ];

  // Unit normalization map
  const unitMap = {
    'kg': 'kg', 'kgs': 'kg', 'kilo': 'kg', 'kilos': 'kg',
    'g': 'g', 'grams': 'g', 'gram': 'g',
    'l': 'L', 'litre': 'L', 'litres': 'L', 'liter': 'L', 'liters': 'L',
    'ml': 'ml',
    'crate': 'crate', 'crates': 'crate',
    'sack': 'sack', 'sacks': 'sack',
    'bunch': 'bunch', 'bunches': 'bunch',
    'pc': 'piece', 'pcs': 'piece', 'piece': 'piece', 'pieces': 'piece',
    'bottle': 'piece', 'bottles': 'piece',
    'tin': 'piece', 'tins': 'piece',
    'debe': 'debe', 'debes': 'debe',
  };

  // Try primary pattern: qty [unit] item price
  const primary = /(?:bought|got|purchased)?\s*(\d+\.?\d*)\s*(kg|g|l|ml|litres?|liters?|crates?|sacks?|bunches?|pcs?|pieces?|bottles?|debes?)?\s*([\w\s]+?)\s+(?:at\s+|@\s*)?(\d+\.?\d*)/i;
  const match = normalized.match(primary);

  if (match) {
    const qty = parseFloat(match[1]);
    const rawUnit = match[2] ? unitMap[match[2].replace(/s$/, '')] || match[2] : 'piece';
    const itemName = match[3].trim().replace(/\s+/g, ' ');
    const price = parseFloat(match[4]);
    const totalCost = qty * price;

    results.push({
      rawText: text,
      qty,
      unit: rawUnit,
      itemName,
      pricePerUnit: price,
      totalCost,
      confidence: 0.85
    });
  }

  // If no match, try to extract numbers and words
  if (!results.length) {
    const nums = normalized.match(/\d+\.?\d*/g);
    const words = normalized.replace(/\d+\.?\d*/g, '').trim().split(/\s+/).filter(w => w.length > 2);

    if (nums?.length >= 2 && words.length) {
      results.push({
        rawText: text,
        qty: parseFloat(nums[0]),
        unit: 'piece',
        itemName: words.slice(0, 2).join(' '),
        pricePerUnit: parseFloat(nums[1]),
        totalCost: parseFloat(nums[0]) * parseFloat(nums[1]),
        confidence: 0.4
      });
    }
  }

  return results;
};

// Fuzzy match item name to ingredient
const matchIngredient = async (itemName, allIngredients) => {
  const fuse = new Fuse(allIngredients, {
    keys: ['name'],
    threshold: 0.4,
    includeScore: true
  });
  const results = fuse.search(itemName);
  if (!results.length) return null;
  return { ingredient: results[0].item, confidence: Math.round((1 - results[0].score) * 100) };
};

// POST /api/purchases/parse - parse chat input, return preview
router.post('/parse', async (req, res) => {
  try {
    const { text } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: 'No text provided' });

    const parsed = parsePurchaseText(text);
    if (!parsed.length) return res.json({ success: false, message: 'Could not parse. Try: "Bought 5kg rice at 120"' });

    // Load all ingredients for matching
    const ingredients = await query(`SELECT id, name FROM ingredients WHERE is_active = true`);
    const allIngredients = ingredients.rows;

    const enriched = await Promise.all(parsed.map(async (item) => {
      const match = await matchIngredient(item.itemName, allIngredients);
      return {
        ...item,
        matchedIngredientId: match?.ingredient.id || null,
        matchedIngredientName: match?.ingredient.name || null,
        matchConfidence: match?.confidence || 0
      };
    }));

    res.json({ success: true, items: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/purchases - confirm and save a purchase
router.post('/', async (req, res) => {
  try {
    const { items, rawInput, inputMethod = 'chat', receiptImageUrl } = req.body;
    if (!items?.length) return res.status(400).json({ error: 'No items' });

    const purchase = await withTransaction(async (client) => {
      // Create purchase record
      const totalKes = items.reduce((s, i) => s + (i.totalCost || 0), 0);
      const p = await client.query(
        `INSERT INTO purchases (staff_id, input_method, raw_input, total_kes, receipt_image_url)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [req.staffId, inputMethod, rawInput || null, totalKes, receiptImageUrl || null]
      );
      const purchaseId = p.rows[0].id;

      for (const item of items) {
        if (!item.ingredientId || !item.confirmed) continue;

        // Get unit conversion
        const unit = await client.query(
          `SELECT id, conversion_factor FROM units WHERE name = $1`,
          [item.unit]
        );
        const unitId = unit.rows[0]?.id;
        const factor = unit.rows[0]?.conversion_factor || 1;
        const qtyBase = item.qty * factor;
        const costPerBase = item.pricePerUnit / factor;

        // Save purchase item
        await client.query(
          `INSERT INTO purchase_items (purchase_id, ingredient_id, raw_description, quantity, unit_id,
            quantity_base, unit_cost_kes, total_cost_kes, is_confirmed)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)`,
          [purchaseId, item.ingredientId, item.rawText, item.qty, unitId,
           qtyBase, item.pricePerUnit, item.totalCost]
        );

        // Add stock
        const ingredient = await client.query(
          `SELECT stock_qty FROM ingredients WHERE id = $1`, [item.ingredientId]
        );
        const qtyBefore = ingredient.rows[0].stock_qty;

        await client.query(
          `UPDATE ingredients SET stock_qty = stock_qty + $1, updated_at = NOW() WHERE id = $2`,
          [qtyBase, item.ingredientId]
        );

        // Update weighted average cost
        await updateWeightedAvgCost(item.ingredientId, qtyBase, costPerBase, client);

        // Log movement
        await client.query(
          `INSERT INTO stock_movements (ingredient_id, movement_type, qty_change, qty_before, qty_after,
            unit_cost, ref_id, staff_id)
           VALUES ($1, 'purchase', $2, $3, $4, $5, $6, $7)`,
          [item.ingredientId, qtyBase, qtyBefore, qtyBefore + qtyBase, costPerBase, purchaseId, req.staffId]
        );
      }

      return purchaseId;
    });

    res.status(201).json({ success: true, purchaseId: purchase });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/purchases/scan-receipt - OCR
router.post('/scan-receipt', upload.single('receipt'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    logger.info('Starting OCR scan...');

    const { data: { text } } = await Tesseract.recognize(req.file.buffer, 'eng', {
      logger: m => { if (m.status === 'recognizing text') logger.info(`OCR: ${Math.round(m.progress * 100)}%`); }
    });

    logger.info('OCR complete, parsing...');

    // Parse receipt text into line items
    const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 3);
    const items = [];

    for (const line of lines) {
      // Skip header/footer lines
      if (/receipt|invoice|total|subtotal|tax|vat|thank|date|time|cashier|tel|address|nairobi/i.test(line)) continue;

      // Try to extract: "Item name  qty  price" or "Item name  price"
      const priceMatch = line.match(/(.+?)\s+(\d+\.?\d*)\s*$/);
      if (priceMatch) {
        const rawName = priceMatch[1].trim();
        const price = parseFloat(priceMatch[2]);

        // Try to find qty and unit in name
        const qtyMatch = rawName.match(/^(.+?)\s+(\d+\.?\d*)\s*(kg|g|l|ml|pcs?|crates?)?$/i);
        if (qtyMatch) {
          items.push({
            raw: line,
            itemName: qtyMatch[1].trim(),
            qty: parseFloat(qtyMatch[2]),
            unit: qtyMatch[3] || 'piece',
            price,
            totalCost: parseFloat(qtyMatch[2]) * price
          });
        } else if (price > 0) {
          items.push({
            raw: line,
            itemName: rawName,
            qty: 1,
            unit: 'piece',
            price,
            totalCost: price
          });
        }
      }
    }

    // Match to ingredients
    const ingredients = await query(`SELECT id, name FROM ingredients WHERE is_active = true`);
    const enriched = await Promise.all(items.map(async (item) => {
      const match = await matchIngredient(item.itemName, ingredients.rows);
      return {
        ...item,
        matchedIngredientId: match?.ingredient.id || null,
        matchedIngredientName: match?.ingredient.name || null,
        matchConfidence: match?.confidence || 0
      };
    }));

    res.json({ success: true, rawText: text, items: enriched });
  } catch (err) {
    logger.error('OCR error', err);
    res.status(500).json({ error: 'Receipt scanning failed. Please type the purchase instead.' });
  }
});

// GET /api/purchases/today
router.get('/today', async (req, res) => {
  try {
    const result = await query(`
      SELECT p.id, p.created_at, p.total_kes, p.input_method, s.name AS staff_name,
        json_agg(json_build_object('item', pi.raw_description, 'qty', pi.quantity, 'cost', pi.total_cost_kes)) AS items
      FROM purchases p
      LEFT JOIN staff s ON s.id = p.staff_id
      LEFT JOIN purchase_items pi ON pi.purchase_id = p.id
      WHERE p.created_at >= CURRENT_DATE
      GROUP BY p.id, s.name
      ORDER BY p.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
