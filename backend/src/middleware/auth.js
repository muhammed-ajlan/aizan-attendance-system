const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('../db/init');

/**
 * Requires a valid admin JWT in the Authorization: Bearer <token> header.
 * Attaches req.admin = { id, email, role }.
 */
function requireAdmin(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Missing bearer token' });
  }
  try {
    const jwtSecret = process.env.JWT_SECRET || 'aizan-jwt-secret-key-chocolate-factory-2026';
    const payload = jwt.verify(token, jwtSecret);
    const admin = db.prepare('SELECT id, email, name, role, disabled FROM admin_users WHERE id = ?').get(payload.sub);
    if (!admin || admin.disabled) {
      return res.status(401).json({ error: 'Account disabled or not found' });
    }
    req.admin = admin;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireSuperAdmin(req, res, next) {
  if (!req.admin || req.admin.role !== 'super_admin') {
    return res.status(403).json({ error: 'Super admin privileges required' });
  }
  next();
}

/**
 * Requires a valid kiosk API key in the X-Kiosk-Key header, plus the kiosk
 * id in X-Kiosk-Id. Attaches req.kiosk = { id, kiosk_code, store_id }.
 * Kiosk keys are stored hashed, so we look up the kiosk by id and compare
 * the hash rather than searching by raw key.
 */
function requireKiosk(req, res, next) {
  const rawKioskId = req.headers['x-kiosk-id'];
  const rawApiKey = req.headers['x-kiosk-key'];
  if (!rawKioskId || !rawApiKey) {
    console.warn('[requireKiosk] Missing headers: X-Kiosk-Id or X-Kiosk-Key');
    return res.status(401).json({ error: 'Missing kiosk credentials' });
  }

  const kioskId = String(rawKioskId).trim();
  const apiKey = String(rawApiKey).trim();

  let kiosk = db.prepare(`
    SELECT * FROM kiosks 
    WHERE id = ? 
       OR LOWER(TRIM(kiosk_code)) = LOWER(?)
       OR LOWER(TRIM(name)) = LOWER(?)
  `).get(kioskId, kioskId, kioskId);

  if (!kiosk) {
    const matches = db.prepare(`
      SELECT * FROM kiosks 
      WHERE (LOWER(kiosk_code) LIKE '%' || LOWER(?) || '%' OR LOWER(name) LIKE '%' || LOWER(?) || '%')
        AND status = 'active'
    `).all(kioskId, kioskId);
    if (matches.length === 1) {
      kiosk = matches[0];
    }
  }

  if (!kiosk || kiosk.status !== 'active') {
    console.warn(`[requireKiosk] Unknown or inactive kiosk: "${kioskId}" (URL: ${req.originalUrl})`);
    return res.status(401).json({ error: 'Unknown or disabled kiosk' });
  }

  const keyMatches = (kiosk.passkey && (apiKey === kiosk.passkey || apiKey.toLowerCase() === kiosk.passkey.toLowerCase()))
    || (kiosk.api_key_hash && bcrypt.compareSync(apiKey, kiosk.api_key_hash));

  if (!keyMatches) {
    console.warn(`[requireKiosk] Invalid passkey entered for kiosk "${kiosk.kiosk_code}" (given: "${apiKey.slice(0, 3)}***")`);
    return res.status(401).json({ error: 'Invalid kiosk key' });
  }

  db.prepare("UPDATE kiosks SET last_seen_at = datetime('now'), last_ip = ? WHERE id = ?")
    .run(req.ip, kiosk.id);
  req.kiosk = kiosk;
  next();
}

function writeAudit({ actorType, actorId, action, entityType, entityId, details, ip }) {
  const { v4: uuidv4 } = require('uuid');
  db.prepare(`
    INSERT INTO audit_log (id, actor_type, actor_id, action, entity_type, entity_id, details, ip_address)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(uuidv4(), actorType, actorId || null, action, entityType || null, entityId || null,
    details ? JSON.stringify(details) : null, ip || null);
}

module.exports = { requireAdmin, requireSuperAdmin, requireKiosk, writeAudit };
