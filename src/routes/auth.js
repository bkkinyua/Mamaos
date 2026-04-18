const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { query, queryOne } = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// POST /api/auth/login
// Body: { staffId, pin }
router.post('/login', async (req, res) => {
  try {
    const { staffId, pin } = req.body;
    if (!staffId || !pin) return res.status(400).json({ error: 'staffId and pin required' });

    const staff = await queryOne('SELECT * FROM staff WHERE id = $1 AND is_active = true', [staffId]);
    if (!staff) return res.status(401).json({ error: 'Staff not found' });

    const valid = await bcrypt.compare(String(pin), staff.pin_hash);
    if (!valid) return res.status(401).json({ error: 'Wrong PIN' });

    // Close any existing active sessions for this staff on this device
    const deviceId = req.headers['x-device-id'] || 'default';
    await query(
      `UPDATE staff_sessions SET is_active = false, ended_at = NOW()
       WHERE staff_id = $1 AND device_id = $2 AND is_active = true`,
      [staff.id, deviceId]
    );

    // Create new session
    const session = await queryOne(
      `INSERT INTO staff_sessions (staff_id, device_id, started_at, last_active_at, is_active)
       VALUES ($1, $2, NOW(), NOW(), true) RETURNING id`,
      [staff.id, deviceId]
    );

    // Sign JWT
    const token = jwt.sign(
      { staffId: staff.id, sessionId: session.id, role: staff.role },
      process.env.JWT_SECRET,
      { expiresIn: '12h' }
    );

    res.json({
      token,
      staff: {
        id: staff.id,
        name: staff.name,
        role: staff.role,
        sessionId: session.id
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/auth/staff-list
// Returns all active staff (name + id only, no PINs) for the login screen
router.get('/staff-list', async (_req, res) => {
  try {
    const result = await query(
      `SELECT id, name, role FROM staff WHERE is_active = true ORDER BY role, name`
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/logout
router.post('/logout', requireAuth, async (req, res) => {
  try {
    await query(
      `UPDATE staff_sessions SET is_active = false, ended_at = NOW() WHERE id = $1`,
      [req.sessionId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/heartbeat - keep session alive
router.post('/heartbeat', requireAuth, async (req, res) => {
  await query(
    `UPDATE staff_sessions SET last_active_at = NOW() WHERE id = $1`,
    [req.sessionId]
  );
  res.json({ ok: true });
});

// POST /api/auth/verify-pin - re-verify for sensitive actions
router.post('/verify-pin', requireAuth, async (req, res) => {
  try {
    const { pin } = req.body;
    const staff = await queryOne('SELECT pin_hash FROM staff WHERE id = $1', [req.staffId]);
    const valid = await bcrypt.compare(String(pin), staff.pin_hash);
    res.json({ valid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/staff - create new staff (owner only)
router.post('/staff', requireAuth, async (req, res) => {
  try {
    if (req.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
    const { name, role, pin } = req.body;
    if (!name || !pin || pin.length !== 4) return res.status(400).json({ error: 'name and 4-digit pin required' });
    const pinHash = await bcrypt.hash(String(pin), 10);
    const staff = await queryOne(
      `INSERT INTO staff (name, role, pin_hash) VALUES ($1, $2, $3) RETURNING id, name, role`,
      [name, role || 'staff', pinHash]
    );
    res.json(staff);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
