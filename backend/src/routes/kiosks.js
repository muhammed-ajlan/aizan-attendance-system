const express = require('express');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db/init');
const { requireAdmin, requireKiosk, writeAudit } = require('../middleware/auth');

const router = express.Router();

function serializeKiosk(row) {
  return {
    id: row.id,
    kioskCode: row.kiosk_code,
    name: row.name,
    storeId: row.store_id,
    status: row.status,
    passkey: row.passkey || null,
    appVersion: row.app_version,
    lastSeenAt: row.last_seen_at,
    lastIp: row.last_ip,
    online: row.last_seen_at ? (Date.now() - new Date(row.last_seen_at + 'Z').getTime()) < 5 * 60 * 1000 : false,
    createdAt: row.created_at,
  };
}

router.get('/', requireAdmin, (req, res) => {
  const { storeId } = req.query;
  let sql = 'SELECT * FROM kiosks WHERE 1=1';
  const params = [];
  if (storeId && storeId !== 'all') {
    sql += ' AND store_id = ?';
    params.push(storeId);
  }
  sql += ' ORDER BY name ASC';
  const rows = db.prepare(sql).all(...params);
  res.json({ kiosks: rows.map(serializeKiosk) });
});

// Register a new kiosk with human-readable passkey and secure hash
router.post('/', requireAdmin, (req, res) => {
  const { kioskCode, name, storeId, customPasskey } = req.body || {};
  if (!kioskCode || !name) return res.status(400).json({ error: 'kioskCode and name are required' });
  const existing = db.prepare('SELECT id FROM kiosks WHERE kiosk_code = ?').get(kioskCode);
  if (existing) return res.status(409).json({ error: 'kioskCode already exists' });

  const id = uuidv4();
  const passkey = customPasskey ? String(customPasskey).trim() : `aizan${Math.floor(1000 + Math.random() * 9000)}`;
  const apiKeyHash = bcrypt.hashSync(passkey, 10);
  db.prepare(`
    INSERT INTO kiosks (id, kiosk_code, name, store_id, api_key_hash, passkey, status)
    VALUES (?, ?, ?, ?, ?, ?, 'active')
  `).run(id, kioskCode, name, storeId || null, apiKeyHash, passkey);

  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'kiosk_registered', entityType: 'kiosk', entityId: id, details: { kioskCode, name }, ip: req.ip });
  res.status(201).json({ kiosk: serializeKiosk({ id, kiosk_code: kioskCode, name, store_id: storeId, status: 'active', passkey }), passkey, kioskId: id });
});

// Generate / reset readable kiosk password
router.post('/:id/generate-password', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM kiosks WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Kiosk not found' });
  const passkey = `aizan${Math.floor(1000 + Math.random() * 9000)}`;
  const apiKeyHash = bcrypt.hashSync(passkey, 10);
  db.prepare('UPDATE kiosks SET passkey = ?, api_key_hash = ? WHERE id = ?').run(passkey, apiKeyHash, row.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'kiosk_password_generated', entityType: 'kiosk', entityId: row.id, ip: req.ip });
  res.json({ ok: true, passkey });
});

router.post('/:id/set-password', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM kiosks WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Kiosk not found' });
  const { passkey } = req.body || {};
  if (!passkey || String(passkey).trim().length < 3) {
    return res.status(400).json({ error: 'Password must be at least 3 characters' });
  }
  const cleanPass = String(passkey).trim();
  const apiKeyHash = bcrypt.hashSync(cleanPass, 10);
  db.prepare('UPDATE kiosks SET passkey = ?, api_key_hash = ? WHERE id = ?').run(cleanPass, apiKeyHash, row.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'kiosk_password_updated', entityType: 'kiosk', entityId: row.id, ip: req.ip });
  res.json({ ok: true, passkey: cleanPass });
});

router.post('/:id/rotate-key', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM kiosks WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Kiosk not found' });
  const passkey = `aizan${Math.floor(1000 + Math.random() * 9000)}`;
  db.prepare('UPDATE kiosks SET passkey = ?, api_key_hash = ? WHERE id = ?').run(passkey, bcrypt.hashSync(passkey, 10), row.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'kiosk_key_rotated', entityType: 'kiosk', entityId: row.id, ip: req.ip });
  res.json({ ok: true, passkey, apiKey: passkey });
});

router.put('/:id/status', requireAdmin, (req, res) => {
  const { status } = req.body || {};
  if (!['active', 'disabled'].includes(status)) return res.status(400).json({ error: 'status must be active or disabled' });
  const row = db.prepare('SELECT * FROM kiosks WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Kiosk not found' });
  db.prepare('UPDATE kiosks SET status = ? WHERE id = ?').run(status, req.params.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'kiosk_status_changed', entityType: 'kiosk', entityId: req.params.id, details: { status }, ip: req.ip });
  res.json({ ok: true });
});

// Kiosk info: returns mapped shop/store name, kiosk details
router.get(['/info', '/me'], requireKiosk, (req, res) => {
  const kiosk = db.prepare(`
    SELECT k.*, s.name AS store_name, s.address AS store_address
    FROM kiosks k
    LEFT JOIN stores s ON s.id = k.store_id
    WHERE k.id = ?
  `).get(req.kiosk.id);

  res.json({
    ok: true,
    kioskId: kiosk.id,
    kioskCode: kiosk.kiosk_code,
    kioskName: kiosk.name,
    storeId: kiosk.store_id,
    storeName: kiosk.store_name || kiosk.name || 'AIZAN CHOCOLATE FACTORY',
    storeAddress: kiosk.store_address || '',
  });
});

// Kiosk heartbeat: reports app version + health, keeps last_seen_at fresh.
router.post('/heartbeat', requireKiosk, (req, res) => {
  const { appVersion } = req.body || {};
  if (appVersion) {
    db.prepare('UPDATE kiosks SET app_version = ? WHERE id = ?').run(appVersion, req.kiosk.id);
  }
  const kiosk = db.prepare(`
    SELECT k.*, s.name AS store_name, s.address AS store_address
    FROM kiosks k
    LEFT JOIN stores s ON s.id = k.store_id
    WHERE k.id = ?
  `).get(req.kiosk.id);

  res.json({
    ok: true,
    serverTime: new Date().toISOString(),
    kioskId: kiosk?.id || req.kiosk.id,
    kioskCode: kiosk?.kiosk_code || req.kiosk.kiosk_code,
    kioskName: kiosk?.name || req.kiosk.kiosk_code,
    storeId: kiosk?.store_id || null,
    storeName: kiosk?.store_name || kiosk?.name || 'AIZAN CHOCOLATE FACTORY',
    storeAddress: kiosk?.store_address || '',
  });
});

// Delete a kiosk
router.delete('/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM kiosks WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Kiosk not found' });
  db.prepare('DELETE FROM kiosks WHERE id = ?').run(req.params.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'kiosk_deleted', entityType: 'kiosk', entityId: req.params.id, details: { kioskCode: row.kiosk_code, name: row.name }, ip: req.ip });
  res.json({ ok: true });
});

module.exports = router;
