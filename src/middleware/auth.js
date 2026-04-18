const jwt = require('jsonwebtoken');
const { queryOne } = require('../db/pool');

const requireAuth = async (req, res, next) => {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });

    const token = header.slice(7);
    const payload = jwt.verify(token, process.env.JWT_SECRET);

    // Verify session is still active
    const session = await queryOne(
      `SELECT id FROM staff_sessions WHERE id = $1 AND is_active = true`,
      [payload.sessionId]
    );
    if (!session) return res.status(401).json({ error: 'Session expired. Please login again.' });

    req.staffId = payload.staffId;
    req.sessionId = payload.sessionId;
    req.role = payload.role;
    next();
  } catch (err) {
    if (err.name === 'JsonWebTokenError') return res.status(401).json({ error: 'Invalid token' });
    if (err.name === 'TokenExpiredError') return res.status(401).json({ error: 'Token expired' });
    next(err);
  }
};

const requireOwner = (req, res, next) => {
  if (req.role !== 'owner') return res.status(403).json({ error: 'Owner access required' });
  next();
};

module.exports = { requireAuth, requireOwner };
