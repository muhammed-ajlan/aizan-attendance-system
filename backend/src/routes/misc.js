const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/init');
const { requireAdmin, writeAudit } = require('../middleware/auth');

const router = express.Router();

// ---- Stores ---------------------------------------------------------------
router.get('/stores', requireAdmin, (req, res) => {
  res.json({ stores: db.prepare('SELECT * FROM stores ORDER BY name ASC').all() });
});

router.post('/stores', requireAdmin, (req, res) => {
  const { name, address, timezone } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name is required' });
  const id = uuidv4();
  db.prepare('INSERT INTO stores (id, name, address, timezone) VALUES (?, ?, ?, ?)')
    .run(id, name, address || null, timezone || 'Asia/Kolkata');
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'store_created', entityType: 'store', entityId: id, details: { name }, ip: req.ip });
  res.status(201).json({ store: db.prepare('SELECT * FROM stores WHERE id = ?').get(id) });
});

router.put('/stores/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM stores WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Store not found' });
  const { name, address, timezone } = req.body || {};
  db.prepare(`
    UPDATE stores SET
      name = COALESCE(?, name),
      address = COALESCE(?, address),
      timezone = COALESCE(?, timezone)
    WHERE id = ?
  `).run(name, address, timezone, req.params.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'store_updated', entityType: 'store', entityId: req.params.id, details: req.body, ip: req.ip });
  res.json({ ok: true, store: db.prepare('SELECT * FROM stores WHERE id = ?').get(req.params.id) });
});

router.delete('/stores/:id', requireAdmin, (req, res) => {
  const count = db.prepare('SELECT COUNT(*) AS c FROM stores').get().c;
  if (count <= 1) {
    return res.status(400).json({ error: 'Cannot delete the only shop. At least one shop must remain.' });
  }
  const row = db.prepare('SELECT * FROM stores WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Store not found' });
  db.prepare('DELETE FROM stores WHERE id = ?').run(req.params.id);
  writeAudit({ actorType: 'admin', actorId: req.admin.id, action: 'store_deleted', entityType: 'store', entityId: req.params.id, details: { name: row.name }, ip: req.ip });
  res.json({ ok: true });
});

// ---- Reports ---------------------------------------------------------------

// Daily attendance summary: first check_in / last check_out per employee per day.
router.get('/reports/daily', requireAdmin, (req, res) => {
  const { date, storeId, employeeId } = req.query;
  const day = date || new Date().toISOString().slice(0, 10);
  let sql = `
    SELECT e.id AS employee_id, e.full_name, e.employee_code,
      MIN(CASE WHEN ae.event_type = 'check_in' THEN ae.event_timestamp END) AS first_check_in,
      MAX(CASE WHEN ae.event_type = 'check_out' THEN ae.event_timestamp END) AS last_check_out,
      MAX(CASE WHEN ae.event_type = 'check_in' THEN ae.id END) AS check_in_id,
      MAX(CASE WHEN ae.event_type = 'check_out' THEN ae.id END) AS check_out_id,
      MAX(CASE WHEN ae.event_type = 'check_in' THEN ae.shift_status END) AS in_shift_status,
      MAX(CASE WHEN ae.event_type = 'check_out' THEN ae.shift_status END) AS out_shift_status,
      MAX(CASE WHEN ae.event_type = 'check_in' THEN ae.recognition_status END) AS in_rec_status,
      MAX(CASE WHEN ae.event_type = 'check_out' THEN ae.recognition_status END) AS out_rec_status,
      COUNT(ae.id) AS total_events
    FROM employees e
    LEFT JOIN attendance_events ae
      ON ae.employee_id = e.id AND date(ae.event_timestamp) = date(?)
    WHERE e.status = 'active'
  `;
  const params = [day];
  if (storeId) { sql += ' AND e.store_id = ?'; params.push(storeId); }
  if (employeeId && employeeId !== 'all') { sql += ' AND e.id = ?'; params.push(employeeId); }
  sql += ' GROUP BY e.id ORDER BY e.full_name ASC';

  const rows = db.prepare(sql).all(...params);
  const report = rows.map(r => ({
    employeeId: r.employee_id,
    fullName: r.full_name,
    employeeCode: r.employee_code,
    firstCheckIn: r.first_check_in,
    lastCheckOut: r.last_check_out,
    checkInId: r.check_in_id,
    checkOutId: r.check_out_id,
    inShiftStatus: r.in_shift_status,
    outShiftStatus: r.out_shift_status,
    inRecStatus: r.in_rec_status,
    outRecStatus: r.out_rec_status,
    totalEvents: r.total_events,
    present: r.total_events > 0,
    missingPunch: r.total_events > 0 && (!r.first_check_in || !r.last_check_out),
  }));
  res.json({ date: day, report });
});

// ---- Monthly Attendance Summary Report with per-person stats & graphs ----
router.get('/reports/monthly', requireAdmin, (req, res) => {
  const { month, from, to, employeeId, storeId } = req.query;
  const now = new Date();
  const currentMonthStr = now.toISOString().slice(0, 7); // 'YYYY-MM'
  const targetMonth = month || currentMonthStr;

  let startDate, endDate;
  if (from && to) {
    startDate = from;
    endDate = to;
  } else {
    const [year, m] = targetMonth.split('-').map(Number);
    startDate = `${targetMonth}-01`;
    const lastDay = new Date(year, m, 0).getDate();
    endDate = `${targetMonth}-${String(lastDay).padStart(2, '0')}`;
  }

  let empSql = `
    SELECT id, full_name, employee_code, designation, shift_in_time, shift_out_time
    FROM employees
    WHERE status = 'active'
  `;
  const empParams = [];
  if (storeId && storeId !== 'all') {
    empSql += ' AND store_id = ?';
    empParams.push(storeId);
  }
  if (employeeId && employeeId !== 'all') {
    empSql += ' AND id = ?';
    empParams.push(employeeId);
  }
  empSql += ' ORDER BY full_name ASC';
  const employees = db.prepare(empSql).all(...empParams);

  const events = db.prepare(`
    SELECT ae.id, ae.employee_id, ae.event_type, ae.event_timestamp, ae.shift_status, ae.shift_diff_minutes
    FROM attendance_events ae
    WHERE date(ae.event_timestamp) BETWEEN date(?) AND date(?)
    ORDER BY ae.event_timestamp ASC
  `).all(startDate, endDate);

  const eventsByEmp = {};
  for (const emp of employees) {
    eventsByEmp[emp.id] = {};
  }

  for (const evt of events) {
    if (!eventsByEmp[evt.employee_id]) eventsByEmp[evt.employee_id] = {};
    const dateStr = evt.event_timestamp.slice(0, 10);
    if (!eventsByEmp[evt.employee_id][dateStr]) {
      eventsByEmp[evt.employee_id][dateStr] = [];
    }
    eventsByEmp[evt.employee_id][dateStr].push(evt);
  }

  const report = employees.map(emp => {
    const daysMap = eventsByEmp[emp.id] || {};
    const presentDays = Object.keys(daysMap).sort();
    let totalMinutesWorked = 0;
    let lateCount = 0;
    let earlyCount = 0;

    for (const d of presentDays) {
      const dayEvts = daysMap[d];
      let openIn = null;
      for (const ev of dayEvts) {
        if (ev.shift_status === 'late_check_in') lateCount++;
        if (ev.shift_status === 'early_check_out') earlyCount++;

        if (ev.event_type === 'check_in') {
          openIn = ev.event_timestamp;
        } else if (ev.event_type === 'check_out' && openIn) {
          totalMinutesWorked += (new Date(ev.event_timestamp) - new Date(openIn)) / 60000;
          openIn = null;
        }
      }
    }

    const totalHours = Math.round((totalMinutesWorked / 60) * 10) / 10;

    return {
      employeeId: emp.id,
      fullName: emp.full_name,
      employeeCode: emp.employee_code,
      designation: emp.designation,
      shiftInTime: emp.shift_in_time || '09:00',
      shiftOutTime: emp.shift_out_time || '18:00',
      totalDaysPresent: presentDays.length,
      totalHours,
      lateCount,
      earlyCount,
      presentDates: presentDays
    };
  });

  const maxDays = report.reduce((max, r) => Math.max(max, r.totalDaysPresent), 0) || 1;

  res.json({
    month: targetMonth,
    startDate,
    endDate,
    maxDays,
    report
  });
});

// Range summary (weekly/monthly): total hours estimate + event counts.
router.get('/reports/range', requireAdmin, (req, res) => {
  const { from, to, storeId, employeeId } = req.query;
  if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });

  let sql = `
    SELECT ae.employee_id, e.full_name, e.employee_code, ae.event_type, ae.event_timestamp
    FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    WHERE date(ae.event_timestamp) BETWEEN date(?) AND date(?)
  `;
  const params = [from, to];
  if (storeId && storeId !== 'all') { sql += ' AND (ae.store_id = ? OR e.store_id = ?)'; params.push(storeId, storeId); }
  if (employeeId && employeeId !== 'all') { sql += ' AND ae.employee_id = ?'; params.push(employeeId); }
  sql += ' ORDER BY ae.employee_id, ae.event_timestamp ASC';

  const rows = db.prepare(sql).all(...params);

  // Pair up check_in/check_out sequentially per employee to estimate hours worked.
  const byEmployee = {};
  for (const r of rows) {
    byEmployee[r.employee_id] ??= { fullName: r.full_name, employeeCode: r.employee_code, events: [], totalMinutes: 0, daysPresent: new Set() };
    byEmployee[r.employee_id].events.push(r);
    byEmployee[r.employee_id].daysPresent.add(r.event_timestamp.slice(0, 10));
  }
  const report = Object.entries(byEmployee).map(([employeeId, data]) => {
    let openCheckIn = null;
    let totalMinutes = 0;
    for (const evt of data.events) {
      if (evt.event_type === 'check_in') {
        openCheckIn = evt.event_timestamp;
      } else if (evt.event_type === 'check_out' && openCheckIn) {
        totalMinutes += (new Date(evt.event_timestamp) - new Date(openCheckIn)) / 60000;
        openCheckIn = null;
      }
    }
    return {
      employeeId,
      fullName: data.fullName,
      employeeCode: data.employeeCode,
      daysPresent: data.daysPresent.size,
      totalHours: Math.round((totalMinutes / 60) * 100) / 100,
      eventCount: data.events.length,
      hasUnclosedSession: openCheckIn !== null,
    };
  }).sort((a, b) => a.fullName.localeCompare(b.fullName));

  res.json({ from, to, report });
});

// ---- Export Attendance Report as Excel (.xls XML) or CSV -------------------
router.get('/reports/export', requireAdmin, (req, res) => {
  const { month, from, to, employeeId, storeId, format } = req.query;
  const now = new Date();
  const currentMonth = now.toISOString().slice(0, 7);
  const targetMonth = month || currentMonth;

  let startDate, endDate;
  if (from && to) {
    startDate = from;
    endDate = to;
  } else {
    const [y, m] = targetMonth.split('-').map(Number);
    startDate = `${targetMonth}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    endDate = `${targetMonth}-${String(lastDay).padStart(2, '0')}`;
  }

  let empSql = `SELECT id, employee_code, full_name, designation, shift_in_time, shift_out_time FROM employees WHERE status = 'active'`;
  const empParams = [];
  if (storeId && storeId !== 'all') {
    empSql += ' AND store_id = ?';
    empParams.push(storeId);
  }
  if (employeeId && employeeId !== 'all') {
    empSql += ' AND id = ?';
    empParams.push(employeeId);
  }
  empSql += ' ORDER BY full_name ASC';
  const employees = db.prepare(empSql).all(...empParams);

  const events = db.prepare(`
    SELECT employee_id, event_type, event_timestamp, shift_status, shift_diff_minutes, reason
    FROM attendance_events
    WHERE date(event_timestamp) BETWEEN date(?) AND date(?)
    ORDER BY event_timestamp ASC
  `).all(startDate, endDate);

  const eventsByEmpAndDate = {};
  for (const ev of events) {
    const dStr = ev.event_timestamp.slice(0, 10);
    const key = `${ev.employee_id}_${dStr}`;
    if (!eventsByEmpAndDate[key]) eventsByEmpAndDate[key] = [];
    eventsByEmpAndDate[key].push(ev);
  }

  // Generate list of dates
  const dates = [];
  const curr = new Date(startDate);
  const end = new Date(endDate);
  while (curr <= end) {
    dates.push(curr.toISOString().slice(0, 10));
    curr.setDate(curr.getDate() + 1);
  }

  const rows = [];
  for (const d of dates) {
    for (const emp of employees) {
      const key = `${emp.id}_${d}`;
      const dayEvts = eventsByEmpAndDate[key] || [];

      const checkIns = dayEvts.filter(e => e.event_type === 'check_in');
      const checkOuts = dayEvts.filter(e => e.event_type === 'check_out');

      const firstIn = checkIns[0] || null;
      const lastOut = checkOuts[checkOuts.length - 1] || null;

      let inTimeStr = '—';
      let outTimeStr = '—';
      let hoursWorked = 0;
      let status = 'Absent';
      let diffNotes = [];
      let reasons = [];

      if (firstIn) {
        const inDate = new Date(firstIn.event_timestamp);
        inTimeStr = inDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        if (firstIn.shift_status === 'late_check_in' || firstIn.shift_diff_minutes > 15) {
          diffNotes.push(`Late by ${firstIn.shift_diff_minutes || ''}m`);
          status = 'Late Check-In';
        } else {
          status = 'Present';
        }
        if (firstIn.reason) reasons.push(`In: ${firstIn.reason}`);
      }

      if (lastOut) {
        const outDate = new Date(lastOut.event_timestamp);
        outTimeStr = outDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        if (lastOut.shift_status === 'early_check_out') {
          diffNotes.push(`Left early by ${lastOut.shift_diff_minutes || ''}m`);
          status = (status === 'Late Check-In') ? 'Late & Early Departure' : 'Early Departure';
        }
        if (lastOut.reason) reasons.push(`Out: ${lastOut.reason}`);
      }

      if (firstIn && lastOut) {
        const diffMs = new Date(lastOut.event_timestamp) - new Date(firstIn.event_timestamp);
        if (diffMs > 0) {
          hoursWorked = Math.round((diffMs / (1000 * 60 * 60)) * 10) / 10;
        }
      } else if (firstIn && !lastOut) {
        status = 'Missing Check-Out';
      } else if (!firstIn && lastOut) {
        status = 'Missing Check-In';
      }

      rows.push({
        date: d,
        code: emp.employee_code,
        name: emp.full_name,
        designation: emp.designation || 'Staff',
        shift: `${emp.shift_in_time || '09:00'} - ${emp.shift_out_time || '18:00'}`,
        inTime: inTimeStr,
        outTime: outTimeStr,
        hours: hoursWorked > 0 ? `${hoursWorked} hrs` : '—',
        status,
        diff: diffNotes.join('; ') || 'On Time',
        reason: reasons.join('; ') || '—'
      });
    }
  }

  // Check format: CSV or Excel XML
  if (format === 'csv') {
    const csvHeader = '\uFEFF"Date","Staff ID","Full Name","Designation","Shift Hours","First In","Last Out","Hours Worked","Attendance Status","Discrepancy Note","Reason / Remarks"\r\n';
    const csvBody = rows.map(r => [
      r.date, r.code, r.name, r.designation, r.shift, r.inTime, r.outTime, r.hours, r.status, r.diff, r.reason
    ].map(val => `"${String(val).replace(/"/g, '""')}"`).join(',')).join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="AIZAN_Attendance_${targetMonth}.csv"`);
    return res.send(csvHeader + csvBody);
  }

  // Default: Styled Excel Workbook XML (.xls)
  function xmlEsc(s) {
    return String(s || '').replace(/[<>&'"]/g, c => {
      switch (c) {
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '&': return '&amp;';
        case '\'': return '&apos;';
        case '"': return '&quot;';
      }
    });
  }

  const xmlRows = rows.map(r => {
    let styleId = 'Normal';
    if (r.status === 'Present') styleId = 'Present';
    else if (r.status.includes('Late') || r.status.includes('Early')) styleId = 'Late';
    else if (r.status === 'Absent') styleId = 'Absent';

    return `
    <Row ss:AutoFitHeight="0" ss:Height="22">
      <Cell ss:StyleID="DateCell"><Data ss:Type="String">${xmlEsc(r.date)}</Data></Cell>
      <Cell ss:StyleID="CodeCell"><Data ss:Type="String">${xmlEsc(r.code)}</Data></Cell>
      <Cell ss:StyleID="NameCell"><Data ss:Type="String">${xmlEsc(r.name)}</Data></Cell>
      <Cell ss:StyleID="Normal"><Data ss:Type="String">${xmlEsc(r.designation)}</Data></Cell>
      <Cell ss:StyleID="Center"><Data ss:Type="String">${xmlEsc(r.shift)}</Data></Cell>
      <Cell ss:StyleID="Center"><Data ss:Type="String">${xmlEsc(r.inTime)}</Data></Cell>
      <Cell ss:StyleID="Center"><Data ss:Type="String">${xmlEsc(r.outTime)}</Data></Cell>
      <Cell ss:StyleID="Center"><Data ss:Type="String">${xmlEsc(r.hours)}</Data></Cell>
      <Cell ss:StyleID="${styleId}"><Data ss:Type="String">${xmlEsc(r.status)}</Data></Cell>
      <Cell ss:StyleID="Normal"><Data ss:Type="String">${xmlEsc(r.diff)}</Data></Cell>
      <Cell ss:StyleID="Normal"><Data ss:Type="String">${xmlEsc(r.reason)}</Data></Cell>
    </Row>`;
  }).join('');

  const xmlContent = `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:html="http://www.w3.org/TR/REC-html40">
 <DocumentProperties xmlns="urn:schemas-microsoft-com:office:office">
  <Title>AIZAN Attendance Log</Title>
  <Author>Aizan Chocolate Factory &amp; Cafe</Author>
  <Created>${new Date().toISOString()}</Created>
 </DocumentProperties>
 <Styles>
  <Style ss:ID="Default" ss:Name="Normal">
   <Alignment ss:Vertical="Center"/>
   <Borders/>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Color="#1A1A1A"/>
  </Style>
  <Style ss:ID="Normal">
   <Alignment ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
    <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
   </Borders>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Color="#2D3748"/>
  </Style>
  <Style ss:ID="Title">
   <Alignment ss:Horizontal="Left" ss:Vertical="Center"/>
   <Font ss:FontName="Segoe UI" ss:Size="15" ss:Bold="1" ss:Color="#76CD06"/>
   <Interior ss:Color="#0F140D" ss:Pattern="Solid"/>
  </Style>
  <Style ss:ID="SubTitle">
   <Alignment ss:Horizontal="Left" ss:Vertical="Center"/>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Italic="1" ss:Color="#A0AEC0"/>
   <Interior ss:Color="#0F140D" ss:Pattern="Solid"/>
  </Style>
  <Style ss:ID="Header">
   <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="2" ss:Color="#529E04"/>
   </Borders>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Bold="1" ss:Color="#FFFFFF"/>
   <Interior ss:Color="#1E2A1B" ss:Pattern="Solid"/>
  </Style>
  <Style ss:ID="DateCell">
   <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
    <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
   </Borders>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Bold="1" ss:Color="#4A5568"/>
  </Style>
  <Style ss:ID="CodeCell">
   <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
    <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
   </Borders>
   <Font ss:FontName="Consolas" ss:Size="10" ss:Bold="1" ss:Color="#2B6CB0"/>
  </Style>
  <Style ss:ID="NameCell">
   <Alignment ss:Horizontal="Left" ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
    <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
   </Borders>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Bold="1" ss:Color="#1A202C"/>
  </Style>
  <Style ss:ID="Center">
   <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
    <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
   </Borders>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Color="#2D3748"/>
  </Style>
  <Style ss:ID="Present">
   <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
    <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
   </Borders>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Bold="1" ss:Color="#22543D"/>
   <Interior ss:Color="#C6F6D5" ss:Pattern="Solid"/>
  </Style>
  <Style ss:ID="Late">
   <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
    <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
   </Borders>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Bold="1" ss:Color="#7B341E"/>
   <Interior ss:Color="#FEEBC8" ss:Pattern="Solid"/>
  </Style>
  <Style ss:ID="Absent">
   <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
   <Borders>
    <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
    <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>
   </Borders>
   <Font ss:FontName="Segoe UI" ss:Size="10" ss:Color="#A0AEC0"/>
   <Interior ss:Color="#F7FAFC" ss:Pattern="Solid"/>
  </Style>
 </Styles>
 <Worksheet ss:Name="Attendance Log">
  <Table ss:DefaultRowHeight="20">
   <Column ss:Width="85"/>
   <Column ss:Width="75"/>
   <Column ss:Width="140"/>
   <Column ss:Width="110"/>
   <Column ss:Width="95"/>
   <Column ss:Width="75"/>
   <Column ss:Width="75"/>
   <Column ss:Width="85"/>
   <Column ss:Width="130"/>
   <Column ss:Width="120"/>
   <Column ss:Width="200"/>
   
   <Row ss:AutoFitHeight="0" ss:Height="30">
    <Cell ss:MergeAcross="10" ss:StyleID="Title"><Data ss:Type="String">AIZAN CHOCOLATE FACTORY &amp; CAFE &mdash; ATTENDANCE LOG</Data></Cell>
   </Row>
   <Row ss:AutoFitHeight="0" ss:Height="20">
    <Cell ss:MergeAcross="10" ss:StyleID="SubTitle"><Data ss:Type="String">Report Period: ${startDate} to ${endDate} &bull; Generated: ${new Date().toLocaleString()}</Data></Cell>
   </Row>
   <Row ss:AutoFitHeight="0" ss:Height="10"/>
   
   <Row ss:AutoFitHeight="0" ss:Height="24">
    <Cell ss:StyleID="Header"><Data ss:Type="String">Date</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Staff ID</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Full Name</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Designation</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Shift Hours</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">First In</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Last Out</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Hours Worked</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Attendance Status</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Buffer Discrepancy</Data></Cell>
    <Cell ss:StyleID="Header"><Data ss:Type="String">Reason / Remarks</Data></Cell>
   </Row>
   ${xmlRows}
  </Table>
 </Worksheet>
</Workbook>`;

  res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="AIZAN_Attendance_${targetMonth}.xls"`);
  res.send(xmlContent);
});

// ---- Audit log --------------------------------------------------------------
router.get('/audit', requireAdmin, (req, res) => {
  const { entityType, entityId, actorType, limit } = req.query;
  let sql = 'SELECT * FROM audit_log WHERE 1=1';
  const params = [];
  if (entityType) { sql += ' AND entity_type = ?'; params.push(entityType); }
  if (entityId) { sql += ' AND entity_id = ?'; params.push(entityId); }
  if (actorType) { sql += ' AND actor_type = ?'; params.push(actorType); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(Math.min(Number(limit) || 200, 1000));
  const rows = db.prepare(sql).all(...params).map(r => ({ ...r, details: r.details ? JSON.parse(r.details) : null }));
  res.json({ entries: rows });
});

// ---- Notifications ---------------------------------------------------------
router.get('/notifications', requireAdmin, (req, res) => {
  const { unreadOnly, limit } = req.query;
  let sql = 'SELECT * FROM admin_notifications';
  const params = [];
  if (unreadOnly === 'true' || unreadOnly === '1') {
    sql += ' WHERE read = 0';
  }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(Math.min(Number(limit) || 100, 500));

  const notifications = db.prepare(sql).all(...params).map(n => ({
    id: n.id,
    type: n.type,
    employeeId: n.employee_id,
    employeeName: n.employee_name,
    employeeCode: n.employee_code,
    eventType: n.event_type,
    eventTimestamp: n.event_timestamp,
    shiftTime: n.shift_time,
    diffMinutes: n.diff_minutes,
    message: n.message,
    reason: n.reason || null,
    read: Boolean(n.read),
    createdAt: n.created_at,
  }));

  const unreadCount = db.prepare('SELECT COUNT(*) AS c FROM admin_notifications WHERE read = 0').get().c;
  res.json({ notifications, unreadCount });
});

router.put('/notifications/:id/read', requireAdmin, (req, res) => {
  const { id } = req.params;
  db.prepare('UPDATE admin_notifications SET read = 1 WHERE id = ?').run(id);
  res.json({ ok: true });
});

router.put('/notifications/read-all', requireAdmin, (req, res) => {
  db.prepare('UPDATE admin_notifications SET read = 1 WHERE read = 0').run();
  res.json({ ok: true });
});

router.delete('/notifications/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  db.prepare('DELETE FROM admin_notifications WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ---- Dashboard summary -------------------------------------------------------
router.get('/dashboard/summary', requireAdmin, (req, res) => {
  const { storeId } = req.query;
  let empSql = "SELECT COUNT(*) c FROM employees WHERE status='active'";
  let enrolledSql = "SELECT COUNT(*) c FROM employees WHERE status='active' AND face_descriptors IS NOT NULL";
  const empParams = [];
  if (storeId && storeId !== 'all') {
    empSql += " AND store_id = ?";
    enrolledSql += " AND store_id = ?";
    empParams.push(storeId);
  }
  const totalEmployees = db.prepare(empSql).get(...empParams).c;
  const enrolledEmployees = db.prepare(enrolledSql).get(...empParams).c;

  const today = new Date().toISOString().slice(0, 10);
  let presentSql = `
    SELECT COUNT(DISTINCT ae.employee_id) c FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    WHERE ae.event_type='check_in' AND date(ae.event_timestamp) = date(?) AND e.status='active'
  `;
  const presentParams = [today];
  if (storeId && storeId !== 'all') {
    presentSql += " AND (ae.store_id = ? OR e.store_id = ?)";
    presentParams.push(storeId, storeId);
  }
  const presentToday = db.prepare(presentSql).get(...presentParams).c;

  let kioskOnlineSql = "SELECT COUNT(*) c FROM kiosks WHERE status='active' AND last_seen_at >= datetime('now', '-5 minutes')";
  let totalKiosksSql = "SELECT COUNT(*) c FROM kiosks WHERE status='active'";
  const kioskParams = [];
  if (storeId && storeId !== 'all') {
    kioskOnlineSql += " AND store_id = ?";
    totalKiosksSql += " AND store_id = ?";
    kioskParams.push(storeId);
  }
  const kiosksOnline = db.prepare(kioskOnlineSql).get(...kioskParams).c;
  const totalKiosks = db.prepare(totalKiosksSql).get(...kioskParams).c;

  let flaggedSql = `
    SELECT COUNT(*) c FROM attendance_events ae
    JOIN employees e ON e.id = ae.employee_id
    WHERE (ae.flagged_duplicate = 1 OR ae.recognition_status='low_confidence') AND date(ae.event_timestamp) = date(?)
  `;
  const flaggedParams = [today];
  if (storeId && storeId !== 'all') {
    flaggedSql += " AND (ae.store_id = ? OR e.store_id = ?)";
    flaggedParams.push(storeId, storeId);
  }
  const flaggedEventsToday = db.prepare(flaggedSql).get(...flaggedParams).c;

  const unreadNotifications = db.prepare("SELECT COUNT(*) c FROM admin_notifications WHERE read = 0").get().c;

  res.json({
    totalEmployees,
    enrolledEmployees,
    presentToday,
    kiosksOnline,
    totalKiosks,
    flaggedEventsToday,
    unreadNotifications,
    asOf: new Date().toISOString()
  });
});

module.exports = router;
