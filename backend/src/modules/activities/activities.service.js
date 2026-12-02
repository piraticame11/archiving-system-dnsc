const db = require('../../config/database');
const fs = require('fs');

const DEFENSE_STAGES = ['proposal', 'outline', 'pre-final', 'final'];
const STAGE_LABELS = {
  proposal:    'Proposal',
  outline:     'Outline',
  'pre-final': 'Pre-Final',
  final:       'Final',
};

function parseRequiredDocs(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(s => String(s || '').trim()).filter(Boolean);
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(s => String(s || '').trim()).filter(Boolean) : [];
  } catch {
    return String(raw).split('\n').map(s => s.trim()).filter(Boolean);
  }
}

function serializeRequiredDocs(docs) {
  if (!Array.isArray(docs)) return null;
  const cleaned = docs.map(s => String(s || '').trim()).filter(Boolean);
  return cleaned.length ? JSON.stringify(cleaned) : null;
}

function normalizeSetToken(s) {
  return String(s || '').trim().toLowerCase().replace(/^set\s+/i, '');
}

function setMatches(reqSet, groupSet) {
  if (!reqSet || !reqSet.trim()) return true;
  if (!groupSet || !groupSet.trim()) return false;
  return normalizeSetToken(reqSet) === normalizeSetToken(groupSet);
}

function requirementAppliesToGroup(reqRow, group) {
  if (reqRow.group_id != null) return Number(reqRow.group_id) === Number(group.id);
  const deptOk = reqRow.department_id == null || Number(reqRow.department_id) === Number(group.department_id);
  const setOk = setMatches(reqRow.set_name, group.set_name);
  return deptOk && setOk;
}

function unlinkSafe(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {}
}

/* ─── Create Requirement / Deadline (Research Office) ────────────────── */
async function createActivity({
  instructor_id,
  defense_type = 'proposal',
  department_id,
  set_name,
  group_id,
  title,
  description,
  required_documents,
  deadline,
}) {
  if (!title || !title.trim()) {
    throw Object.assign(new Error('Requirement title is required.'), { statusCode: 400 });
  }
  if (!deadline) {
    throw Object.assign(new Error('Submission deadline is required.'), { statusCode: 400 });
  }
  const normType = DEFENSE_STAGES.includes(defense_type) ? defense_type : 'proposal';
  const cleanSet = set_name && set_name.trim() ? set_name.trim() : null;
  const deptId = department_id ? parseInt(department_id, 10) : null;
  const grpId = group_id ? parseInt(group_id, 10) : null;
  const reqDocsJson = serializeRequiredDocs(required_documents);

  const [result] = await db.query(
    `INSERT INTO activities
       (instructor_id, defense_type, department_id, set_name, group_id, title, description, required_documents, deadline)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [instructor_id, normType, deptId, cleanSet, grpId, title.trim(), description ? description.trim() : null, reqDocsJson, new Date(deadline)]
  );

  return getActivityById(result.insertId);
}

/* ─── Update Requirement / Deadline (Research Office) ────────────────── */
async function updateActivity(id, fields) {
  const existing = await getActivityById(id);
  if (!existing) throw Object.assign(new Error('Requirement not found.'), { statusCode: 404 });

  const updates = {};
  if (fields.title !== undefined) {
    if (!fields.title || !fields.title.trim()) {
      throw Object.assign(new Error('Requirement title cannot be empty.'), { statusCode: 400 });
    }
    updates.title = fields.title.trim();
  }
  if (fields.defense_type !== undefined) {
    if (!DEFENSE_STAGES.includes(fields.defense_type)) {
      throw Object.assign(new Error('Invalid defense_type.'), { statusCode: 400 });
    }
    updates.defense_type = fields.defense_type;
  }
  if (fields.department_id !== undefined) {
    updates.department_id = fields.department_id ? parseInt(fields.department_id, 10) : null;
  }
  if (fields.set_name !== undefined) {
    updates.set_name = fields.set_name && fields.set_name.trim() ? fields.set_name.trim() : null;
  }
  if (fields.group_id !== undefined) {
    updates.group_id = fields.group_id ? parseInt(fields.group_id, 10) : null;
  }
  if (fields.description !== undefined) {
    updates.description = fields.description ? fields.description.trim() : null;
  }
  if (fields.required_documents !== undefined) {
    updates.required_documents = serializeRequiredDocs(fields.required_documents);
  }
  if (fields.deadline !== undefined) {
    updates.deadline = new Date(fields.deadline);
  }

  if (Object.keys(updates).length) {
    const set = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    await db.query(`UPDATE activities SET ${set} WHERE id = ?`, [...Object.values(updates), id]);
  }

  return getActivityById(id);
}

/* ─── List All Requirements (Research Office / Staff read-only) ───────── */
async function listAllActivities({ defense_type, department_id, search } = {}) {
  const conditions = [];
  const params = [];

  if (defense_type) {
    conditions.push('a.defense_type = ?');
    params.push(defense_type);
  }
  if (department_id) {
    conditions.push('(a.department_id = ? OR a.department_id IS NULL)');
    params.push(department_id);
  }
  if (search) {
    const s = `%${search}%`;
    conditions.push('(a.title LIKE ? OR a.description LIKE ? OR a.required_documents LIKE ?)');
    params.push(s, s, s);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const [rows] = await db.query(
    `SELECT a.id, a.instructor_id, a.defense_type, a.department_id, a.set_name, a.group_id,
            a.title, a.description, a.required_documents, a.deadline, a.created_at, a.updated_at,
            CONCAT(u.first_name, ' ', u.last_name) AS created_by_name,
            d.name AS department_name, d.code AS department_code,
            tg.name AS group_name,
            COUNT(DISTINCT CASE WHEN COALESCE(asub.status, 'submitted') = 'submitted' THEN asub.id END) AS submission_count,
            COUNT(DISTINCT CASE WHEN asub.status = 'draft' THEN asub.id END) AS draft_count
     FROM activities a
     LEFT JOIN users u ON a.instructor_id = u.id
     LEFT JOIN departments d ON a.department_id = d.id
     LEFT JOIN thesis_groups tg ON a.group_id = tg.id
     LEFT JOIN activity_submissions asub ON asub.activity_id = a.id
     ${where}
     GROUP BY a.id
     ORDER BY FIELD(a.defense_type, 'proposal', 'outline', 'pre-final', 'final'), a.deadline ASC, a.created_at DESC`,
    params
  );

  return rows.map(r => ({
    ...r,
    required_documents: parseRequiredDocs(r.required_documents),
  }));
}

/* ─── List Requirements for Student ─────────────────────────────────── */
async function listActivitiesForStudent(student_id) {
  const [[membership]] = await db.query(
    `SELECT gm.group_id, tg.department_id, tg.set_name, tg.instructor_id
     FROM group_members gm
     JOIN thesis_groups tg ON gm.group_id = tg.id
     WHERE gm.student_id = ? AND tg.deleted_at IS NULL`,
    [student_id]
  );

  if (!membership) {
    const [[studentUser]] = await db.query('SELECT department_id FROM users WHERE id = ?', [student_id]);
    const deptId = studentUser?.department_id || null;
    const [rows] = await db.query(
      `SELECT a.id, a.instructor_id, a.defense_type, a.department_id, a.set_name, a.group_id,
              a.title, a.description, a.required_documents, a.deadline, a.created_at,
              CONCAT(inst.first_name, ' ', inst.last_name) AS instructor_name,
              d.code AS department_code,
              NULL AS submission_id,
              NULL AS submission_status,
              NULL AS file_name,
              NULL AS comments,
              NULL AS submitted_at,
              0 AS is_submitted,
              0 AS is_draft,
              0 AS is_late
       FROM activities a
       JOIN users inst ON a.instructor_id = inst.id
       LEFT JOIN departments d ON a.department_id = d.id
       WHERE a.group_id IS NULL
         AND (a.department_id IS NULL OR ? IS NULL OR a.department_id = ?)
       ORDER BY FIELD(a.defense_type, 'proposal', 'outline', 'pre-final', 'final'), a.deadline ASC`,
      [deptId, deptId]
    );
    return {
      has_group: false,
      group_id: null,
      set_name: null,
      activities: rows.map(r => ({
        ...r,
        required_documents: parseRequiredDocs(r.required_documents),
        files: [],
      })),
    };
  }

  const groupId = membership.group_id;
  const deptId = membership.department_id;
  const rawSet = membership.set_name ? membership.set_name.trim() : null;

  const [rows] = await db.query(
    `SELECT a.id, a.instructor_id, a.defense_type, a.department_id, a.set_name, a.group_id,
            a.title, a.description, a.required_documents, a.deadline, a.created_at,
            CONCAT(inst.first_name, ' ', inst.last_name) AS instructor_name,
            d.code AS department_code,
            asub.id AS submission_id,
            asub.status AS submission_status,
            asub.file_name,
            asub.comments,
            asub.submitted_at,
            CASE WHEN asub.id IS NOT NULL AND COALESCE(asub.status, 'submitted') = 'submitted' THEN 1 ELSE 0 END AS is_submitted,
            CASE WHEN asub.id IS NOT NULL AND asub.status = 'draft' THEN 1 ELSE 0 END AS is_draft,
            CASE WHEN COALESCE(asub.status, 'submitted') = 'submitted' AND asub.submitted_at > a.deadline THEN 1 ELSE 0 END AS is_late
     FROM activities a
     JOIN users inst ON a.instructor_id = inst.id
     LEFT JOIN departments d ON a.department_id = d.id
     LEFT JOIN activity_submissions asub ON asub.activity_id = a.id AND asub.group_id = ?
     WHERE a.group_id = ?
        OR (
          a.group_id IS NULL
          AND (a.department_id IS NULL OR ? IS NULL OR a.department_id = ?)
          AND (
            a.set_name IS NULL
            OR (
              ? IS NOT NULL
              AND (
                LOWER(TRIM(a.set_name)) = LOWER(TRIM(?))
                OR LOWER(TRIM(REPLACE(a.set_name, 'Set ', ''))) = LOWER(TRIM(REPLACE(?, 'Set ', '')))
                OR LOWER(TRIM(CONCAT('Set ', a.set_name))) = LOWER(TRIM(?))
              )
            )
          )
        )
     ORDER BY FIELD(a.defense_type, 'proposal', 'outline', 'pre-final', 'final'), a.deadline ASC`,
    [
      groupId,
      groupId,
      deptId, deptId,
      rawSet, rawSet, rawSet, rawSet,
    ]
  );

  const subIds = [...new Set(rows.map(r => r.submission_id).filter(Boolean))];
  const filesBySub = {};
  if (subIds.length) {
    const [fileRows] = await db.query(
      `SELECT id, submission_id, requirement_label, file_name, file_size, mime_type, uploaded_at
       FROM activity_submission_files
       WHERE submission_id IN (?)
       ORDER BY uploaded_at ASC, id ASC`,
      [subIds]
    );
    fileRows.forEach(f => {
      if (!filesBySub[f.submission_id]) filesBySub[f.submission_id] = [];
      filesBySub[f.submission_id].push(f);
    });
  }

  const enriched = rows.map(r => {
    const attached = r.submission_id ? (filesBySub[r.submission_id] || []) : [];
    const files = attached.length
      ? attached
      : (r.submission_id && r.file_name ? [{ id: null, submission_id: r.submission_id, file_name: r.file_name, uploaded_at: r.submitted_at }] : []);
    return {
      ...r,
      required_documents: parseRequiredDocs(r.required_documents),
      files,
    };
  });

  return { has_group: true, group_id: groupId, set_name: rawSet, activities: enriched };
}

/* ─── Get Activity by ID ─────────────────────────────────────────────── */
async function getActivityById(id) {
  const [[row]] = await db.query(
    `SELECT a.id, a.instructor_id, a.defense_type, a.department_id, a.set_name, a.group_id,
            a.title, a.description, a.required_documents, a.deadline, a.created_at, a.updated_at,
            CONCAT(u.first_name, ' ', u.last_name) AS instructor_name,
            d.name AS department_name, d.code AS department_code,
            tg.name AS group_name
     FROM activities a
     JOIN users u ON a.instructor_id = u.id
     LEFT JOIN departments d ON a.department_id = d.id
     LEFT JOIN thesis_groups tg ON a.group_id = tg.id
     WHERE a.id = ?`,
    [id]
  );
  if (!row) return null;
  return { ...row, required_documents: parseRequiredDocs(row.required_documents) };
}

/* ─── Delete Requirement (Research Office) ───────────────────────────── */
async function deleteActivity(id) {
  const [[act]] = await db.query('SELECT id FROM activities WHERE id = ?', [id]);
  if (!act) throw Object.assign(new Error('Requirement not found.'), { statusCode: 404 });

  const [fileRows] = await db.query(
    `SELECT asf.file_path
     FROM activity_submission_files asf
     JOIN activity_submissions asub ON asf.submission_id = asub.id
     WHERE asub.activity_id = ?`,
    [id]
  );
  fileRows.forEach(f => unlinkSafe(f.file_path));

  await db.query('DELETE FROM activities WHERE id = ?', [id]);
  return { message: 'Requirement deleted successfully.' };
}

/* ─── Submit or Save Draft (Student, multi-file) ─────────────────────── */
async function submitActivity({ activity_id, student_id, files = [], keep_file_ids, comments, status = 'submitted' }) {
  const normStatus = status === 'draft' ? 'draft' : 'submitted';
  const newFiles = Array.isArray(files) ? files : (files ? [files] : []);

  const cleanupNew = () => newFiles.forEach(f => unlinkSafe(f.path));

  const [[membership]] = await db.query(
    `SELECT gm.group_id, tg.name AS group_name
     FROM group_members gm
     JOIN thesis_groups tg ON gm.group_id = tg.id
     WHERE gm.student_id = ? AND tg.deleted_at IS NULL`,
    [student_id]
  );
  if (!membership) {
    cleanupNew();
    throw Object.assign(new Error('You must belong to a group to submit requirements.'), { statusCode: 400 });
  }

  const groupId = membership.group_id;

  const [[act]] = await db.query('SELECT id, title, deadline FROM activities WHERE id = ?', [activity_id]);
  if (!act) {
    cleanupNew();
    throw Object.assign(new Error('Requirement not found.'), { statusCode: 404 });
  }

  const [[existing]] = await db.query(
    'SELECT id, file_name, file_path, file_size, mime_type, status, submitted_at FROM activity_submissions WHERE activity_id = ? AND group_id = ?',
    [activity_id, groupId]
  );

  let existingFiles = [];
  if (existing) {
    const [rows] = await db.query(
      'SELECT id, file_name, file_path, file_size, mime_type FROM activity_submission_files WHERE submission_id = ? ORDER BY id ASC',
      [existing.id]
    );
    existingFiles = rows;
  }

  const keepSet = Array.isArray(keep_file_ids) ? new Set(keep_file_ids.map(Number)) : null;
  const keptFiles = keepSet
    ? existingFiles.filter(f => keepSet.has(Number(f.id)))
    : existingFiles;
  const totalFileCount = keptFiles.length + newFiles.length;

  if (normStatus === 'submitted' && totalFileCount === 0) {
    cleanupNew();
    throw Object.assign(new Error('Please upload at least one PDF or DOCX file before submitting.'), { statusCode: 400 });
  }
  if (normStatus === 'draft' && totalFileCount === 0 && !(comments && comments.trim())) {
    cleanupNew();
    throw Object.assign(new Error('Please attach at least one file or enter notes to save a draft.'), { statusCode: 400 });
  }

  const conn = await db.getConnection();
  await conn.beginTransaction();

  let submissionId;
  try {
    const submittedAt = normStatus === 'submitted' ? new Date() : null;
    if (existing) {
      submissionId = existing.id;

      // Remove dropped existing files
      if (keepSet) {
        const toRemove = existingFiles.filter(f => !keepSet.has(Number(f.id)));
        if (toRemove.length) {
          const removeIds = toRemove.map(f => f.id);
          await conn.query('DELETE FROM activity_submission_files WHERE id IN (?)', [removeIds]);
          toRemove.forEach(f => unlinkSafe(f.file_path));
        }
      }

      for (const f of newFiles) {
        await conn.query(
          `INSERT INTO activity_submission_files (submission_id, file_name, file_path, file_size, mime_type, uploaded_at)
           VALUES (?, ?, ?, ?, ?, NOW())`,
          [submissionId, f.originalname, f.path, f.size, f.mimetype]
        );
      }

      const [activeFiles] = await conn.query(
        'SELECT id, file_name, file_path, file_size, mime_type, uploaded_at FROM activity_submission_files WHERE submission_id = ? ORDER BY id ASC',
        [submissionId]
      );
      const primary = activeFiles[0] || null;

      await conn.query(
        `UPDATE activity_submissions
         SET submitted_by = ?, file_name = ?, file_path = ?, file_size = ?, mime_type = ?,
             comments = ?, status = ?, submitted_at = ?
         WHERE id = ?`,
        [
          student_id,
          primary ? primary.file_name : null,
          primary ? primary.file_path : null,
          primary ? primary.file_size : null,
          primary ? primary.mime_type : null,
          comments !== undefined ? (comments ? comments.trim() : null) : null,
          normStatus,
          normStatus === 'submitted' ? submittedAt : (existing.status === 'submitted' ? null : existing.submitted_at),
          submissionId,
        ]
      );

      await conn.commit();
      return {
        id: submissionId,
        status: normStatus,
        files: activeFiles,
        message: normStatus === 'draft' ? 'Draft saved successfully.' : 'Requirements submitted successfully.',
      };
    } else {
      const primary = newFiles[0] || null;
      const [result] = await conn.query(
        `INSERT INTO activity_submissions
           (activity_id, group_id, submitted_by, file_name, file_path, file_size, mime_type, comments, status, submitted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          activity_id,
          groupId,
          student_id,
          primary ? primary.originalname : null,
          primary ? primary.path : null,
          primary ? primary.size : null,
          primary ? primary.mimetype : null,
          comments ? comments.trim() : null,
          normStatus,
          submittedAt,
        ]
      );
      submissionId = result.insertId;

      for (const f of newFiles) {
        await conn.query(
          `INSERT INTO activity_submission_files (submission_id, file_name, file_path, file_size, mime_type, uploaded_at)
           VALUES (?, ?, ?, ?, ?, NOW())`,
          [submissionId, f.originalname, f.path, f.size, f.mimetype]
        );
      }

      const [activeFiles] = await conn.query(
        'SELECT id, file_name, file_path, file_size, mime_type, uploaded_at FROM activity_submission_files WHERE submission_id = ? ORDER BY id ASC',
        [submissionId]
      );

      await conn.commit();
      return {
        id: submissionId,
        status: normStatus,
        files: activeFiles,
        message: normStatus === 'draft' ? 'Draft saved successfully.' : 'Requirements submitted successfully.',
      };
    }
  } catch (err) {
    await conn.rollback();
    cleanupNew();
    throw err;
  } finally {
    conn.release();
  }
}

/* ─── Remove an individual file from a student's submission/draft ────── */
async function removeSubmissionFile(activity_id, file_id, student_id) {
  const [[membership]] = await db.query(
    `SELECT gm.group_id
     FROM group_members gm
     JOIN thesis_groups tg ON gm.group_id = tg.id
     WHERE gm.student_id = ? AND tg.deleted_at IS NULL`,
    [student_id]
  );
  if (!membership) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });

  const [[fileRow]] = await db.query(
    `SELECT asf.id, asf.submission_id, asf.file_path, asub.group_id, asub.activity_id, asub.status
     FROM activity_submission_files asf
     JOIN activity_submissions asub ON asf.submission_id = asub.id
     WHERE asf.id = ? AND asub.activity_id = ?`,
    [file_id, activity_id]
  );
  if (!fileRow) throw Object.assign(new Error('File not found.'), { statusCode: 404 });
  if (fileRow.group_id !== membership.group_id) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });

  await db.query('DELETE FROM activity_submission_files WHERE id = ?', [file_id]);
  unlinkSafe(fileRow.file_path);

  const [remaining] = await db.query(
    'SELECT id, file_name, file_path, file_size, mime_type FROM activity_submission_files WHERE submission_id = ? ORDER BY id ASC',
    [fileRow.submission_id]
  );
  const primary = remaining[0] || null;
  const nextStatus = remaining.length === 0 ? 'draft' : fileRow.status;

  await db.query(
    `UPDATE activity_submissions
     SET file_name = ?, file_path = ?, file_size = ?, mime_type = ?, status = ?,
         submitted_at = IF(? = 'draft', NULL, submitted_at)
     WHERE id = ?`,
    [
      primary ? primary.file_name : null,
      primary ? primary.file_path : null,
      primary ? primary.file_size : null,
      primary ? primary.mime_type : null,
      nextStatus,
      nextStatus,
      fileRow.submission_id,
    ]
  );

  return { removed: true, remaining_count: remaining.length, status: nextStatus };
}

/* ─── Get Submissions for a Requirement (Research Office / Read-only Staff) ── */
async function getSubmissions(activity_id) {
  const [[act]] = await db.query('SELECT id, deadline FROM activities WHERE id = ?', [activity_id]);
  if (!act) throw Object.assign(new Error('Requirement not found.'), { statusCode: 404 });

  const [rows] = await db.query(
    `SELECT asub.id, asub.activity_id, asub.group_id, asub.submitted_by,
            asub.file_name, asub.file_path, asub.file_size, asub.mime_type,
            asub.comments, COALESCE(asub.status, 'submitted') AS status, asub.submitted_at, asub.updated_at,
            tg.name AS group_name, tg.set_name,
            d.code AS department_code,
            CONCAT(u.first_name, ' ', u.last_name) AS submitter_name,
            u.email AS submitter_email,
            CASE WHEN COALESCE(asub.status, 'submitted') = 'submitted' AND asub.submitted_at > ? THEN 1 ELSE 0 END AS is_late
     FROM activity_submissions asub
     JOIN thesis_groups tg ON asub.group_id = tg.id
     LEFT JOIN departments d ON tg.department_id = d.id
     JOIN users u ON asub.submitted_by = u.id
     WHERE asub.activity_id = ?
     ORDER BY COALESCE(asub.submitted_at, asub.updated_at) DESC`,
    [act.deadline, activity_id]
  );

  const subIds = rows.map(r => r.id);
  const filesBySub = {};
  if (subIds.length) {
    const [fileRows] = await db.query(
      `SELECT id, submission_id, requirement_label, file_name, file_size, mime_type, uploaded_at
       FROM activity_submission_files
       WHERE submission_id IN (?)
       ORDER BY uploaded_at ASC, id ASC`,
      [subIds]
    );
    fileRows.forEach(f => {
      if (!filesBySub[f.submission_id]) filesBySub[f.submission_id] = [];
      filesBySub[f.submission_id].push(f);
    });
  }

  return rows.map(r => ({
    ...r,
    files: (filesBySub[r.id] && filesBySub[r.id].length)
      ? filesBySub[r.id]
      : (r.file_name ? [{ id: null, submission_id: r.id, file_name: r.file_name, file_size: r.file_size, mime_type: r.mime_type, uploaded_at: r.submitted_at }] : []),
  }));
}

/* ─── Get Submission File (legacy first-file endpoint) ────────────────── */
async function getSubmissionFile(submission_id, user) {
  const [[sub]] = await db.query(
    `SELECT asub.id, asub.activity_id, asub.group_id, asub.file_name, asub.file_path, asub.file_size, asub.mime_type
     FROM activity_submissions asub
     WHERE asub.id = ?`,
    [submission_id]
  );
  if (!sub) return null;

  if (user.role === 'student') {
    const [[membership]] = await db.query(
      'SELECT 1 FROM group_members WHERE group_id = ? AND student_id = ?',
      [sub.group_id, user.id]
    );
    if (!membership) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
  }

  if (sub.file_path) return sub;

  const [[firstFile]] = await db.query(
    'SELECT file_name, file_path, file_size, mime_type FROM activity_submission_files WHERE submission_id = ? ORDER BY id ASC LIMIT 1',
    [submission_id]
  );
  return firstFile ? { ...sub, ...firstFile } : null;
}

/* ─── Get Individual File from activity_submission_files ─────────────── */
async function getIndividualSubmissionFile(activity_id, file_id, user) {
  const [[row]] = await db.query(
    `SELECT asf.id, asf.submission_id, asf.file_name, asf.file_path, asf.file_size, asf.mime_type,
            asub.group_id, asub.activity_id
     FROM activity_submission_files asf
     JOIN activity_submissions asub ON asf.submission_id = asub.id
     WHERE asf.id = ? AND asub.activity_id = ?`,
    [file_id, activity_id]
  );
  if (!row) return null;

  if (user.role === 'student') {
    const [[membership]] = await db.query(
      'SELECT 1 FROM group_members WHERE group_id = ? AND student_id = ?',
      [row.group_id, user.id]
    );
    if (!membership) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
  }

  return row;
}

/* ─── Get All Sets, Programs & Groups for Research Office ────────────── */
async function getAllSetsAndGroups() {
  const [sets] = await db.query(
    `SELECT DISTINCT tg.set_name, tg.department_id, d.code AS department_code, d.name AS department_name
     FROM thesis_groups tg
     LEFT JOIN departments d ON tg.department_id = d.id
     WHERE tg.set_name IS NOT NULL AND tg.deleted_at IS NULL
     ORDER BY tg.set_name ASC`
  );

  const [groups] = await db.query(
    `SELECT tg.id, tg.name, tg.set_name, tg.department_id, d.code AS department_code
     FROM thesis_groups tg
     LEFT JOIN departments d ON tg.department_id = d.id
     WHERE tg.deleted_at IS NULL
     ORDER BY tg.name ASC`
  );

  return { sets, groups };
}

/* ═══════════════════════════════════════════════════════════════════════
   STUDENT PROGRESS DASHBOARD (accessible to all system roles)
   Organized by academic program; tracks required documents & submissions
   from Proposal -> Outline -> Pre-Final -> Final Defense.
   ═══════════════════════════════════════════════════════════════════════ */
async function getStudentProgress({ user, search, department_id, school_year, defense_type } = {}) {
  const [departments] = await db.query(
    `SELECT id, code, name FROM departments ORDER BY code ASC, name ASC`
  );

  const [rawReqs] = await db.query(
    `SELECT a.id, a.defense_type, a.department_id, a.set_name, a.group_id,
            a.title, a.description, a.required_documents, a.deadline, a.created_at,
            d.code AS department_code, d.name AS department_name
     FROM activities a
     LEFT JOIN departments d ON a.department_id = d.id
     ORDER BY FIELD(a.defense_type, 'proposal', 'outline', 'pre-final', 'final'), a.deadline ASC, a.id ASC`
  );

  const requirements = rawReqs.map(r => ({
    ...r,
    defense_type: DEFENSE_STAGES.includes(r.defense_type) ? r.defense_type : 'proposal',
    required_documents: parseRequiredDocs(r.required_documents),
  }));

  const conditions = ['tg.deleted_at IS NULL'];
  const params = [];

  if (user && user.role === 'student') {
    conditions.push('EXISTS (SELECT 1 FROM group_members gms WHERE gms.group_id = tg.id AND gms.student_id = ?)');
    params.push(user.id);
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
          gm2.name LIKE ? OR u2.first_name LIKE ? OR u2.last_name LIKE ?
          OR CONCAT(u2.first_name, ' ', u2.last_name) LIKE ? OR u2.student_number LIKE ?
        )
      )
    )`);
    params.push(s, s, s, s, s, s, s, s, s, s, s);
  }

  const [groupRows] = await db.query(
    `SELECT tg.id, tg.name, tg.title, tg.type, tg.school_year, tg.set_name,
            tg.department_id, tg.leader_id, tg.adviser_id, tg.instructor_id,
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
  const subsByGroupAct = {};
  const filesBySub = {};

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

    const [subRows] = await db.query(
      `SELECT id, activity_id, group_id, submitted_by, file_name, comments,
              COALESCE(status, 'submitted') AS status, submitted_at, updated_at
       FROM activity_submissions
       WHERE group_id IN (?)`,
      [groupIds]
    );
    const subIds = subRows.map(s => s.id);
    subRows.forEach(s => {
      subsByGroupAct[`${s.group_id}|${s.activity_id}`] = s;
    });

    if (subIds.length) {
      const [fileRows] = await db.query(
        `SELECT id, submission_id, requirement_label, file_name, file_size, mime_type, uploaded_at
         FROM activity_submission_files
         WHERE submission_id IN (?)
         ORDER BY uploaded_at ASC, id ASC`,
        [subIds]
      );
      fileRows.forEach(f => {
        if (!filesBySub[f.submission_id]) filesBySub[f.submission_id] = [];
        filesBySub[f.submission_id].push(f);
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
    });
  });

  const groups = [];
  for (const g of groupRows) {
    const members = (membersByGroup[g.id] || []).map(m => ({
      ...m,
      is_leader: m.student_id != null && m.student_id === g.leader_id,
    }));

    const stages = {};
    for (const stageKey of DEFENSE_STAGES) {
      const stageReqs = requirements.filter(r => r.defense_type === stageKey && requirementAppliesToGroup(r, g));
      const reqItems = stageReqs.map(r => {
        const sub = subsByGroupAct[`${g.id}|${r.id}`] || null;
        let submissionStatus = 'not_submitted';
        let files = [];
        if (sub) {
          submissionStatus = sub.status === 'draft' ? 'draft' : 'submitted';
          files = (filesBySub[sub.id] && filesBySub[sub.id].length)
            ? filesBySub[sub.id]
            : (sub.file_name ? [{ id: null, submission_id: sub.id, file_name: sub.file_name, uploaded_at: sub.submitted_at }] : []);
        }
        const isLate = submissionStatus === 'submitted' && sub?.submitted_at && new Date(sub.submitted_at) > new Date(r.deadline);
        return {
          id: r.id,
          title: r.title,
          description: r.description,
          required_documents: r.required_documents,
          deadline: r.deadline,
          submission_id: sub ? sub.id : null,
          submission_status: submissionStatus,
          is_late: Boolean(isLate),
          submitted_at: sub ? sub.submitted_at : null,
          comments: sub ? sub.comments : null,
          files,
        };
      });

      const totalRequired = reqItems.length;
      const submittedCount = reqItems.filter(i => i.submission_status === 'submitted').length;
      const draftCount = reqItems.filter(i => i.submission_status === 'draft').length;

      let stageStatus = 'no_requirements';
      if (totalRequired > 0) {
        if (submittedCount === totalRequired) stageStatus = 'completed';
        else if (submittedCount > 0 || draftCount > 0) stageStatus = 'in_progress';
        else stageStatus = 'pending';
      }

      stages[stageKey] = {
        defense_type: stageKey,
        label: STAGE_LABELS[stageKey],
        total_required: totalRequired,
        submitted_count: submittedCount,
        draft_count: draftCount,
        stage_status: stageStatus,
        requirements: reqItems,
      };
    }

    if (defense_type && (!stages[defense_type] || stages[defense_type].total_required === 0)) {
      continue;
    }

    const prog = programMap.get(g.department_id);
    if (prog) prog.group_count += 1;

    groups.push({
      ...g,
      members,
      member_names: members.map(m => m.name).filter(Boolean).join(', '),
      stages,
    });
  }

  return {
    programs: [...programMap.values()],
    requirements,
    groups,
  };
}

module.exports = {
  createActivity,
  updateActivity,
  listAllActivities,
  listActivitiesForStudent,
  getActivityById,
  deleteActivity,
  submitActivity,
  removeSubmissionFile,
  getSubmissions,
  getSubmissionFile,
  getIndividualSubmissionFile,
  getAllSetsAndGroups,
  getStudentProgress,
};
