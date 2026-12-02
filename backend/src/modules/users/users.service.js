const db       = require('../../config/database');
const bcrypt   = require('bcryptjs');
const path     = require('path');
const fs       = require('fs');
const XLSX     = require('xlsx');
const { paginatedResponse } = require('../../utils/pagination');

async function listUsers({ search, role, status, page = 1, limit = 20, requesterRole }) {
  const p = Math.max(1, parseInt(page) || 1);
  const l = Math.max(1, parseInt(limit) || 20);
  const offset = (p - 1) * l;
  const conditions = ['u.deleted_at IS NULL'];
  const params = [];

  if (requesterRole !== 'superadmin') conditions.push("r.name != 'superadmin'");

  if (search) {
    conditions.push(
      '(u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ? OR u.student_number LIKE ?)'
    );
    const s = `%${search}%`;
    params.push(s, s, s, s);
  }
  if (role) {
    if (role.includes(',')) {
      const roles = role.split(',').map(r => r.trim()).filter(Boolean);
      conditions.push(`r.name IN (${roles.map(() => '?').join(',')})`);
      params.push(...roles);
    } else {
      conditions.push('r.name = ?');
      params.push(role);
    }
  }
  if (status === 'active')   conditions.push('u.is_active = 1');
  if (status === 'inactive') conditions.push('u.is_active = 0');

  const where = conditions.join(' AND ');
  const base  = `FROM users u JOIN roles r ON u.role_id = r.id LEFT JOIN departments d ON u.department_id = d.id WHERE ${where}`;

  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total ${base}`, params);
  const [rows] = await db.query(
    `SELECT u.id, u.first_name, u.last_name, u.email, u.student_number,
            u.is_active, u.is_email_verified, u.created_at, u.department_id,
            r.id AS role_id, r.name AS role,
            d.name AS department_name, d.code AS department_code,
            COALESCE(pa.chairperson_count, 0)       AS chairperson_count,
            COALESCE(pa.member_count, 0)            AS member_count,
            COALESCE(pa.total_panel_assignments, 0) AS total_panel_assignments
     FROM users u
     JOIN roles r ON u.role_id = r.id
     LEFT JOIN departments d ON u.department_id = d.id
     LEFT JOIN (
       SELECT sp.panelist_id,
              SUM(CASE WHEN sp.role_label = 'chairperson' THEN 1 ELSE 0 END) AS chairperson_count,
              SUM(CASE WHEN sp.role_label = 'member'      THEN 1 ELSE 0 END) AS member_count,
              COUNT(*) AS total_panel_assignments
       FROM schedule_panelists sp
       JOIN defense_schedules ds ON sp.schedule_id = ds.id
       WHERE ds.status != 'cancelled'
       GROUP BY sp.panelist_id
     ) pa ON pa.panelist_id = u.id
     WHERE ${where}
     ORDER BY u.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, l, offset]
  );

  return paginatedResponse(rows, total, p, l);
}

async function getUserById(id, requesterRole = 'superadmin') {
  const conditions = ['u.id = ?', 'u.deleted_at IS NULL'];
  const params = [id];
  if (requesterRole !== 'superadmin') conditions.push("r.name != 'superadmin'");

  const [rows] = await db.query(
    `SELECT u.id, u.first_name, u.last_name, u.email, u.student_number,
            u.is_active, u.is_email_verified, u.created_at, u.updated_at, u.department_id,
            r.id AS role_id, r.name AS role,
            d.name AS department_name, d.code AS department_code
     FROM users u
     JOIN roles r ON u.role_id = r.id
     LEFT JOIN departments d ON u.department_id = d.id
     WHERE ${conditions.join(' AND ')}`,
    params
  );
  return rows[0] || null;
}

async function createUser({ first_name, last_name, email, password, role, department_id, student_number, is_active }) {
  const [[roleRow]] = await db.query('SELECT id FROM roles WHERE name = ?', [role]);
  if (!roleRow) throw Object.assign(new Error('Invalid role'), { statusCode: 400 });

  const [[existing]] = await db.query(
    'SELECT id FROM users WHERE email = ? AND deleted_at IS NULL', [email]
  );
  if (existing) throw Object.assign(new Error('Email is already in use'), { statusCode: 409 });

  const password_hash = await bcrypt.hash(password, 12);
  const [result] = await db.query(
    `INSERT INTO users (role_id, department_id, student_number, first_name, last_name, email,
                        password_hash, is_active, is_email_verified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [roleRow.id, department_id || null, student_number || null,
     first_name, last_name, email, password_hash, is_active ? 1 : 0]
  );
  return getUserById(result.insertId);
}

async function updateUser(id, fields) {
  const user = await getUserById(id);
  if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });

  const updates = {};
  const { first_name, last_name, email, role, department_id, student_number, is_active, password } = fields;

  if (first_name    !== undefined) updates.first_name    = first_name;
  if (last_name     !== undefined) updates.last_name     = last_name;
  if (student_number !== undefined) updates.student_number = student_number || null;
  if (department_id  !== undefined) updates.department_id  = department_id  || null;
  if (is_active      !== undefined) updates.is_active      = is_active ? 1 : 0;

  if (email !== undefined) {
    const [[dup]] = await db.query(
      'SELECT id FROM users WHERE email = ? AND id != ? AND deleted_at IS NULL', [email, id]
    );
    if (dup) throw Object.assign(new Error('Email is already in use'), { statusCode: 409 });
    updates.email = email;
  }

  if (role !== undefined) {
    const [[roleRow]] = await db.query('SELECT id FROM roles WHERE name = ?', [role]);
    if (!roleRow) throw Object.assign(new Error('Invalid role'), { statusCode: 400 });
    updates.role_id = roleRow.id;
  }

  if (password) updates.password_hash = await bcrypt.hash(password, 12);

  if (!Object.keys(updates).length) return user;

  const set = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  await db.query(`UPDATE users SET ${set} WHERE id = ?`, [...Object.values(updates), id]);
  return getUserById(id);
}

async function deleteUser(id) {
  const user = await getUserById(id);
  if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });
  await db.query('UPDATE users SET deleted_at = NOW() WHERE id = ?', [id]);
}

async function toggleActive(id) {
  const user = await getUserById(id);
  if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });
  const next = user.is_active ? 0 : 1;
  await db.query('UPDATE users SET is_active = ? WHERE id = ?', [next, id]);
  return getUserById(id);
}

async function resetPassword(id, newPassword) {
  const user = await getUserById(id);
  if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });
  const hash = await bcrypt.hash(newPassword, 12);
  await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, id]);
}

async function importStudents(filePath, department_id, adviser_id = null) {
  let workbook;
  try {
    workbook = XLSX.readFile(filePath);
  } finally {
    try { fs.unlinkSync(filePath); } catch (_) {}
  }

  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const rows  = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' });

  const dataRows = rows.slice(1).filter(r => r.some(c => String(c).trim()));

  const [[studentRole]] = await db.query('SELECT id FROM roles WHERE name = ?', ['student']);
  if (!studentRole) throw Object.assign(new Error('Student role not found'), { statusCode: 500 });

  if (department_id) {
    const [[dept]] = await db.query('SELECT id FROM departments WHERE id = ?', [department_id]);
    if (!dept) throw Object.assign(new Error('Selected department does not exist'), { statusCode: 400 });
  }

  const results = { created: 0, skipped: [], errors: [], credentials: [] };

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const rowNum = i + 2;

    const id_number      = String(row[0] || '').trim();
    const last_name      = String(row[1] || '').trim();
    const first_name     = String(row[2] || '').trim();
    const middle_initial = String(row[3] || '').trim().slice(0, 5) || null;

    if (!first_name || !last_name || !id_number) {
      results.errors.push({ row: rowNum, reason: 'Missing required fields (Student ID, Student Last Name, Student First Name)' });
      continue;
    }

    const initials  = first_name.split(/\s+/).map(w => w[0]).join('').toLowerCase();
    const emailBase = last_name.toLowerCase().replace(/\s+/g, '');
    const email     = `${initials}${emailBase}${id_number}@aces.edu.ph`;
    const password  = `welcome@${id_number.replace(/[^a-zA-Z0-9]/g, '')}`;

    const [[existing]] = await db.query(
      'SELECT id FROM users WHERE email = ? AND deleted_at IS NULL', [email]
    );
    if (existing) {
      results.skipped.push({ row: rowNum, email, reason: 'Account already exists' });
      continue;
    }

    try {
      const password_hash = await bcrypt.hash(password, 10);
      await db.query(
        `INSERT INTO users (role_id, department_id, adviser_id, student_number, first_name, last_name, middle_initial, email,
                            password_hash, is_active, is_email_verified, must_change_password)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)`,
        [studentRole.id, department_id || null, adviser_id || null, id_number, first_name, last_name, middle_initial, email, password_hash]
      );
      results.created++;
      results.credentials.push({ first_name, last_name, email, password });
    } catch (err) {
      results.errors.push({ row: rowNum, reason: err.message });
    }
  }

  return results;
}

function generateCredentialsExport(credentials) {
  const wb = XLSX.utils.book_new();

  const wsData = [
    ['First Name', 'Last Name', 'Email (Username)', 'Default Password'],
    ...credentials.map(c => [c.first_name, c.last_name, c.email, c.password]),
  ];

  const ws = XLSX.utils.aoa_to_sheet(wsData);
  ws['!cols'] = [{ wch: 22 }, { wch: 22 }, { wch: 40 }, { wch: 20 }];

  XLSX.utils.book_append_sheet(wb, ws, 'Credentials');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function generateStudentImportTemplate() {
  const wb = XLSX.utils.book_new();

  const wsData = [
    ['Student ID', 'Student Last Name', 'Student First Name', 'Student Initial'],
    ['2021-00163', 'Gloria',            'Howard',              'G'],
    ['2022-00045', 'Santos',            'Maria Clara',         'D'],
  ];

  const ws = XLSX.utils.aoa_to_sheet(wsData);

  ws['!cols'] = [
    { wch: 15 },
    { wch: 20 },
    { wch: 20 },
    { wch: 14 },
  ];

  XLSX.utils.book_append_sheet(wb, ws, 'Students');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = { listUsers, getUserById, createUser, updateUser, deleteUser, toggleActive, resetPassword, importStudents, generateStudentImportTemplate, generateCredentialsExport };
