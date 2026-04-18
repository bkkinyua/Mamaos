require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const { createServer } = require('http');
const WebSocket = require('ws');
const cron = require('node-cron');
const logger = require('./utils/logger');

const authRoutes      = require('./routes/auth');
const menuRoutes      = require('./routes/menu');
const ordersRoutes    = require('./routes/orders');
const stockRoutes     = require('./routes/stock');
const purchasesRoutes = require('./routes/purchases');
const stocktakeRoutes = require('./routes/stocktake');
const staffRoutes     = require('./routes/staff');
const mpesaRoutes     = require('./routes/mpesa');
const dashboardRoutes = require('./routes/dashboard');
const aiRoutes        = require('./routes/ai');
const settingsRoutes  = require('./routes/settings');

const { requireAuth } = require('./middleware/auth');
const { setupWebSocket, broadcast } = require('./services/websocket');
const { checkLowStock } = require('./services/alerts');

const app = express();
const server = createServer(app);

// WebSocket for real-time order notifications
setupWebSocket(server);

// ─── Middleware ────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS?.split(',') || '*',
  credentials: true
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Rate limiting
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 200 });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });
app.use('/api', limiter);
app.use('/api/auth', authLimiter);

// Request logging
app.use((req, _res, next) => {
  logger.info(`${req.method} ${req.path}`);
  next();
});

// ─── Routes ───────────────────────────────────────────────
app.use('/api/auth',      authRoutes);
app.use('/api/mpesa',     mpesaRoutes);           // M-Pesa callback (no auth)
app.use('/api/menu',      menuRoutes);            // public for QR customer menu
app.use('/api/orders',    requireAuth, ordersRoutes);
app.use('/api/stock',     requireAuth, stockRoutes);
app.use('/api/purchases', requireAuth, purchasesRoutes);
app.use('/api/stocktake', requireAuth, stocktakeRoutes);
app.use('/api/staff',     requireAuth, staffRoutes);
app.use('/api/dashboard', requireAuth, dashboardRoutes);
app.use('/api/ai',        requireAuth, aiRoutes);
app.use('/api/settings',  requireAuth, settingsRoutes);

// Health check
app.get('/health', (_req, res) => res.json({ status: 'ok', ts: new Date() }));

// ─── Scheduled Jobs ────────────────────────────────────────
// Auto low-stock check every 30 min
cron.schedule('*/30 * * * *', async () => {
  try { await checkLowStock(); } catch (e) { logger.error('Low stock check failed', e); }
});

// Monday 7am stocktake reminder
cron.schedule('0 7 * * 1', () => {
  broadcast({ type: 'STOCKTAKE_REMINDER', message: 'Weekly stocktake is due. Please count stock.' });
  logger.info('Stocktake reminder sent');
});

// Auto-close abandoned sessions every 5 min
cron.schedule('*/5 * * * *', async () => {
  const { pool } = require('./db/pool');
  await pool.query(`
    UPDATE staff_sessions SET is_active = false, ended_at = NOW()
    WHERE is_active = true
      AND last_active_at < NOW() - INTERVAL '10 minutes'
  `);
});

// ─── Error Handler ─────────────────────────────────────────
app.use((err, _req, res, _next) => {
  logger.error('Unhandled error', { message: err.message, stack: err.stack });
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  logger.info(`MamaOS backend running on port ${PORT}`);
});

module.exports = { app, server };
