const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const db = require('../db/init');
const { writeAudit, requireAdmin } = require('../middleware/auth');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many login attempts. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/login', loginLimiter, (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }
  const admin = db.prepare('SELECT * FROM admin_users WHERE email = ?').get(String(email).toLowerCase());
  if (!admin || admin.disabled || !bcrypt.compareSync(password, admin.password_hash)) {
    writeAudit({ actorType: 'system', action: 'login_failed', details: { email }, ip: req.ip });
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const jwtSecret = process.env.JWT_SECRET || 'aizan-jwt-secret-key-chocolate-factory-2026';
  const token = jwt.sign({ sub: admin.id, role: admin.role }, jwtSecret, {
    expiresIn: process.env.JWT_EXPIRES_IN || '8h',
  });
  writeAudit({ actorType: 'admin', actorId: admin.id, action: 'login_success', ip: req.ip });
  res.json({
    token,
    admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role },
  });
});

router.get('/me', requireAdmin, (req, res) => {
  res.json({ admin: req.admin });
});

router.post('/change-password', requireAdmin, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword || newPassword.length < 8) {
    return res.status(400).json({ error: 'currentPassword and a newPassword (min 8 chars) are required' });
  }
  const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(req.admin.id);
  if (!bcrypt.compareSync(currentPassword, admin.password_hash)) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  const hash = bcrypt.hashSync(newPassword, 12);
  db.prepare('UPDATE admin_users SET password_hash = ? WHERE id = ?').run(hash, admin.id);
  writeAudit({ actorType: 'admin', actorId: admin.id, action: 'password_changed', ip: req.ip });
  res.json({ ok: true });
});

module.exports = router;
