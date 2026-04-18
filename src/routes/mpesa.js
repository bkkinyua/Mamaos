const express = require('express');
const axios = require('axios');
const { query, queryOne } = require('../db/pool');
const { deductStockForOrder } = require('../services/recipeEngine');
const { broadcast } = require('../services/websocket');
const logger = require('../utils/logger');

const router = express.Router();

// ─── Daraja API Config ─────────────────────────────────────
const DARAJA_BASE = process.env.MPESA_ENV === 'production'
  ? 'https://api.safaricom.co.ke'
  : 'https://sandbox.safaricom.co.ke';

const SHORTCODE    = process.env.MPESA_SHORTCODE;    // Paybill or Till number
const PASSKEY      = process.env.MPESA_PASSKEY;
const CONSUMER_KEY = process.env.MPESA_CONSUMER_KEY;
const CONSUMER_SEC = process.env.MPESA_CONSUMER_SECRET;
const CALLBACK_URL = process.env.MPESA_CALLBACK_URL; // Must be HTTPS

// Get OAuth token from Daraja
const getDarajaToken = async () => {
  const credentials = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SEC}`).toString('base64');
  const res = await axios.get(`${DARAJA_BASE}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${credentials}` }
  });
  return res.data.access_token;
};

// Generate password & timestamp for STK push
const getTimestampAndPassword = () => {
  const timestamp = new Date().toISOString().replace(/[-T:.Z]/g, '').slice(0, 14);
  const password = Buffer.from(`${SHORTCODE}${PASSKEY}${timestamp}`).toString('base64');
  return { timestamp, password };
};

// POST /api/mpesa/stkpush
// Triggers M-Pesa prompt on customer phone
router.post('/stkpush', async (req, res) => {
  try {
    const { orderId, phoneNumber, amount } = req.body;

    // Format phone: 0712345678 → 254712345678
    let phone = String(phoneNumber).replace(/\s/g, '');
    if (phone.startsWith('0')) phone = '254' + phone.slice(1);
    if (phone.startsWith('+')) phone = phone.slice(1);

    const token = await getDarajaToken();
    const { timestamp, password } = getTimestampAndPassword();

    const payload = {
      BusinessShortCode: SHORTCODE,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      Amount: Math.ceil(amount),         // M-Pesa requires integer
      PartyA: phone,
      PartyB: SHORTCODE,
      PhoneNumber: phone,
      CallBackURL: `${CALLBACK_URL}/api/mpesa/callback`,
      AccountReference: `Order-${orderId.slice(0, 8).toUpperCase()}`,
      TransactionDesc: `Mama's Kitchen Order`
    };

    const response = await axios.post(
      `${DARAJA_BASE}/mpesa/stkpush/v1/processrequest`,
      payload,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    const { CheckoutRequestID, ResponseCode, ResponseDescription } = response.data;

    if (ResponseCode !== '0') {
      logger.error('STK push failed', response.data);
      return res.status(400).json({ error: ResponseDescription });
    }

    // Save checkout request ID to match callback later
    await query(
      `UPDATE orders SET mpesa_checkout_request_id = $1, mpesa_phone = $2 WHERE id = $3`,
      [CheckoutRequestID, phone, orderId]
    );

    logger.info(`STK push sent for order ${orderId}`, { CheckoutRequestID });
    res.json({ success: true, checkoutRequestId: CheckoutRequestID });

  } catch (err) {
    logger.error('STK push error', err.response?.data || err.message);
    res.status(500).json({ error: 'Payment initiation failed. Please try again.' });
  }
});

// POST /api/mpesa/callback
// Webhook called by Safaricom when payment succeeds or fails
// This endpoint MUST return { ResultCode: 0 } quickly or Safaricom will retry
router.post('/callback', async (req, res) => {
  // Always acknowledge immediately
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  try {
    const { Body: { stkCallback } } = req.body;
    const { CheckoutRequestID, ResultCode, ResultDesc, CallbackMetadata } = stkCallback;

    logger.info('M-Pesa callback', { CheckoutRequestID, ResultCode, ResultDesc });

    // Find the order
    const order = await queryOne(
      `SELECT * FROM orders WHERE mpesa_checkout_request_id = $1`,
      [CheckoutRequestID]
    );

    if (!order) {
      logger.error('Order not found for checkout request', { CheckoutRequestID });
      return;
    }

    if (ResultCode !== 0) {
      // Payment failed or cancelled
      await query(
        `UPDATE orders SET payment_status = 'failed', updated_at = NOW() WHERE id = $1`,
        [order.id]
      );
      broadcast({
        type: 'PAYMENT_FAILED',
        orderId: order.id,
        reason: ResultDesc,
        tableNumber: order.table_number
      });
      return;
    }

    // Payment succeeded - extract metadata
    const meta = {};
    if (CallbackMetadata?.Item) {
      for (const item of CallbackMetadata.Item) {
        meta[item.Name] = item.Value;
      }
    }

    const mpesaRef    = meta['MpesaReceiptNumber'];
    const paidAmount  = meta['Amount'];
    const payerPhone  = meta['PhoneNumber'];

    // Confirm payment
    await query(
      `UPDATE orders SET
        payment_status = 'paid',
        mpesa_receipt_number = $1,
        paid_at = NOW(),
        updated_at = NOW()
       WHERE id = $2`,
      [mpesaRef, order.id]
    );

    // Deduct stock via recipe engine
    await deductStockForOrder(order.id, order.staff_id);

    // Broadcast to POS app and kitchen
    broadcast({
      type: 'PAYMENT_CONFIRMED',
      orderId: order.id,
      mpesaRef,
      amount: paidAmount,
      tableNumber: order.table_number
    });

    logger.info(`Order ${order.id} paid. Ref: ${mpesaRef}`);

  } catch (err) {
    logger.error('Callback processing error', err);
  }
});

// GET /api/mpesa/status/:checkoutRequestId
// Poll payment status (for offline recovery)
router.get('/status/:checkoutRequestId', async (req, res) => {
  try {
    const order = await queryOne(
      `SELECT id, payment_status, mpesa_receipt_number, total_kes FROM orders
       WHERE mpesa_checkout_request_id = $1`,
      [req.params.checkoutRequestId]
    );

    if (!order) return res.status(404).json({ error: 'Not found' });
    res.json(order);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mpesa/query - query status from Safaricom directly
router.post('/query', async (req, res) => {
  try {
    const { checkoutRequestId } = req.body;
    const token = await getDarajaToken();
    const { timestamp, password } = getTimestampAndPassword();

    const response = await axios.post(
      `${DARAJA_BASE}/mpesa/stkpushquery/v1/query`,
      {
        BusinessShortCode: SHORTCODE,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId
      },
      { headers: { Authorization: `Bearer ${token}` } }
    );

    res.json(response.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
