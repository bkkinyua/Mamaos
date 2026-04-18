const axios = require('axios');
const { query, queryOne } = require('../db/pool');
const logger = require('../utils/logger');

/**
 * Check for low stock items and send WhatsApp alert to owner.
 * Called every 30 minutes via cron job in server.js.
 */
const checkLowStock = async () => {
  const lowItems = await query(`SELECT * FROM v_low_stock`);
  if (!lowItems.rows.length) return;

  const phone = await queryOne(`SELECT value FROM settings WHERE key = 'low_stock_alert_whatsapp'`);
  if (!phone?.value) return; // no alert number configured

  const lines = lowItems.rows.map(i =>
    `• ${i.name}: ${i.stock_qty}${i.unit} left (reorder at ${i.reorder_at}${i.unit})`
  ).join('\n');

  const message = `⚠️ *MamaOS Low Stock Alert*\n\nThe following items need restocking:\n\n${lines}\n\n_Sent by MamaOS_`;

  await sendWhatsApp(phone.value, message);
  logger.info(`Low stock alert sent for ${lowItems.rows.length} items`);
};

/**
 * Send WhatsApp message via WhatsApp Business Cloud API.
 * Set up at https://developers.facebook.com/docs/whatsapp
 */
const sendWhatsApp = async (to, message) => {
  const apiUrl = process.env.WHATSAPP_API_URL;
  const token  = process.env.WHATSAPP_API_TOKEN;
  if (!apiUrl || !token) {
    logger.warn('WhatsApp not configured — skipping alert');
    return;
  }

  // Format phone: 0712345678 → 254712345678
  let phone = String(to).replace(/\s/g, '');
  if (phone.startsWith('0')) phone = '254' + phone.slice(1);
  if (phone.startsWith('+')) phone = phone.slice(1);

  try {
    await axios.post(apiUrl, {
      messaging_product: 'whatsapp',
      to: phone,
      type: 'text',
      text: { body: message }
    }, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    });
    logger.info(`WhatsApp alert sent to ${phone}`);
  } catch (err) {
    logger.error('WhatsApp send failed', { error: err.response?.data || err.message });
  }
};

/**
 * Send order confirmation to customer (optional).
 */
const sendOrderConfirmation = async (phone, orderRef, total) => {
  const message = `✅ *Order Confirmed — Mama's Kitchen*\n\nRef: ${orderRef}\nAmount: KES ${total}\n\nYour food is being prepared. Asante! 🍽`;
  await sendWhatsApp(phone, message);
};

module.exports = { checkLowStock, sendWhatsApp, sendOrderConfirmation };
