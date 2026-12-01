const path = require('path');
const fs   = require('fs');
const db = require('../../config/database');
const { paginatedResponse } = require('../../utils/pagination');
const { sendMail, scheduleAssignedHtml } = require('../../config/mailer');

/* Proposal defenses run 30 minutes; outline-to-final defenses run 1h30. */
const SLOTS_BY_TYPE = {
  proposal: [
    '8:00-8:30', '8:30-9:00', '9:00-9:30', '9:30-10:00',
    '10:00-10:30', '10:30-11:00', '11:00-11:30', '11:30-12:00',
    '13:00-13:30', '13:30-14:00', '14:00-14:30', '14:30-15:00',
    '15:00-15:30', '15:30-16:00', '16:00-16:30', '16:30-17:00',
  ],
  outline: [
    '8:00-9:00', '9:00-10:00', '10:00-11:00', '11:00-12:00',
    '13:00-14:00', '14:00-15:00', '15:00-16:00', '16:00-17:00',
    '8:00-8:30', '8:30-9:00', '9:00-9:30', '9:30-10:00',
    '10:00-10:30', '10:30-11:00', '11:00-11:30', '11:30-12:00',
    '13:00-13:30', '13:30-14:00', '14:00-14:30', '14:30-15:00',
    '15:00-15:30', '15:30-16:00', '16:00-16:30', '16:30-17:00',
  ],
  'pre-final': [
    '8:00-9:00', '9:00-10:00', '10:00-11:00', '11:00-12:00',
    '13:00-14:00', '14:00-15:00', '15:00-16:00', '16:00-17:00',
    '8:00-9:30', '9:30-11:00', '11:00-12:30',
    '13:00-14:30', '14:30-16:00',
  ],
  final: [
    '8:00-9:30', '9:30-11:00', '11:00-12:30',
    '13:00-14:30', '14:30-16:00',
  ],
};

function parseSlots(raw) {
  try { return JSON.parse(raw || '[]'); } catch { return []; }
}

/* ─── list ──────────────────────────────────────────────────────────── */
async function listSchedules({ search, status, from_date, to_date, page = 1, limit = 20, panelist_id, group_id } = {}) {
  const p          = Math.max(1, parseInt(page) || 1);
  const l          = Math.max(1, parseInt(limit) || 20);
  const offset     = (p - 1) * l;
  const conditions = [];
  const params     = [];

  if (panelist_id) {
    conditions.push('EXISTS (SELECT 1 FROM schedule_panelists sp WHERE sp.schedule_id = ds.id AND sp.panelist_id = ?)');
    params.push(panelist_id);
  }

  if (group_id) {
    conditions.push('EXISTS (SELECT 1 FROM schedule_groups sg WHERE sg.schedule_id = ds.id AND sg.group_id = ?)');
    params.push(group_id);
  }

  if (status) {
    conditions.push('ds.status = ?');
    params.push(status);
  }

  if (from_date) {
    conditions.push('ds.scheduled_date >= ?');
    params.push(from_date);
  }

  if (to_date) {
    conditions.push('ds.scheduled_date <= ?');
    params.push(to_date);
  }

  if (search) {
    conditions.push(`(ts.title LIKE ? OR ds.notes LIKE ? OR EXISTS (
      SELECT 1 FROM schedule_groups sg2
      JOIN thesis_groups tg2 ON sg2.group_id = tg2.id
      WHERE sg2.schedule_id = ds.id AND (tg2.name LIKE ? OR tg2.title LIKE ?)
    ))`);
    params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const from = `FROM defense_schedules ds
    LEFT JOIN thesis_submissions ts ON ds.submission_id = ts.id
    LEFT JOIN venues v              ON ds.venue_id = v.id
    JOIN users u                    ON ds.created_by = u.id
    ${where}`;

  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total ${from}`, params);

  const [rows] = await db.query(
    `SELECT ds.id, ds.submission_id, ds.venue_id, ds.defense_type, ds.panel_size,
            ds.scheduled_date, ds.time_slots,
            ds.status, ds.notes,
            ds.created_by, ds.created_at, ds.updated_at,
            ts.title AS submission_title, ts.type AS submission_type,
            ts.school_year,
            v.name AS venue_name,
            CONCAT(u.first_name, ' ', u.last_name) AS created_by_name,
            (SELECT COUNT(*) FROM schedule_panelists sp WHERE sp.schedule_id = ds.id) AS panelists_count,
            (SELECT COUNT(*) FROM schedule_groups    sg WHERE sg.schedule_id = ds.id) AS groups_count,
            (SELECT GROUP_CONCAT(tg.name ORDER BY tg.name SEPARATOR ', ')
             FROM schedule_groups sg JOIN thesis_groups tg ON sg.group_id = tg.id
             WHERE sg.schedule_id = ds.id) AS group_names,
            (SELECT GROUP_CONCAT(tg.title ORDER BY tg.name SEPARATOR ' / ')
             FROM schedule_groups sg JOIN thesis_groups tg ON sg.group_id = tg.id
             WHERE sg.schedule_id = ds.id) AS group_titles,
            (SELECT GROUP_CONCAT(DISTINCT d.code ORDER BY d.code SEPARATOR ', ')
             FROM schedule_groups sg JOIN thesis_groups tg ON sg.group_id = tg.id JOIN departments d ON tg.department_id = d.id
             WHERE sg.schedule_id = ds.id) AS department_codes,
            (SELECT GROUP_CONCAT(DISTINCT tg.set_name ORDER BY tg.set_name SEPARATOR ', ')
             FROM schedule_groups sg JOIN thesis_groups tg ON sg.group_id = tg.id
             WHERE sg.schedule_id = ds.id AND tg.set_name IS NOT NULL) AS set_names,
            (SELECT GROUP_CONCAT(DISTINCT tg.school_year ORDER BY tg.school_year SEPARATOR ', ')
             FROM schedule_groups sg JOIN thesis_groups tg ON sg.group_id = tg.id
             WHERE sg.schedule_id = ds.id AND tg.school_year IS NOT NULL) AS group_school_years
     ${from}
     ORDER BY ds.scheduled_date ASC, ds.time_slots ASC
     LIMIT ? OFFSET ?`,
    [...params, l, offset]
  );

  rows.forEach(r => { r.time_slots = parseSlots(r.time_slots); });
  return paginatedResponse(rows, total, p, l);
}

/* ─── calendar view (expanded: one row per schedule+slot) ───────────── */
async function getCalendar({ from_date, to_date }) {
  const [rows] = await db.query(
    `SELECT ds.id, ds.scheduled_date, ds.time_slots, ds.status, ds.notes,
            ds.venue_id, ds.defense_type, v.name AS venue_name,
            ts.title AS submission_title, ts.type AS submission_type
     FROM defense_schedules ds
     LEFT JOIN thesis_submissions ts ON ds.submission_id = ts.id
     LEFT JOIN venues v              ON ds.venue_id = v.id
     WHERE ds.scheduled_date >= ? AND ds.scheduled_date <= ?
       AND ds.status != 'cancelled'
     ORDER BY ds.scheduled_date ASC, ds.time_slots ASC`,
    [from_date, to_date]
  );

  // Attach groups for each schedule
  if (rows.length) {
    const ids = rows.map(r => r.id);
    const [grpRows] = await db.query(
      `SELECT sg.schedule_id, tg.id AS group_id, tg.name AS group_name
       FROM schedule_groups sg
       JOIN thesis_groups tg ON sg.group_id = tg.id
       WHERE sg.schedule_id IN (?)`,
      [ids]
    );
    const grpMap = {};
    grpRows.forEach(g => {
      if (!grpMap[g.schedule_id]) grpMap[g.schedule_id] = [];
      grpMap[g.schedule_id].push({ id: g.group_id, name: g.group_name });
    });
    rows.forEach(r => { r.groups = grpMap[r.id] || []; });
  }

  // Expand: one entry per slot so the calendar grid can index by date|slot
  const expanded = [];
  rows.forEach(row => {
    const slots = parseSlots(row.time_slots);
    slots.forEach(slot => {
      expanded.push({ ...row, time_slot: slot, time_slots: slots });
    });
  });
  return expanded;
}

/* ─── single ────────────────────────────────────────────────────────── */
async function getById(id) {
  const [[row]] = await db.query(
    `SELECT ds.id, ds.submission_id, ds.venue_id, ds.defense_type, ds.panel_size,
            ds.scheduled_date, ds.time_slots,
            ds.status, ds.notes, ds.minutes_photo, ds.minutes_uploaded_at,
            ds.created_by, ds.created_at, ds.updated_at,
            ts.title AS submission_title, ts.type AS submission_type,
            ts.school_year,
            v.name AS venue_name,
            CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
     FROM defense_schedules ds
     LEFT JOIN thesis_submissions ts ON ds.submission_id = ts.id
     LEFT JOIN venues v              ON ds.venue_id = v.id
     JOIN users u                    ON ds.created_by = u.id
     WHERE ds.id = ?`,
    [id]
  );
  if (!row) return null;

  row.time_slots = parseSlots(row.time_slots);
  row.has_minutes = !!row.minutes_photo;

  const [panelists] = await db.query(
    `SELECT u.id, CONCAT(u.first_name, ' ', u.last_name) AS full_name, u.email, r.name AS role,
            sp.role_label AS panel_role
     FROM schedule_panelists sp
     JOIN users u ON sp.panelist_id = u.id
     JOIN roles r ON u.role_id = r.id
     WHERE sp.schedule_id = ?
     ORDER BY FIELD(sp.role_label, 'chairperson', 'industry_panelist', 'member')`,
    [id]
  );
  row.panelists = panelists;

  const [groups] = await db.query(
    `SELECT tg.id, tg.name, tg.title AS group_title, tg.school_year, tg.set_name,
            d.code AS department_code, d.name AS department_name
     FROM schedule_groups sg
     JOIN thesis_groups tg ON sg.group_id = tg.id
     LEFT JOIN departments d ON tg.department_id = d.id
     WHERE sg.schedule_id = ?`,
    [id]
  );
  for (const g of groups) {
    const [titles] = await db.query(
      'SELECT id, title, display_order FROM group_titles WHERE group_id = ? ORDER BY display_order ASC',
      [g.id]
    );
    g.titles = titles;

    const [members] = await db.query(
      `SELECT gm.id, gm.student_id,
              COALESCE(CONCAT(u.first_name, ' ', u.last_name), gm.name) AS name,
              u.email, u.student_number
       FROM group_members gm
       LEFT JOIN users u ON gm.student_id = u.id
       WHERE gm.group_id = ?
       ORDER BY gm.joined_at ASC`,
      [g.id]
    );
    g.members = members;
    g.member_names = members.map(m => m.name).filter(Boolean).join(', ');
  }
  row.groups = groups;

  return row;
}

/* Proposal (30min) and final (1h30) slots share the same time grid but use
   different string values, so exact-match comparison can't detect overlap
   across types. Parse start/end minutes and compare ranges instead. */
function parseSlotRange(slot) {
  const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const [start, end] = slot.split('-');
  return [toMin(start), toMin(end)];
}

function slotsOverlap(a, b) {
  const [aStart, aEnd] = parseSlotRange(a);
  const [bStart, bEnd] = parseSlotRange(b);
  return aStart < bEnd && bStart < aEnd;
}

/* ─── venue conflict check ──────────────────────────────────────────── */
async function checkVenueConflict(venue_id, scheduled_date, time_slots, excludeId = 0) {
  if (!venue_id || !time_slots.length) return null;

  const [rows] = await db.query(
    `SELECT id, time_slots FROM defense_schedules
     WHERE venue_id = ? AND scheduled_date = ? AND id != ? AND status != 'cancelled'`,
    [venue_id, scheduled_date, excludeId]
  );

  for (const row of rows) {
    const existing = parseSlots(row.time_slots);
    const overlap  = time_slots.some(s => existing.some(e => slotsOverlap(s, e)));
    if (overlap) return row;
  }
  return null;
}

/* ─── group conflict & single-group checks ──────────────────────────── */
function validateSingleGroup(group_ids) {
  if (group_ids === undefined) return [];
  if (!Array.isArray(group_ids)) {
    const err = new Error('group_ids must be an array.');
    err.status = 400;
    throw err;
  }
  const uniqueIds = [...new Set(group_ids.map(Number).filter(Boolean))];
  if (group_ids.length > 1 || uniqueIds.length > 1) {
    const err = new Error('Only one group can be assigned per defense schedule.');
    err.status = 400;
    throw err;
  }
  return uniqueIds;
}

async function checkGroupConflict(groupIds, scheduled_date, time_slots, excludeId = 0) {
  if (!groupIds.length || !time_slots.length) return null;

  const [rows] = await db.query(
    `SELECT ds.id, ds.time_slots, tg.name AS group_name
     FROM schedule_groups sg
     JOIN defense_schedules ds ON sg.schedule_id = ds.id
     JOIN thesis_groups tg     ON sg.group_id = tg.id
     WHERE sg.group_id IN (?) AND ds.scheduled_date = ? AND ds.id != ? AND ds.status != 'cancelled'`,
    [groupIds, scheduled_date, excludeId]
  );

  for (const row of rows) {
    const existing = parseSlots(row.time_slots);
    const overlap  = time_slots.some(s => existing.some(e => slotsOverlap(s, e)));
    if (overlap) return row;
  }
  return null;
}

/* ─── sync groups ───────────────────────────────────────────────────── */
async function syncGroups(scheduleId, group_ids, conn = db) {
  await conn.query(`DELETE FROM schedule_groups WHERE schedule_id = ?`, [scheduleId]);
  if (group_ids.length) {
    const values = group_ids.map(gid => [scheduleId, gid]);
    await conn.query(`INSERT INTO schedule_groups (schedule_id, group_id) VALUES ?`, [values]);
  }
}

/* ─── validate that the chosen slot(s) match the defense type's duration ── */
function validateSlotsForType(defense_type, time_slots) {
  const normType = defense_type === 'pre_final' ? 'pre-final' : defense_type;
  const allowed = SLOTS_BY_TYPE[normType];
  if (!allowed) {
    const err = new Error('Invalid defense type.');
    err.status = 400;
    throw err;
  }
  if (!Array.isArray(time_slots) || time_slots.length !== 1 || !allowed.includes(time_slots[0])) {
    const err = new Error(`A ${normType} defense requires exactly one valid timeslot.`);
    err.status = 400;
    throw err;
  }
}

/* A full defense panel has 1 chairperson and 3 members. A reduced 3-person
   panel (1 chairperson, 2 members) is also valid — used when department
   capacity can't fill a full panel. An empty panel is allowed (assigned
   later). */
const VALID_COMPOSITIONS = [
  { chairperson: 1, member: 3 },
  { chairperson: 1, member: 2 },
];

function validatePanelComposition(panelists) {
  if (!panelists.length) return;

  const ids = panelists.map(p => p.panelist_id);
  if (new Set(ids).size !== ids.length) {
    const err = new Error('A panelist cannot be assigned more than one role on the same schedule.');
    err.status = 400;
    throw err;
  }

  const roleNames = Object.keys(VALID_COMPOSITIONS[0]);
  const counts = { chairperson: 0, member: 0 };
  for (const p of panelists) {
    if (!roleNames.includes(p.role)) {
      const err = new Error(`Invalid panel role: ${p.role}`);
      err.status = 400;
      throw err;
    }
    counts[p.role]++;
  }

  const matches = VALID_COMPOSITIONS.some(comp =>
    roleNames.every(role => counts[role] === comp[role])
  );
  if (!matches) {
    const err = new Error(
      'A defense panel must have exactly 1 chairperson and either 3 members (full panel) or 2 members (reduced panel).'
    );
    err.status = 400;
    throw err;
  }
}

async function syncPanelists(scheduleId, panelists, conn = db) {
  await conn.query(`DELETE FROM schedule_panelists WHERE schedule_id = ?`, [scheduleId]);
  if (panelists.length) {
    const vals = panelists.map(p => [scheduleId, p.panelist_id, p.role]);
    await conn.query(`INSERT INTO schedule_panelists (schedule_id, panelist_id, role_label) VALUES ?`, [vals]);
  }
}

/* ─── create ────────────────────────────────────────────────────────── */
async function createSchedule({ venue_id, defense_type, scheduled_date, time_slots, notes, panelists, group_ids, created_by }) {
  const today = new Date().toISOString().slice(0, 10);
  const schedDateStr = String(scheduled_date).slice(0, 10);
  if (schedDateStr <= today) {
    const err = new Error('Defense schedule date must be in the future (cannot be today or a past date).');
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }

  const panelList = Array.isArray(panelists) ? panelists : [];
  const cleanGroupIds = validateSingleGroup(group_ids);
  validateSlotsForType(defense_type, time_slots);
  validatePanelComposition(panelList);

  const conflict = await checkVenueConflict(venue_id, scheduled_date, time_slots);
  if (conflict) {
    const err = new Error('This venue already has a schedule that overlaps the selected timeslots.');
    err.status = 409;
    throw err;
  }

  const groupConflict = await checkGroupConflict(cleanGroupIds, scheduled_date, time_slots);
  if (groupConflict) {
    const err = new Error(`${groupConflict.group_name || 'This group'} already has an overlapping defense schedule on the selected date and timeslot.`);
    err.status = 409;
    throw err;
  }

  const conn = await db.getConnection();
  await conn.beginTransaction();

  let scheduleId;
  try {
    const [result] = await conn.query(
      `INSERT INTO defense_schedules
         (venue_id, defense_type, scheduled_date, time_slots, notes, created_by, panel_size)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [venue_id || null, defense_type, scheduled_date, JSON.stringify(time_slots), notes || null, created_by, panelList.length || 4]
    );

    scheduleId = result.insertId;

    if (panelList.length) {
      await syncPanelists(scheduleId, panelList, conn);
    }

    if (cleanGroupIds.length) {
      await syncGroups(scheduleId, cleanGroupIds, conn);
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const schedule = await getById(scheduleId);

  if (schedule.panelists && schedule.panelists.length) {
    const dateStr = `${schedule.scheduled_date} — ${schedule.time_slots.join(', ')}`;
    const venue   = schedule.venue_name || 'TBA';
    const title   = schedule.submission_title
      || (schedule.groups && schedule.groups.map(g => g.group_title || g.name).join(' / '))
      || 'Defense';
    for (const panelist of schedule.panelists) {
      sendMail({
        to:      panelist.email,
        subject: 'Defense Schedule Assignment',
        html:    scheduleAssignedHtml(panelist.full_name, title, dateStr, venue),
      }).catch(err => console.error(`[mailer] panelist ${panelist.id}:`, err.message));
    }
  }

  return schedule;
}

/* ─── update ────────────────────────────────────────────────────────── */
async function updateSchedule(id, { venue_id, defense_type, scheduled_date, time_slots, notes, panelists, group_ids }) {
  const current    = await getById(id);
  const newVenueId = venue_id       !== undefined ? (venue_id || null) : current.venue_id;
  const newType     = defense_type  !== undefined ? defense_type       : current.defense_type;
  const newDate    = scheduled_date !== undefined ? scheduled_date     : current.scheduled_date;
  const newSlots   = time_slots     !== undefined ? time_slots         : current.time_slots;

  if (defense_type !== undefined || time_slots !== undefined) {
    validateSlotsForType(newType, newSlots);
  }
  if (panelists !== undefined) {
    validatePanelComposition(Array.isArray(panelists) ? panelists : []);
  }
  const cleanGroupIds = group_ids !== undefined ? validateSingleGroup(group_ids) : undefined;
  const effectiveGroupIds = cleanGroupIds !== undefined
    ? cleanGroupIds
    : (current.groups || []).map(g => g.id);

  const conflict = await checkVenueConflict(newVenueId, newDate, newSlots, id);
  if (conflict) {
    const err = new Error('This venue already has a schedule that overlaps the selected timeslots.');
    err.status = 409;
    throw err;
  }

  const groupConflict = await checkGroupConflict(effectiveGroupIds, newDate, newSlots, id);
  if (groupConflict) {
    const err = new Error(`${groupConflict.group_name || 'This group'} already has an overlapping defense schedule on the selected date and timeslot.`);
    err.status = 409;
    throw err;
  }

  const updates = {};
  if (venue_id       !== undefined) updates.venue_id       = venue_id || null;
  if (defense_type   !== undefined) updates.defense_type   = defense_type;
  if (scheduled_date !== undefined) updates.scheduled_date = scheduled_date;
  if (time_slots     !== undefined) updates.time_slots     = JSON.stringify(time_slots);
  if (notes          !== undefined) updates.notes          = notes || null;
  if (Array.isArray(panelists) && panelists.length) updates.panel_size = panelists.length;

  const conn = await db.getConnection();
  await conn.beginTransaction();

  try {
    if (Object.keys(updates).length) {
      const set = Object.keys(updates).map(k => `${k} = ?`).join(', ');
      await conn.query(
        `UPDATE defense_schedules SET ${set}, updated_at = NOW() WHERE id = ?`,
        [...Object.values(updates), id]
      );
    }

    if (Array.isArray(panelists)) {
      await syncPanelists(id, panelists, conn);
    }

    if (cleanGroupIds !== undefined) {
      await syncGroups(id, cleanGroupIds, conn);
    }

    await conn.commit();
    return getById(id);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/* ─── update status ─────────────────────────────────────────────────── */
async function updateStatus(id, status) {
  await db.query(`UPDATE defense_schedules SET status = ?, updated_at = NOW() WHERE id = ?`, [status, id]);
  return getById(id);
}

/* ─── delete ────────────────────────────────────────────────────────── */
async function deleteSchedule(id) {
  await db.query(`DELETE FROM defense_schedules WHERE id = ?`, [id]);
}

/* ─── minutes photo: the panel's written minutes are what the system's
   record of the defense outcome is based on ──────────────────────────── */
async function uploadMinutes(id, filePath) {
  const [[row]] = await db.query('SELECT minutes_photo FROM defense_schedules WHERE id = ?', [id]);
  if (!row) {
    try { fs.unlinkSync(filePath); } catch (_) {}
    const err = new Error('Schedule not found');
    err.status = 404;
    throw err;
  }

  if (row.minutes_photo) {
    const oldPath = path.isAbsolute(row.minutes_photo) ? row.minutes_photo : path.resolve(process.cwd(), row.minutes_photo);
    try { fs.unlinkSync(oldPath); } catch (_) {}
  }

  await db.query(
    `UPDATE defense_schedules SET minutes_photo = ?, minutes_uploaded_at = NOW() WHERE id = ?`,
    [filePath, id]
  );
  return getById(id);
}

async function getMinutesFile(id) {
  const [[row]] = await db.query('SELECT minutes_photo FROM defense_schedules WHERE id = ?', [id]);
  if (!row || !row.minutes_photo) {
    const err = new Error('No minutes photo uploaded for this schedule.');
    err.status = 404;
    throw err;
  }
  const absPath = path.isAbsolute(row.minutes_photo) ? row.minutes_photo : path.resolve(process.cwd(), row.minutes_photo);
  if (!fs.existsSync(absPath)) {
    const err = new Error('Minutes file not found on disk.');
    err.status = 404;
    throw err;
  }
  return absPath;
}

/* ═══════════════════════════════════════════════════════════════════════
   AUTOMATIC SCHEDULING
   Manual scheduling (createSchedule/updateSchedule above) always stays
   available — this is an additional tool the admin can toggle on/off.
   ═══════════════════════════════════════════════════════════════════════ */

const AUTO_SCHEDULE_SETTING_KEY = 'auto_scheduling_enabled';
const AUTO_SCHEDULE_MAX_RANGE_DAYS = 90;

async function isAutoSchedulingEnabled() {
  const [[row]] = await db.query(
    `SELECT value FROM system_settings WHERE key_name = ?`, [AUTO_SCHEDULE_SETTING_KEY]
  );
  return row ? row.value === 'true' : true;
}

async function setAutoSchedulingEnabled(enabled) {
  await db.query(
    `INSERT INTO system_settings (key_name, value, description)
     VALUES (?, ?, 'Allow admins to use the automatic scheduling tool (manual scheduling is always available)')
     ON DUPLICATE KEY UPDATE value = VALUES(value)`,
    [AUTO_SCHEDULE_SETTING_KEY, enabled ? 'true' : 'false']
  );
  return { enabled: !!enabled };
}

/* ─── groups eligible for a given defense type ───────────────────────── */
async function getEligibleGroupsForAutoSchedule(defense_type) {
  const normType = defense_type === 'pre_final' ? 'pre-final' : defense_type;
  if (normType === 'proposal') {
    const [rows] = await db.query(
      `SELECT tg.id, tg.name, tg.title, tg.school_year, tg.set_name,
              d.name AS department_name, d.code AS department_code,
              tg.created_at
       FROM thesis_groups tg
       JOIN departments d ON tg.department_id = d.id
       WHERE tg.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM schedule_groups sg
           JOIN defense_schedules ds ON sg.schedule_id = ds.id
           WHERE sg.group_id = tg.id AND ds.defense_type = 'proposal' AND ds.status != 'cancelled'
         )
       ORDER BY tg.created_at ASC`
    );
    return rows;
  }

  if (normType === 'outline' || normType === 'pre-final') {
    const [rows] = await db.query(
      `SELECT tg.id, tg.name, tg.title, tg.school_year, tg.set_name,
              d.name AS department_name, d.code AS department_code,
              tg.created_at
       FROM thesis_groups tg
       JOIN departments d ON tg.department_id = d.id
       WHERE tg.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM schedule_groups sg
           JOIN defense_schedules ds ON sg.schedule_id = ds.id
           WHERE sg.group_id = tg.id AND ds.defense_type = ? AND ds.status != 'cancelled'
         )
       ORDER BY tg.created_at ASC`,
      [normType]
    );
    return rows;
  }

  if (normType === 'final') {
    const [rows] = await db.query(
      `SELECT tg.id, tg.name, tg.title, tg.school_year, tg.set_name,
              d.name AS department_name, d.code AS department_code,
              MIN(ds.scheduled_date) AS proposal_completed_date
       FROM thesis_groups tg
       JOIN departments d ON tg.department_id = d.id
       JOIN schedule_groups sg   ON sg.group_id = tg.id
       JOIN defense_schedules ds ON sg.schedule_id = ds.id AND ds.status = 'completed'
       WHERE tg.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM schedule_groups sg2
           JOIN defense_schedules ds2 ON sg2.schedule_id = ds2.id
           WHERE sg2.group_id = tg.id AND ds2.defense_type = 'final' AND ds2.status != 'cancelled'
         )
       GROUP BY tg.id
       ORDER BY proposal_completed_date ASC`
    );
    return rows;
  }

  const err = new Error('Invalid defense type.');
  err.status = 400;
  throw err;
}

/* Pure UTC date-only arithmetic — avoids the server's local timezone ever
   shifting a date by a day when formatting (toISOString() would). */
function dateRangeArray(start, end) {
  const dates = [];
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  let cur = Date.UTC(sy, sm - 1, sd);
  const last = Date.UTC(ey, em - 1, ed);
  while (cur <= last) {
    const d = new Date(cur);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    dates.push(`${y}-${m}-${day}`);
    cur += 24 * 60 * 60 * 1000;
  }
  return dates;
}

/* ─── run the auto-scheduler ─────────────────────────────────────────── */
async function autoSchedule({ defense_type, group_ids, venue_ids, panelist_ids, start_date, end_date, created_by }) {
  const enabled = await isAutoSchedulingEnabled();
  if (!enabled) {
    const err = new Error('Automatic scheduling is currently turned off by the admin. Use manual scheduling instead.');
    err.status = 403;
    throw err;
  }

  if (!SLOTS_BY_TYPE[defense_type]) {
    const err = new Error('Invalid defense type.');
    err.status = 400;
    throw err;
  }
  if (!Array.isArray(group_ids) || !group_ids.length) {
    const err = new Error('Select at least one group to schedule.');
    err.status = 400;
    throw err;
  }

  const today = new Date().toISOString().slice(0, 10);
  if (String(start_date).slice(0, 10) <= today) {
    const err = new Error('Auto-schedule start date must be in the future (cannot be today or a past date).');
    err.status = 400;
    throw err;
  }

  const dates = dateRangeArray(start_date, end_date);
  if (!dates.length || dates.length > AUTO_SCHEDULE_MAX_RANGE_DAYS) {
    const err = new Error(`Date range must be between 1 and ${AUTO_SCHEDULE_MAX_RANGE_DAYS} days.`);
    err.status = 400;
    throw err;
  }

  const venueParams = [];
  let venueFilter = 'is_active = 1';
  if (Array.isArray(venue_ids) && venue_ids.length) {
    venueFilter += ' AND id IN (?)';
    venueParams.push(venue_ids);
  }
  const [venueRows] = await db.query(`SELECT id, name FROM venues WHERE ${venueFilter}`, venueParams);
  if (!venueRows.length) {
    const err = new Error('No active venues available to schedule into.');
    err.status = 400;
    throw err;
  }

  const panelistParams = [];
  let panelistFilter = "r.name = 'panelist' AND u.is_active = 1 AND u.deleted_at IS NULL";
  if (Array.isArray(panelist_ids) && panelist_ids.length) {
    panelistFilter += ' AND u.id IN (?)';
    panelistParams.push(panelist_ids);
  }
  const [panelistRows] = await db.query(
    `SELECT u.id, u.department_id, u.max_groups
     FROM users u JOIN roles r ON u.role_id = r.id WHERE ${panelistFilter}`,
    panelistParams
  );
  if (!panelistRows.length) {
    const err = new Error('No active panelists available to schedule with.');
    err.status = 400;
    throw err;
  }

  const [groupRows] = await db.query(
    `SELECT tg.id, tg.name, tg.department_id, d.name AS department_name
     FROM thesis_groups tg JOIN departments d ON tg.department_id = d.id
     WHERE tg.id IN (?) AND tg.deleted_at IS NULL`, [group_ids]
  );
  const groupMap = new Map(groupRows.map(g => [g.id, g]));

  const venueIdList = venueRows.map(v => v.id);
  const [existingVenueBookings] = await db.query(
    `SELECT venue_id, scheduled_date, time_slots FROM defense_schedules
     WHERE venue_id IN (?) AND scheduled_date BETWEEN ? AND ? AND status != 'cancelled'`,
    [venueIdList, start_date, end_date]
  );
  const venueBusy = {};
  existingVenueBookings.forEach(s => {
    const key = `${s.venue_id}|${String(s.scheduled_date).slice(0, 10)}`;
    (venueBusy[key] = venueBusy[key] || []).push(...parseSlots(s.time_slots));
  });

  const [existingPanelistBookings] = await db.query(
    `SELECT sp.panelist_id, ds.scheduled_date, ds.time_slots
     FROM schedule_panelists sp
     JOIN defense_schedules ds ON sp.schedule_id = ds.id
     WHERE ds.scheduled_date BETWEEN ? AND ? AND ds.status != 'cancelled'`,
    [start_date, end_date]
  );
  const panelistBusy = {};
  existingPanelistBookings.forEach(b => {
    const key = `${b.panelist_id}|${String(b.scheduled_date).slice(0, 10)}`;
    (panelistBusy[key] = panelistBusy[key] || []).push(...parseSlots(b.time_slots));
  });

  const [unavailRows] = await db.query(
    `SELECT panelist_id, date FROM panelist_unavailability WHERE date BETWEEN ? AND ?`,
    [start_date, end_date]
  );
  const unavailableSet = new Set(unavailRows.map(r => `${r.panelist_id}|${String(r.date).slice(0, 10)}`));

  /* Seed from persisted historical load (not 0) so ranking reflects real
     assignment history across runs, not just this batch — this is what
     makes panelist selection "reshuffle" fairly over time. */
  const [historyRows] = await db.query(
    `SELECT sp.panelist_id, COUNT(DISTINCT sg.group_id) AS c
     FROM schedule_panelists sp
     JOIN defense_schedules ds ON sp.schedule_id = ds.id
     JOIN schedule_groups sg   ON sg.schedule_id = ds.id
     WHERE ds.status != 'cancelled'
     GROUP BY sp.panelist_id`
  );
  const usageCount = {};
  panelistRows.forEach(p => { usageCount[p.id] = 0; });
  historyRows.forEach(r => { usageCount[r.panelist_id] = r.c; });

  const maxGroupsById = {};
  panelistRows.forEach(p => { maxGroupsById[p.id] = p.max_groups; });

  const isBusy        = (map, key, slot) => (map[key] || []).some(s => slotsOverlap(s, slot));
  const markBusy      = (map, key, slot) => { (map[key] = map[key] || []).push(slot); };
  const isUnavailable = (id, date) => unavailableSet.has(`${id}|${date}`);

  /* Under-capacity candidates are ranked before at-capacity ones — this is
     the "swap in another panelist first" behavior — but at-capacity
     panelists are still selectable as a last resort (graceful degradation)
     rather than hard-excluded. */
  function rankCandidates(ids) {
    const underCap = [];
    const atCap = [];
    for (const id of ids) {
      const cap = maxGroupsById[id];
      (cap == null || usageCount[id] < cap ? underCap : atCap).push(id);
    }
    underCap.sort((a, b) => usageCount[a] - usageCount[b]);
    atCap.sort((a, b) => usageCount[a] - usageCount[b]);
    return [...underCap, ...atCap];
  }

  const scheduled = [];
  const failed = [];

  for (const gid of group_ids) {
    const group = groupMap.get(gid);
    if (!group) { failed.push({ group_id: gid, reason: 'Group not found' }); continue; }

    /* Strict department scoping — no cross-department fallback. */
    const deptPool = panelistRows.filter(p => p.department_id === group.department_id).map(p => p.id);

    if (deptPool.length < 3) {
      failed.push({
        group_id: gid, group_name: group.name,
        reason: `Not enough eligible panelists in ${group.department_name || 'this department'} (need at least 3: 1 chairperson + 2 members).`,
      });
      continue;
    }

    let placed = false;

    /* Try a full 4-person panel first across the whole date/venue/slot
       search space; only if that's exhausted, retry requiring just 3
       (chair + 2 members) — graceful degradation on capacity crunch rather
       than failing the group outright. */
    sizeLoop:
    for (const panelSize of [4, 3]) {
      const membersNeeded = panelSize - 1;
      if (deptPool.length < 1 + membersNeeded) continue;

      for (const date of dates) {
        for (const venue of venueRows) {
          const venueKey = `${venue.id}|${date}`;
          for (const slot of SLOTS_BY_TYPE[defense_type]) {
            if (isBusy(venueBusy, venueKey, slot)) continue;

            const avail = rankCandidates(
              deptPool.filter(id => !isUnavailable(id, date) && !isBusy(panelistBusy, `${id}|${date}`, slot))
            );

            if (avail.length < 1 + membersNeeded) continue;

            const chairId    = avail[0];
            const memberIds  = avail.slice(1, 1 + membersNeeded);
            const panelistList = [
              { panelist_id: chairId, role: 'chairperson' },
              ...memberIds.map(id => ({ panelist_id: id, role: 'member' })),
            ];

            try {
              const schedule = await createSchedule({
                venue_id: venue.id,
                defense_type,
                scheduled_date: date,
                time_slots: [slot],
                notes: 'Auto-scheduled',
                panelists: panelistList,
                group_ids: [gid],
                created_by,
              });

              markBusy(venueBusy, venueKey, slot);
              [chairId, ...memberIds].forEach(id => {
                markBusy(panelistBusy, `${id}|${date}`, slot);
                usageCount[id]++;
              });

              scheduled.push({
                group_id: gid, group_name: group.name, schedule_id: schedule.id,
                scheduled_date: date, venue_name: venue.name, time_slot: slot,
                panel_size: panelSize,
              });
              placed = true;
              break sizeLoop;
            } catch (_) {
              continue; // race/edge case — try the next candidate slot
            }
          }
        }
      }
    }

    if (!placed) {
      failed.push({
        group_id: gid, group_name: group.name,
        reason: 'No available venue/panel combination found in the given date range.',
      });
    }
  }

  return { scheduled, failed };
}

/* ═══════════════════════════════════════════════════════════════════════
   STUDENT DEFENSE MONITORING (Proposal -> Outline -> Pre-Final -> Final)
   ═══════════════════════════════════════════════════════════════════════ */
const DEFENSE_STAGES = ['proposal', 'outline', 'pre-final', 'final'];
const STAGE_LABELS = {
  proposal:    'Proposal',
  outline:     'Outline',
  'pre-final': 'Pre-Final',
  final:       'Final',
};

async function getDefenseMonitoring({
  search,
  department_id,
  school_year,
  defense_type,
  adviser_user_id,
  include_scores = false,
} = {}) {
  const [departments] = await db.query(
    `SELECT id, code, name FROM departments ORDER BY code ASC, name ASC`
  );

  const conditions = ['tg.deleted_at IS NULL'];
  const params = [];

  if (adviser_user_id) {
    conditions.push(`(tg.instructor_id = ? OR (tg.adviser_id = ? AND tg.adviser_status = 'approved'))`);
    params.push(adviser_user_id, adviser_user_id);
  }

  if (department_id) {
    conditions.push('tg.department_id = ?');
    params.push(department_id);
  }

  if (school_year) {
    conditions.push('tg.school_year = ?');
    params.push(school_year);
  }

  if (search) {
    const s = `%${search}%`;
    conditions.push(`(
      tg.name LIKE ? OR tg.title LIKE ? OR tg.set_name LIKE ?
      OR d.code LIKE ? OR d.name LIKE ?
      OR CONCAT(l.first_name, ' ', l.last_name) LIKE ?
      OR EXISTS (
        SELECT 1 FROM group_members gm2
        LEFT JOIN users u2 ON gm2.student_id = u2.id
        WHERE gm2.group_id = tg.id AND (
          gm2.name LIKE ?
          OR u2.first_name LIKE ?
          OR u2.last_name LIKE ?
          OR CONCAT(u2.first_name, ' ', u2.last_name) LIKE ?
          OR u2.student_number LIKE ?
        )
      )
    )`);
    params.push(s, s, s, s, s, s, s, s, s, s, s);
  }

  if (defense_type) {
    conditions.push(`EXISTS (
      SELECT 1 FROM schedule_groups sgf
      JOIN defense_schedules dsf ON sgf.schedule_id = dsf.id
      WHERE sgf.group_id = tg.id AND dsf.defense_type = ? AND dsf.status != 'cancelled'
    )`);
    params.push(defense_type);
  }

  const [groupRows] = await db.query(
    `SELECT tg.id, tg.name, tg.title, tg.type, tg.school_year, tg.set_name,
            tg.department_id, tg.leader_id, tg.adviser_id, tg.instructor_id, tg.adviser_status,
            d.code AS department_code, d.name AS department_name,
            CONCAT(l.first_name, ' ', l.last_name) AS leader_name,
            CONCAT(adv.first_name, ' ', adv.last_name) AS adviser_name,
            CONCAT(inst.first_name, ' ', inst.last_name) AS instructor_name
     FROM thesis_groups tg
     JOIN departments d   ON tg.department_id = d.id
     JOIN users l         ON tg.leader_id     = l.id
     LEFT JOIN users adv  ON tg.adviser_id    = adv.id
     LEFT JOIN users inst ON tg.instructor_id = inst.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY d.code ASC, tg.school_year DESC, tg.name ASC`,
    params
  );

  const groupIds = groupRows.map(g => g.id);
  const membersByGroup = {};
  const schedulesByGroup = {};
  const panelistsBySchedule = {};
  const evalsBySchedGroup = {};

  if (groupIds.length) {
    const [memberRows] = await db.query(
      `SELECT gm.id, gm.group_id, gm.student_id,
              COALESCE(CONCAT(u.first_name, ' ', u.last_name), gm.name) AS name,
              u.student_number, u.email
       FROM group_members gm
       LEFT JOIN users u ON gm.student_id = u.id
       WHERE gm.group_id IN (?)
       ORDER BY gm.joined_at ASC, gm.id ASC`,
      [groupIds]
    );
    memberRows.forEach(m => {
      if (!membersByGroup[m.group_id]) membersByGroup[m.group_id] = [];
      membersByGroup[m.group_id].push(m);
    });

    const [schedRows] = await db.query(
      `SELECT sg.group_id, ds.id AS schedule_id, ds.defense_type, ds.scheduled_date,
              ds.time_slots, ds.status, ds.notes, ds.venue_id, v.name AS venue_name
       FROM schedule_groups sg
       JOIN defense_schedules ds ON sg.schedule_id = ds.id
       LEFT JOIN venues v        ON ds.venue_id = v.id
       WHERE sg.group_id IN (?)
       ORDER BY FIELD(ds.status, 'completed', 'scheduled', 'rescheduled', 'cancelled'),
                ds.scheduled_date DESC, ds.id DESC`,
      [groupIds]
    );

    const scheduleIds = [...new Set(schedRows.map(s => s.schedule_id))];
    schedRows.forEach(s => {
      if (!schedulesByGroup[s.group_id]) schedulesByGroup[s.group_id] = [];
      schedulesByGroup[s.group_id].push({
        ...s,
        time_slots: parseSlots(s.time_slots),
      });
    });

    if (scheduleIds.length) {
      const [panelRows] = await db.query(
        `SELECT sp.schedule_id, sp.panelist_id, sp.role_label,
                CONCAT(u.first_name, ' ', u.last_name) AS full_name
         FROM schedule_panelists sp
         JOIN users u ON sp.panelist_id = u.id
         WHERE sp.schedule_id IN (?)
         ORDER BY FIELD(sp.role_label, 'chairperson', 'industry_panelist', 'member')`,
        [scheduleIds]
      );
      panelRows.forEach(p => {
        if (!panelistsBySchedule[p.schedule_id]) panelistsBySchedule[p.schedule_id] = [];
        panelistsBySchedule[p.schedule_id].push(p);
      });

      const [evalRows] = await db.query(
        `SELECT e.id, e.schedule_id, e.group_id, e.panelist_id, e.status, e.decision,
                e.research_output_score, e.oral_presentation_score, e.remarks, e.submitted_at,
                sp.role_label
         FROM evaluations e
         LEFT JOIN schedule_panelists sp ON sp.schedule_id = e.schedule_id AND sp.panelist_id = e.panelist_id
         WHERE e.schedule_id IN (?) AND (e.group_id IN (?) OR e.group_id IS NULL)`,
        [scheduleIds, groupIds]
      );
      evalRows.forEach(ev => {
        const key = `${ev.schedule_id}|${ev.group_id || 'any'}`;
        if (!evalsBySchedGroup[key]) evalsBySchedGroup[key] = [];
        evalsBySchedGroup[key].push(ev);
      });
    }
  }

  const programMap = new Map();
  departments.forEach(d => {
    programMap.set(d.id, {
      id: d.id,
      code: d.code,
      name: d.name,
      group_count: 0,
      stage_counts: { proposal: 0, outline: 0, 'pre-final': 0, final: 0 },
    });
  });

  const groups = groupRows.map(g => {
    const members = (membersByGroup[g.id] || []).map(m => ({
      ...m,
      is_leader: m.student_id != null && m.student_id === g.leader_id,
    }));
    const scheds = schedulesByGroup[g.id] || [];
    const stages = {};

    let highestStage = null;
    for (const stageKey of DEFENSE_STAGES) {
      const stageScheds = scheds.filter(s => s.defense_type === stageKey);
      const primary = stageScheds.find(s => s.status !== 'cancelled') || stageScheds[0] || null;
      if (!primary) {
        stages[stageKey] = {
          defense_type: stageKey,
          label: STAGE_LABELS[stageKey],
          status: 'not_scheduled',
          schedule_id: null,
          scheduled_date: null,
          time_slots: [],
          venue_name: null,
          panelists: [],
          decision: null,
          submitted_evals: 0,
          total_panelists: 0,
        };
        continue;
      }

      const panelists = panelistsBySchedule[primary.schedule_id] || [];
      const evals = (evalsBySchedGroup[`${primary.schedule_id}|${g.id}`] || [])
        .concat(evalsBySchedGroup[`${primary.schedule_id}|any`] || []);
      const submittedEvals = evals.filter(e => e.status === 'submitted');
      const chairEval = submittedEvals.find(e => e.role_label === 'chairperson') || null;

      let avgRo = null;
      let avgOp = null;
      if (include_scores && submittedEvals.length) {
        const roVals = submittedEvals.map(e => Number(e.research_output_score)).filter(n => !Number.isNaN(n));
        const opVals = submittedEvals.map(e => Number(e.oral_presentation_score)).filter(n => !Number.isNaN(n));
        if (roVals.length) avgRo = Math.round((roVals.reduce((a, b) => a + b, 0) / roVals.length) * 100) / 100;
        if (opVals.length) avgOp = Math.round((opVals.reduce((a, b) => a + b, 0) / opVals.length) * 100) / 100;
      }

      const stageObj = {
        defense_type: stageKey,
        label: STAGE_LABELS[stageKey],
        status: primary.status,
        schedule_id: primary.schedule_id,
        scheduled_date: primary.scheduled_date,
        time_slots: primary.time_slots,
        venue_name: primary.venue_name,
        panelists,
        decision: chairEval ? chairEval.decision : null,
        submitted_evals: submittedEvals.length,
        total_panelists: panelists.length,
      };
      if (include_scores) {
        stageObj.avg_research_output_score = avgRo;
        stageObj.avg_oral_presentation_score = avgOp;
      }
      stages[stageKey] = stageObj;

      if (primary.status !== 'cancelled') {
        highestStage = {
          stage: stageKey,
          label: STAGE_LABELS[stageKey],
          status: primary.status,
          decision: stageObj.decision,
        };
      }
    }

    const prog = programMap.get(g.department_id);
    if (prog) {
      prog.group_count += 1;
      for (const stageKey of DEFENSE_STAGES) {
        if (stages[stageKey].status !== 'not_scheduled' && stages[stageKey].status !== 'cancelled') {
          prog.stage_counts[stageKey] += 1;
        }
      }
    }

    return {
      ...g,
      members,
      member_names: members.map(m => m.name).filter(Boolean).join(', '),
      stages,
      current_stage: highestStage || {
        stage: null,
        label: 'Not Scheduled',
        status: 'not_scheduled',
        decision: null,
      },
    };
  });

  return {
    programs: [...programMap.values()],
    groups,
  };
}

module.exports = {
  listSchedules, getCalendar, getById,
  createSchedule, updateSchedule, updateStatus, deleteSchedule,
  uploadMinutes, getMinutesFile,
  isAutoSchedulingEnabled, setAutoSchedulingEnabled,
  getEligibleGroupsForAutoSchedule, autoSchedule,
  getDefenseMonitoring,
  SLOTS_BY_TYPE,
};
