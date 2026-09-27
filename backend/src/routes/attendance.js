const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/init');
const { requireAdmin, requireKiosk, writeAudit } = require('../middleware/auth');

const router = express.Router();
const COOLDOWN_MIN = Number(process.env.DUPLICATE_EVENT_COOLDOWN_MINUTES || 2);

function serializeEvent(row) {
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_full_name,
    employeeCode: row.employee_code,
    kioskId: row.kiosk_id,
    kioskName: row.kiosk_name,
    storeId: row.store_id,
    eventType: row.event_type,
    eventTimestamp: row.event_timestamp,
    serverReceivedAt: row.server_received_at,
    matchConfidence: row.match_confidence,
    livenessScore: row.liveness_score,
    recognitionStatus: row.recognition_status,
    syncStatus: row.sync_status,
    flaggedDuplicate: !!row.flagged_duplicate,
    shiftStatus: row.shift_status || null,
    shiftDiffMinutes: row.shift_diff_minutes || 0,
    reason: row.reason || null,
  };
}

function checkShiftAnomaly(employee, eventType, eventTimestamp) {
  const shiftIn = employee.shift_in_time || '09:00';
  const shiftOut = employee.shift_out_time || '18:00';

  const date = new Date(eventTimestamp);
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const eventMinutesOfDay = hours * 60 + minutes;

  function toMinutes(t) {
    if (!t) return 0;
    const parts = t.split(':').map(Number);
    return (parts[0] || 0) * 60 + (parts[1] || 0);
  }

  const shiftInMins = toMinutes(shiftIn);
  const shiftOutMins = toMinutes(shiftOut);

  let shiftStatus = 'on_time';
  let diffMinutes = 0;
  let message = null;
  const timeStr = `${String(hours).padStart(2,'0')}:${String(minutes).padStart(2,'0')}`;

  if (eventType === 'check_in') {
    // Buffer: 15 minutes grace period. If arriving > 15 minutes after shift in-time, flag as late.
    const lateDiff = eventMinutesOfDay - shiftInMins;
    if (lateDiff > 15) {
      shiftStatus = 'late_check_in';
      diffMinutes = lateDiff;
      const h = Math.floor(lateDiff / 60);
      const m = lateDiff % 60;
      const delayText = h > 0 ? `${h}h ${m}m` : `${m} mins`;
      message = `Arrived ${delayText} late (Scheduled: ${shiftIn}, Punched: ${timeStr})`;
    }
  } else if (eventType === 'check_out') {
    // If leaving > 60 minutes after scheduled shift out-time or > 60 mins early
    const lateDiff = eventMinutesOfDay - shiftOutMins;
    const earlyDiff = shiftOutMins - eventMinutesOfDay;

    if (lateDiff > 60) {
      shiftStatus = 'late_check_out';
      diffMinutes = lateDiff;
      const h = Math.floor(lateDiff / 60);
      const m = lateDiff % 60;
      const delayText = h > 0 ? `${h}h ${m}m` : `${m} mins`;
      message = `Checked out ${delayText} overtime (Scheduled: ${shiftOut}, Punched: ${timeStr})`;
    } else if (earlyDiff > 60 && eventMinutesOfDay >= shiftInMins) {
      shiftStatus = 'early_check_out';
      diffMinutes = earlyDiff;
      const h = Math.floor(earlyDiff / 60);
      const m = earlyDiff % 60;
      const earlyText = h > 0 ? `${h}h ${m}m` : `${m} mins`;
      message = `Left ${earlyText} early (Scheduled: ${shiftOut}, Punched: ${timeStr})`;
    }
  }

  return { shiftStatus, diffMinutes, message };
}

/**
 * Cross-checks attendance records for an employee on a given date by both
 * employee_id AND employee full_name (case-insensitive, trimmed).
 * Guarantees that only ONE check-in and ONE check-out can exist per day per name,
 * whether recorded by kiosk face recognition or entered manually by the owner.
 */
function getEmployeeDayAttendance(employeeId, eventTimestamp) {
  const targetDate = String(eventTimestamp).slice(0, 10);
  const employee = db.prepare('SELECT id, full_name, store_id FROM employees WHERE id = ?').get(employeeId);
  const cleanName = employee ? (employee.full_name || '').trim().toLowerCase() : '';

  const rows = db.prepare(`
    SELECT
      ae.id,
      ae.event_type,
      ae.event_timestamp,
      ae.recognition_status,
      ae.shift_status,
      ae.employee_id,
      e.full_name AS employee_full_name
    FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    WHERE (ae.employee_id = ? OR LOWER(TRIM(e.full_name)) = ?)
      AND date(ae.event_timestamp) = date(?)
    ORDER BY ae.event_timestamp ASC
  `).all(employeeId, cleanName, targetDate);

  const inEvents = rows.filter(r => r.event_type === 'check_in');
  const outEvents = rows.filter(r => r.event_type === 'check_out');

  return {
    targetDate,
    employee,
    employeeName: employee ? employee.full_name : 'Staff Member',
    inCount: inEvents.length,
    outCount: outEvents.length,
    hasCheckedIn: inEvents.length > 0,
    hasCheckedOut: outEvents.length > 0,
    firstCheckIn: inEvents[0] || null,
    lastCheckOut: outEvents[outEvents.length - 1] || null,
    allEvents: rows,
  };
}

/**
 * Insert one attendance event with idempotency + duplicate-punch protection.
 * Returns { event, wasDuplicate }.
 */
function insertEvent(kiosk, payload) {
  const {
    eventClientId, employeeId, eventType, eventTimestamp,
    matchConfidence, livenessScore, sessionId, deviceMeta,
    reason,
  } = payload;

  if (!eventClientId || !employeeId || !eventType || !eventTimestamp) {
    const err = new Error('eventClientId, employeeId, eventType and eventTimestamp are required');
    err.status = 400;
    throw err;
  }
  if (!['check_in', 'check_out', 'auto'].includes(eventType)) {
    const err = new Error('eventType must be check_in, check_out, or auto');
    err.status = 400;
    throw err;
  }

  // Idempotency: if the kiosk retries a submission (e.g. after a flaky
  // connection), don't create a second row.
  const existing = db.prepare('SELECT * FROM attendance_events WHERE event_client_id = ?').get(eventClientId);
  if (existing) {
    return { event: existing, wasDuplicate: false, deduped: true };
  }

  const employee = db.prepare('SELECT * FROM employees WHERE id = ?').get(employeeId);
  if (!employee) {
    const err = new Error('Unknown employeeId');
    err.status = 404;
    throw err;
  }

  // Duplicate protection: Cross-check strict Once-Per-Day Check-in & Check-out by ID & Name
  const dayStatus = getEmployeeDayAttendance(employeeId, eventTimestamp);

  // Auto-resolve eventType if 'auto':
  if (eventType === 'auto') {
    if (!dayStatus.hasCheckedIn) {
      eventType = 'check_in';
    } else if (!dayStatus.hasCheckedOut) {
      // If checked in less than 5 minutes ago and not forceCheckout, do not accidentally check out
      const inMs = new Date(dayStatus.firstCheckIn.event_timestamp).getTime();
      const nowMs = new Date(eventTimestamp).getTime();
      if ((nowMs - inMs) < 5 * 60 * 1000 && !payload.forceCheckout) {
        return {
          alreadyDone: true,
          alreadyCheckedIn: true,
          alreadyCheckedOut: false,
          firstCheckInTime: dayStatus.firstCheckIn.event_timestamp,
          lastCheckOutTime: null,
          message: 'Already done, see you tomorrow on correct time.'
        };
      }
      eventType = 'check_out';
    } else {
      // Both check-in and check-out already done today
      return {
        alreadyDone: true,
        alreadyCheckedIn: true,
        alreadyCheckedOut: true,
        firstCheckInTime: dayStatus.firstCheckIn.event_timestamp,
        lastCheckOutTime: dayStatus.lastCheckOut.event_timestamp,
        message: 'Already done, see you tomorrow on correct time.'
      };
    }
  }

  // Strict cross-check: Check-in can be done ONCE at a day per name
  if (eventType === 'check_in') {
    if (dayStatus.hasCheckedIn) {
      return {
        alreadyDone: true,
        alreadyCheckedIn: true,
        alreadyCheckedOut: dayStatus.hasCheckedOut,
        firstCheckInTime: dayStatus.firstCheckIn.event_timestamp,
        lastCheckOutTime: dayStatus.lastCheckOut ? dayStatus.lastCheckOut.event_timestamp : null,
        message: 'Already done, see you tomorrow on correct time.'
      };
    }
  }

  // Strict cross-check: Check-out can be done ONCE at a day per name
  if (eventType === 'check_out') {
    if (dayStatus.hasCheckedOut) {
      return {
        alreadyDone: true,
        alreadyCheckedOut: true,
        alreadyCheckedIn: dayStatus.hasCheckedIn,
        lastCheckOutTime: dayStatus.lastCheckOut.event_timestamp,
        firstCheckInTime: dayStatus.firstCheckIn ? dayStatus.firstCheckIn.event_timestamp : null,
        message: 'Already done, see you tomorrow on correct time.'
      };
    }
    if (!dayStatus.hasCheckedIn && !payload.forceCheckout) {
      return {
        noCheckIn: true,
        message: 'No check-in found for today. Please check in first.'
      };
    }
  }

  // Duplicate-punch protection for rapid double taps within cooldown window
  const cutoff = new Date(new Date(eventTimestamp).getTime() - COOLDOWN_MIN * 60000).toISOString();
  const recent = db.prepare(`
    SELECT ae.* FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    WHERE (ae.employee_id = ? OR LOWER(TRIM(e.full_name)) = LOWER(TRIM(?)))
      AND ae.event_type = ? AND ae.event_timestamp >= ?
    ORDER BY ae.event_timestamp DESC LIMIT 1
  `).get(employeeId, employee.full_name, eventType, cutoff);

  if (recent) {
    return {
      alreadyDone: true,
      alreadyCheckedIn: eventType === 'check_in',
      alreadyCheckedOut: eventType === 'check_out',
      firstCheckInTime: dayStatus.firstCheckIn?.event_timestamp || recent.event_timestamp,
      lastCheckOutTime: dayStatus.lastCheckOut?.event_timestamp || recent.event_timestamp,
      message: 'Already done, see you tomorrow on correct time.'
    };
  }

  const recognitionStatus = matchConfidence != null && matchConfidence < (Number(process.env.FACE_MATCH_THRESHOLD || 0.5))
    ? 'low_confidence' : 'matched';

  const { shiftStatus, diffMinutes, message } = checkShiftAnomaly(employee, eventType, eventTimestamp);

  const id = uuidv4();
  db.prepare(`
    INSERT INTO attendance_events (
      id, event_client_id, employee_id, kiosk_id, store_id, event_type,
      event_timestamp, match_confidence, liveness_score, recognition_status,
      sync_status, session_id, device_meta, flagged_duplicate,
      shift_status, shift_diff_minutes, reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?, 0, ?, ?, ?)
  `).run(
    id, eventClientId, employeeId, kiosk.id, kiosk.store_id, eventType,
    eventTimestamp, matchConfidence ?? null, livenessScore ?? null, recognitionStatus,
    sessionId || null, deviceMeta ? JSON.stringify(deviceMeta) : null,
    shiftStatus, diffMinutes, reason || null
  );

  // If buffer exceeded (> 1hr) or reason provided, create notification for admin panel
  if (message && shiftStatus !== 'on_time') {
    const notifId = uuidv4();
    const fullMsg = reason ? `${message} (Reason: "${reason}")` : message;
    db.prepare(`
      INSERT INTO admin_notifications (
        id, type, employee_id, employee_name, employee_code, event_type,
        event_timestamp, shift_time, diff_minutes, message, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      notifId, shiftStatus, employee.id, employee.full_name, employee.employee_code,
      eventType, eventTimestamp, eventType === 'check_in' ? (employee.shift_in_time || '09:00') : (employee.shift_out_time || '18:00'),
      diffMinutes, fullMsg, reason || null
    );
  }

  const row = db.prepare('SELECT * FROM attendance_events WHERE id = ?').get(id);
  return { event: row, wasDuplicate: false, deduped: false, shiftStatus };
}

/**
 * Calculates a LeetCode-style monthly attendance streak plan for an employee.
 * Each day has an inStatus and outStatus:
 * 'green' = on-time
 * 'yellow' = early or late (outside buffer)
 * 'blank' = absent / not recorded
 */
function getEmployeeMonthlyStreak(employeeId, monthStr) {
  const now = new Date();
  const yearMonth = monthStr || now.toISOString().slice(0, 7); // 'YYYY-MM'
  const [year, monthNum] = yearMonth.split('-').map(Number);
  const totalDaysInMonth = new Date(year, monthNum, 0).getDate();
  const todayDateStr = now.toISOString().slice(0, 10);

  const startMonth = `${yearMonth}-01`;
  const endMonth = `${yearMonth}-${String(totalDaysInMonth).padStart(2, '0')}`;

  const events = db.prepare(`
    SELECT event_type, event_timestamp, shift_status, shift_diff_minutes, reason
    FROM attendance_events
    WHERE employee_id = ? AND date(event_timestamp) BETWEEN date(?) AND date(?)
    ORDER BY event_timestamp ASC
  `).all(employeeId, startMonth, endMonth);

  const dayEvents = {};
  for (const ev of events) {
    const dStr = ev.event_timestamp.slice(0, 10);
    if (!dayEvents[dStr]) dayEvents[dStr] = [];
    dayEvents[dStr].push(ev);
  }

  const days = [];
  let daysPresent = 0;

  const emp = db.prepare('SELECT shift_in_time, shift_out_time FROM employees WHERE id = ?').get(employeeId);
  const shiftIn = emp?.shift_in_time || '09:00';
  const shiftOut = emp?.shift_out_time || '18:00';
  const [sInH, sInM] = shiftIn.split(':').map(Number);
  const shiftInMinutes = (sInH || 9) * 60 + (sInM || 0);
  const [sOutH, sOutM] = shiftOut.split(':').map(Number);
  const shiftOutMinutes = (sOutH || 18) * 60 + (sOutM || 0);

  for (let day = 1; day <= totalDaysInMonth; day++) {
    const dayStr = `${yearMonth}-${String(day).padStart(2, '0')}`;
    const dayEvs = dayEvents[dayStr] || [];

    const checkIns = dayEvs.filter(e => e.event_type === 'check_in');
    const checkOuts = dayEvs.filter(e => e.event_type === 'check_out');

    let inStatus = 'blank';
    let inTime = null;
    let inReason = null;

    let outStatus = 'blank';
    let outTime = null;
    let outReason = null;

    if (checkIns.length > 0) {
      daysPresent++;
      const firstIn = checkIns[0];
      inTime = firstIn.event_timestamp;
      inReason = firstIn.reason || null;

      const inDate = new Date(firstIn.event_timestamp);
      const inMins = inDate.getHours() * 60 + inDate.getMinutes();

      let isLate = (firstIn.shift_status === 'late_check_in') || (firstIn.reason != null);
      if (!isLate && (inMins > shiftInMinutes + 15)) {
        isLate = true;
      }

      if (isLate || firstIn.shift_status === 'early_check_in') {
        inStatus = 'yellow';
      } else {
        inStatus = 'green';
      }
    }

    if (checkOuts.length > 0) {
      const lastOut = checkOuts[checkOuts.length - 1];
      outTime = lastOut.event_timestamp;
      outReason = lastOut.reason || null;

      const outDate = new Date(lastOut.event_timestamp);
      const outMins = outDate.getHours() * 60 + outDate.getMinutes();

      let isEarlyOut = (lastOut.shift_status === 'early_check_out') || (lastOut.reason != null);
      if (!isEarlyOut && (outMins < shiftOutMinutes - 15)) {
        isEarlyOut = true;
      }

      if (isEarlyOut || lastOut.shift_status === 'late_check_out') {
        outStatus = 'yellow';
      } else {
        outStatus = 'green';
      }
    }

    const isToday = (dayStr === todayDateStr);
    const isFuture = (dayStr > todayDateStr);

    days.push({
      day,
      date: dayStr,
      isToday,
      isFuture,
      inStatus,
      inTime,
      inReason,
      outStatus,
      outTime,
      outReason
    });
  }

  let currentStreak = 0;
  const currentDayNum = (yearMonth === todayDateStr.slice(0, 7)) ? Number(todayDateStr.slice(8, 10)) : totalDaysInMonth;
  for (let d = currentDayNum; d >= 1; d--) {
    const dayData = days[d - 1];
    if (dayData && dayData.inStatus !== 'blank') {
      currentStreak++;
    } else {
      if (d === currentDayNum && dayData && dayData.isToday) {
        continue;
      }
      break;
    }
  }

  return {
    yearMonth,
    daysInMonth: totalDaysInMonth,
    daysPresent,
    currentStreak,
    days
  };
}

// ---- Kiosk: get employee streak plan -------------------------------------
router.get('/streak/:employeeId', (req, res) => {
  try {
    const streak = getEmployeeMonthlyStreak(req.params.employeeId, req.query.month);
    res.json({ streak });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Kiosk: today's status for an employee ------------------------------
router.get('/today-status/:employeeId', requireKiosk, (req, res) => {
  const { employeeId } = req.params;
  const now = new Date();
  const dayStatus = getEmployeeDayAttendance(employeeId, now.toISOString());

  res.json({
    status: dayStatus.hasCheckedOut ? 'checked_out' : (dayStatus.hasCheckedIn ? 'checked_in' : 'none'),
    hasCheckedIn: dayStatus.hasCheckedIn,
    hasCheckedOut: dayStatus.hasCheckedOut,
    alreadyDone: dayStatus.hasCheckedIn && dayStatus.hasCheckedOut,
    firstCheckInTime: dayStatus.firstCheckIn ? dayStatus.firstCheckIn.event_timestamp : null,
    lastCheckOutTime: dayStatus.lastCheckOut ? dayStatus.lastCheckOut.event_timestamp : null,
    today: dayStatus.targetDate
  });
});

// ---- Kiosk: submit a single event in real time --------------------------
router.post('/', requireKiosk, (req, res) => {
  try {
    const employeeId = req.body?.employeeId;
    const result = insertEvent(req.kiosk, req.body || {});
    const streak = employeeId ? getEmployeeMonthlyStreak(employeeId) : null;

    if (result.alreadyDone || result.alreadyCheckedIn || result.alreadyCheckedOut) {
      return res.status(200).json({
        ok: true,
        alreadyDone: true,
        alreadyCheckedIn: !!result.alreadyCheckedIn,
        alreadyCheckedOut: !!result.alreadyCheckedOut,
        firstCheckInTime: result.firstCheckInTime || null,
        lastCheckOutTime: result.lastCheckOutTime || null,
        message: 'Already done, see you tomorrow on correct time.',
        streak
      });
    }

    if (result.noCheckIn) {
      return res.status(400).json({
        ok: false,
        error: result.message || 'No check-in found for today. Please check in first.'
      });
    }

    res.status(result.deduped ? 200 : 201).json({
      ok: true,
      duplicatePunch: false,
      alreadyReceived: result.deduped,
      eventId: result.event?.id,
      eventType: result.event?.event_type || 'check_in',
      shiftStatus: result.shiftStatus,
      streak
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ---- Kiosk: batch-submit a queue of events accumulated while offline ----
router.post('/batch', requireKiosk, (req, res) => {
  const { events } = req.body || {};
  if (!Array.isArray(events) || events.length === 0) {
    return res.status(400).json({ error: 'events must be a non-empty array' });
  }
  const results = [];
  for (const evt of events) {
    try {
      const r = insertEvent(req.kiosk, evt);
      results.push({ eventClientId: evt.eventClientId, ok: true, duplicatePunch: r.wasDuplicate, alreadyReceived: r.deduped });
    } catch (err) {
      results.push({ eventClientId: evt.eventClientId, ok: false, error: err.message });
    }
  }
  writeAudit({ actorType: 'kiosk', actorId: req.kiosk.id, action: 'batch_sync', details: { count: events.length }, ip: req.ip });
  res.json({ results });
});

// ---- Admin: query attendance -------------------------------------------
router.get('/', requireAdmin, (req, res) => {
  const { employeeId, storeId, kioskId, from, to, status, limit } = req.query;
  let sql = `
    SELECT ae.*, e.full_name AS employee_full_name, e.employee_code AS employee_code,
           COALESCE(k.name, 'Admin Terminal') AS kiosk_name
    FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    LEFT JOIN kiosks k ON k.id = ae.kiosk_id
    WHERE 1=1
  `;
  const params = [];
  if (employeeId && employeeId !== 'all') { sql += ' AND ae.employee_id = ?'; params.push(employeeId); }
  if (storeId && storeId !== 'all') { sql += ' AND (ae.store_id = ? OR e.store_id = ?)'; params.push(storeId, storeId); }
  if (kioskId) { sql += ' AND ae.kiosk_id = ?'; params.push(kioskId); }
  if (from) { sql += ' AND ae.event_timestamp >= ?'; params.push(from); }
  if (to) { sql += ' AND ae.event_timestamp <= ?'; params.push(to); }
  if (status) { sql += ' AND ae.recognition_status = ?'; params.push(status); }
  sql += ' ORDER BY ae.event_timestamp DESC LIMIT ?';
  params.push(Math.min(Number(limit) || 200, 1000));

  const rows = db.prepare(sql).all(...params);
  res.json({ events: rows.map(serializeEvent) });
});

// ---- Admin: manual correction / attendance entry (e.g. missed punch) ----
router.post('/manual', requireAdmin, (req, res) => {
  let { employeeId, kioskId, eventType, eventTimestamp, reason, storeId } = req.body || {};
  if (!employeeId || !eventType || !eventTimestamp) {
    return res.status(400).json({ error: 'employeeId, eventType and eventTimestamp are required' });
  }
  const employee = db.prepare('SELECT * FROM employees WHERE id = ?').get(employeeId);
  if (!employee) return res.status(404).json({ error: 'Employee not found' });

  // Cross-check: strictly ONE check-in and ONE check-out per day per name
  const dayStatus = getEmployeeDayAttendance(employeeId, eventTimestamp);

  if (eventType === 'check_in' && dayStatus.hasCheckedIn) {
    return res.status(400).json({
      error: `Attendance check-in already recorded for ${employee.full_name} on ${dayStatus.targetDate}. Only one check-in is allowed per day per name.`
    });
  }

  if (eventType === 'check_out' && dayStatus.hasCheckedOut) {
    return res.status(400).json({
      error: `Attendance check-out already recorded for ${employee.full_name} on ${dayStatus.targetDate}. Only one check-out is allowed per day per name.`
    });
  }

  let kiosk = null;
  if (kioskId) {
    kiosk = db.prepare('SELECT * FROM kiosks WHERE id = ?').get(kioskId);
  }
  if (!kiosk) {
    const targetStore = storeId || employee.store_id;
    kiosk = db.prepare('SELECT * FROM kiosks WHERE store_id = ? OR 1=1 ORDER BY store_id = ? DESC LIMIT 1')
      .get(targetStore, targetStore);
  }

  const assignedStoreId = storeId || employee.store_id || kiosk?.store_id || null;
  const assignedKioskId = kiosk ? kiosk.id : uuidv4();
  const cleanReason = reason && String(reason).trim() ? String(reason).trim() : 'Manual punch by owner';

  const { shiftStatus, diffMinutes } = checkShiftAnomaly(employee, eventType, eventTimestamp);

  const id = uuidv4();
  db.prepare(`
    INSERT INTO attendance_events (
      id, event_client_id, employee_id, kiosk_id, store_id, event_type,
      event_timestamp, recognition_status, sync_status, shift_status, shift_diff_minutes, reason, device_meta
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual_override', 'synced', ?, ?, ?, ?)
  `).run(
    id, uuidv4(), employeeId, assignedKioskId, assignedStoreId, eventType,
    eventTimestamp, shiftStatus, diffMinutes, cleanReason,
    JSON.stringify({ reason: cleanReason, enteredBy: req.admin.email })
  );

  writeAudit({
    actorType: 'admin', actorId: req.admin.id, action: 'manual_attendance_entry',
    entityType: 'attendance_event', entityId: id,
    details: { employeeId, employeeName: employee.full_name, eventType, eventTimestamp, reason: cleanReason }, ip: req.ip
  });

  const row = db.prepare(`
    SELECT ae.*, e.full_name AS employee_full_name, e.employee_code AS employee_code,
           COALESCE(k.name, 'Admin Terminal') AS kiosk_name
    FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    LEFT JOIN kiosks k ON k.id = ae.kiosk_id
    WHERE ae.id = ?
  `).get(id);

  res.status(201).json({ ok: true, eventId: id, event: serializeEvent(row) });
});

// ---- Admin: edit punch (modify timestamp, event type, reason, status) ----
router.put(['/events/:id', '/:id'], requireAdmin, (req, res) => {
  const row = db.prepare(`
    SELECT ae.*, e.full_name AS employee_full_name
    FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    WHERE ae.id = ?
  `).get(req.params.id);

  if (!row) return res.status(404).json({ error: 'Event not found' });

  // STRICT RULE: If attendance was given by staff via face recognition, owner CANNOT update it!
  if (row.recognition_status !== 'manual_override') {
    return res.status(403).json({
      error: `Attendance for ${row.employee_full_name} was already verified & given by the employee via face recognition. Owner cannot update attendance once given.`
    });
  }

  const { eventType, eventTimestamp, reason, shiftStatus } = req.body || {};

  // If modifying punch date or event type, cross-check that it does not collide with an already existing punch
  const targetType = eventType || row.event_type;
  const targetTimestamp = eventTimestamp || row.event_timestamp;
  const targetDate = targetTimestamp.slice(0, 10);
  const cleanName = (row.employee_full_name || '').trim().toLowerCase();

  const conflict = db.prepare(`
    SELECT ae.id, ae.event_type, ae.event_timestamp
    FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    WHERE ae.id != ?
      AND (ae.employee_id = ? OR LOWER(TRIM(e.full_name)) = ?)
      AND ae.event_type = ?
      AND date(ae.event_timestamp) = date(?)
  `).get(row.id, row.employee_id, cleanName, targetType, targetDate);

  if (conflict) {
    return res.status(400).json({
      error: `Cannot update attendance: ${targetType === 'check_in' ? 'Check-in' : 'Check-out'} already exists for ${row.employee_full_name} on ${targetDate}. Only one attendance per day per name is allowed.`
    });
  }

  // Cross-check: if attempting to change eventType on a record where that punch is already recorded/given
  if (eventType && eventType !== row.event_type) {
    const existingForTarget = db.prepare(`
      SELECT ae.id FROM attendance_events ae
      JOIN employees e ON e.id = ae.employee_id
      WHERE (ae.employee_id = ? OR LOWER(TRIM(e.full_name)) = ?)
        AND ae.event_type = ?
        AND date(ae.event_timestamp) = date(?)
    `).get(row.employee_id, cleanName, eventType, targetDate);

    if (existingForTarget) {
      return res.status(400).json({
        error: `Cannot change punch type: ${eventType === 'check_in' ? 'Check-in' : 'Check-out'} already recorded for ${row.employee_full_name} on ${targetDate}.`
      });
    }
  }

  db.prepare(`
    UPDATE attendance_events SET
      event_type = COALESCE(?, event_type),
      event_timestamp = COALESCE(?, event_timestamp),
      reason = COALESCE(?, reason),
      shift_status = COALESCE(?, shift_status)
    WHERE id = ?
  `).run(eventType, eventTimestamp, reason, shiftStatus, req.params.id);

  writeAudit({
    actorType: 'admin', actorId: req.admin.id, action: 'attendance_event_updated',
    entityType: 'attendance_event', entityId: req.params.id, details: req.body, ip: req.ip
  });

  const updated = db.prepare(`
    SELECT ae.*, e.full_name AS employee_full_name, e.employee_code AS employee_code,
           COALESCE(k.name, 'Admin Terminal') AS kiosk_name
    FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    LEFT JOIN kiosks k ON k.id = ae.kiosk_id
    WHERE ae.id = ?
  `).get(req.params.id);

  res.json({ ok: true, event: serializeEvent(updated) });
});

// ---- Admin: delete punch ----
router.delete(['/events/:id', '/:id'], requireAdmin, (req, res) => {
  const row = db.prepare(`
    SELECT ae.*, e.full_name AS employee_full_name
    FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    WHERE ae.id = ?
  `).get(req.params.id);

  if (!row) return res.status(404).json({ error: 'Event not found' });

  // STRICT RULE: If attendance was given by staff via face recognition, owner cannot delete it!
  if (row.recognition_status !== 'manual_override') {
    return res.status(403).json({
      error: `Attendance for ${row.employee_full_name} was already verified & given by the employee via face recognition. Owner cannot delete verified attendance.`
    });
  }

  db.prepare('DELETE FROM attendance_events WHERE id = ?').run(req.params.id);
  writeAudit({
    actorType: 'admin', actorId: req.admin.id, action: 'attendance_event_deleted',
    entityType: 'attendance_event', entityId: req.params.id, details: { reason: req.body?.reason }, ip: req.ip
  });
  res.json({ ok: true });
});

router.getEmployeeMonthlyStreak = getEmployeeMonthlyStreak;
module.exports = router;
