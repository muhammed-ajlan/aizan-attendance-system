const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/init');
const { requireAdmin, requireKiosk, writeAudit } = require('../middleware/auth');

const router = express.Router();

function serializeEmployee(row) {
  if (!row) return null;
  return {
    id: row.id,
    employeeCode: row.employee_code,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    designation: row.designation,
    storeId: row.store_id,
    status: row.status,
    enrolled: !!row.face_descriptors,
    enrolledAt: row.enrolled_at,
    photoThumbnail: row.photo_thumbnail,
    sampleCount: row.face_descriptors ? JSON.parse(row.face_descriptors).length : 0,
    shiftInTime: row.shift_in_time || '09:00',
    shiftOutTime: row.shift_out_time || '18:00',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---- Admin-facing CRUD -----------------------------------------------------

router.get('/', requireAdmin, (req, res) => {
  const { status, storeId, q } = req.query;
  let sql = 'SELECT * FROM employees WHERE 1=1';
  const params = [];
  if (status) { sql += ' AND status = ?'; params.push(status); }
  if (storeId) { sql += ' AND store_id = ?'; params.push(storeId); }
  if (q) { sql += ' AND (full_name LIKE ? OR employee_code LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
  sql += ' ORDER BY full_name ASC';
  const rows = db.prepare(sql).all(...params);
  res.json({ employees: rows.map(serializeEmployee) });
});

router.get('/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Employee not found' });
  res.json({ employee: serializeEmployee(row) });
});

router.post('/', requireAdmin, (req, res) => {
  let { employeeCode, fullName, email, phone, designation, storeId, shiftInTime, shiftOutTime } = req.body || {};
  if (!fullName || !String(fullName).trim()) {
    return res.status(400).json({ error: 'Full name is required' });
  }
  fullName = String(fullName).trim();

  if (!employeeCode || !String(employeeCode).trim()) {
    const nextNum = db.prepare('SELECT count(*) as c FROM employees').get().c + 1;
    employeeCode = `EMP-${String(nextNum).padStart(3, '0')}`;
    while (db.prepare('SELECT id FROM employees WHERE employee_code = ?').get(employeeCode)) {
      employeeCode = `EMP-${Math.floor(100 + Math.random() * 900)}`;
    }
  } else {
    employeeCode = String(employeeCode).trim();
    const existing = db.prepare('SELECT id FROM employees WHERE employee_code = ?').get(employeeCode);
    if (existing) return res.status(409).json({ error: 'employeeCode already exists' });
  }

  const id = uuidv4();
  db.prepare(`
    INSERT INTO employees (id, employee_code, full_name, email, phone, designation, store_id, shift_in_time, shift_out_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
  `).run(id, employeeCode, fullName, email || null, phone || null, designation || null, storeId || null, shiftInTime || '09:00', shiftOutTime || '18:00');

  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'employee_created', entityType: 'employee', entityId: id, details: { employeeCode, fullName, shiftInTime, shiftOutTime }, ip: req.ip });
  const row = db.prepare('SELECT * FROM employees WHERE id = ?').get(id);
  res.status(201).json({ employee: serializeEmployee(row) });
});

router.put('/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Employee not found' });

  const { fullName, email, phone, designation, storeId, status, shiftInTime, shiftOutTime } = req.body || {};
  db.prepare(`
    UPDATE employees SET
      full_name = COALESCE(?, full_name),
      email = COALESCE(?, email),
      phone = COALESCE(?, phone),
      designation = COALESCE(?, designation),
      store_id = COALESCE(?, store_id),
      shift_in_time = COALESCE(?, shift_in_time),
      shift_out_time = COALESCE(?, shift_out_time),
      status = COALESCE(?, status),
      updated_at = datetime('now')
    WHERE id = ?
  `).run(fullName, email, phone, designation, storeId, shiftInTime, shiftOutTime, status, req.params.id);

  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'employee_updated', entityType: 'employee', entityId: req.params.id, details: req.body, ip: req.ip });
  const updated = db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  res.json({ employee: serializeEmployee(updated) });
});

router.delete('/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Employee not found' });
  db.prepare('DELETE FROM employees WHERE id = ?').run(req.params.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'employee_deleted', entityType: 'employee', entityId: req.params.id, details: { fullName: row.full_name }, ip: req.ip });
  res.json({ ok: true });
});

// Enroll / re-enroll face descriptors captured client-side (admin panel runs
// face-api.js in the browser, extracts 128-d descriptors from several
// captured frames, and posts them here as plain arrays of numbers).
router.post('/:id/enroll', requireAdmin, (req, res) => {
  const { descriptors, photoThumbnail } = req.body || {};
  if (!Array.isArray(descriptors) || descriptors.length === 0) {
    return res.status(400).json({ error: 'descriptors must be a non-empty array of number arrays' });
  }
  for (const d of descriptors) {
    if (!Array.isArray(d) || d.length !== 128) {
      return res.status(400).json({ error: 'each descriptor must be an array of 128 numbers' });
    }
  }
  const row = db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Employee not found' });

  // Anti-impersonation: Check if this face matches any other enrolled employee
  function euclideanDistance(a, b) {
    let sum = 0;
    for (let i = 0; i < 128; i++) {
      const diff = a[i] - b[i];
      sum += diff * diff;
    }
    return Math.sqrt(sum);
  }

  const otherEmployees = db.prepare(`
    SELECT id, full_name, employee_code, face_descriptors
    FROM employees
    WHERE id != ? AND face_descriptors IS NOT NULL AND status = 'active'
  `).all(req.params.id);

  for (const other of otherEmployees) {
    try {
      const otherDescs = JSON.parse(other.face_descriptors);
      if (Array.isArray(otherDescs)) {
        for (const newDesc of descriptors) {
          for (const existingDesc of otherDescs) {
            const dist = euclideanDistance(newDesc, existingDesc);
            if (dist < 0.45) {
              return res.status(409).json({
                error: `Registration failed: This face is already enrolled for ${other.full_name} (${other.employee_code}). Duplicate faces are prohibited.`
              });
            }
          }
        }
      }
    } catch {}
  }

  db.prepare(`
    UPDATE employees SET face_descriptors = ?, enrolled_at = datetime('now'),
      photo_thumbnail = COALESCE(?, photo_thumbnail), updated_at = datetime('now')
    WHERE id = ?
  `).run(JSON.stringify(descriptors), photoThumbnail || null, req.params.id);

  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'employee_enrolled', entityType: 'employee', entityId: req.params.id, details: { sampleCount: descriptors.length }, ip: req.ip });
  res.json({ ok: true, sampleCount: descriptors.length });
});

router.delete('/:id/enroll', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Employee not found' });
  db.prepare(`UPDATE employees SET face_descriptors = NULL, enrolled_at = NULL WHERE id = ?`).run(req.params.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'employee_unenrolled', entityType: 'employee', entityId: req.params.id, ip: req.ip });
  res.json({ ok: true });
});

// ---- Kiosk-facing: fetch the descriptor set it needs for local matching ---
// Returns only active, enrolled employees, scoped to the kiosk's store.
// Descriptors leave the server only over an authenticated HTTPS connection
// to a credentialed kiosk device, matching the "local processing" model:
// once downloaded, all matching happens on-device.
router.get('/descriptors/sync', requireKiosk, (req, res) => {
  const rows = db.prepare(`
    SELECT id, employee_code, full_name, face_descriptors, shift_in_time, shift_out_time
    FROM employees
    WHERE status = 'active' AND face_descriptors IS NOT NULL
      AND (store_id = ? OR store_id IS NULL OR ? IS NULL)
  `).all(req.kiosk.store_id, req.kiosk.store_id);

  const employees = rows.map(r => ({
    id: r.id,
    employeeCode: r.employee_code,
    fullName: r.full_name,
    shiftInTime: r.shift_in_time || '09:00',
    shiftOutTime: r.shift_out_time || '18:00',
    descriptors: JSON.parse(r.face_descriptors),
  }));

  const kioskInfo = db.prepare(`
    SELECT k.*, s.name AS store_name, s.address AS store_address
    FROM kiosks k
    LEFT JOIN stores s ON s.id = k.store_id
    WHERE k.id = ?
  `).get(req.kiosk.id);

  res.json({
    employees,
    storeId: kioskInfo?.store_id || null,
    storeName: kioskInfo?.store_name || kioskInfo?.name || 'AIZAN CHOCOLATE FACTORY',
    kioskName: kioskInfo?.name || req.kiosk.kiosk_code,
    kioskCode: kioskInfo?.kiosk_code || req.kiosk.kiosk_code,
    generatedAt: new Date().toISOString()
  });
});

module.exports = router;
