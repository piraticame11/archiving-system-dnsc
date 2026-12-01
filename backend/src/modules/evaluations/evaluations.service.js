const db = require('../../config/database');
const { paginatedResponse } = require('../../utils/pagination');

const BASE_SELECT = `
  SELECT e.id, e.schedule_id, e.panelist_id, e.submission_id, e.group_id,
         e.score, e.research_output_score, e.oral_presentation_score,
         e.decision, e.remarks, e.status, e.submitted_at, e.created_at, e.updated_at,
         CONCAT(p.first_name, ' ', p.last_name) AS panelist_name,
         ds.scheduled_date, ds.time_slots,
         ts.title AS submission_title, ts.type AS submission_type, ts.school_year,
         v.name AS venue_name
  FROM evaluations e
  JOIN users p                    ON e.panelist_id    = p.id
  JOIN defense_schedules ds       ON e.schedule_id    = ds.id
  LEFT JOIN thesis_submissions ts ON e.submission_id  = ts.id
  LEFT JOIN venues v              ON ds.venue_id      = v.id`;

const DECISIONS = ['approved', 'major_revisions', 'minor_revisions'];

/* ─── rubric criteria (Research Output + Oral Presentation) ──────────── */
async function listCriteria({ includeInactive = false } = {}) {
  const where = includeInactive ? '' : 'WHERE is_active = 1';
  const [rows] = await db.query(
    `SELECT id, defense_type, rubric_group, name, description, max_score, weight, sort_order, is_active
     FROM evaluation_criteria
     ${where}
     ORDER BY rubric_group ASC, sort_order ASC, id ASC`
  );
  return rows;
}

async function createCriterion({ rubric_group, name, description, max_score, sort_order }) {
  let order = sort_order;
  if (order === undefined || order === null) {
    const [[row]] = await db.query(
      'SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM evaluation_criteria WHERE rubric_group = ?',
      [rubric_group]
    );
    order = row ? row.next_order : 1;
  }
  const scoreVal = Number(max_score);
  const [result] = await db.query(
    `INSERT INTO evaluation_criteria
       (defense_type, rubric_group, name, description, max_score, weight, sort_order, is_active)
     VALUES ('proposal', ?, ?, ?, ?, ?, ?, 1)`,
    [rubric_group, name.trim(), description ? description.trim() : null, scoreVal, scoreVal, order]
  );
  const [[created]] = await db.query(
    `SELECT id, defense_type, rubric_group, name, description, max_score, weight, sort_order, is_active
     FROM evaluation_criteria WHERE id = ?`,
    [result.insertId]
  );
  return created;
}

async function updateCriterion(criteriaId, fields) {
  const [[existing]] = await db.query(
    'SELECT id FROM evaluation_criteria WHERE id = ?',
    [criteriaId]
  );
  if (!existing) throw Object.assign(new Error('Rubric criterion not found'), { statusCode: 404 });

  const updates = {};
  if (fields.rubric_group !== undefined) updates.rubric_group = fields.rubric_group;
  if (fields.name         !== undefined) updates.name         = fields.name.trim();
  if (fields.description  !== undefined) updates.description  = fields.description ? fields.description.trim() : null;
  if (fields.max_score    !== undefined) {
    updates.max_score = Number(fields.max_score);
    updates.weight    = Number(fields.max_score);
  }
  if (fields.sort_order   !== undefined) updates.sort_order   = parseInt(fields.sort_order, 10);
  if (fields.is_active    !== undefined) updates.is_active    = fields.is_active ? 1 : 0;

  if (Object.keys(updates).length) {
    const set = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    await db.query(`UPDATE evaluation_criteria SET ${set} WHERE id = ?`, [...Object.values(updates), criteriaId]);
  }

  const [[updated]] = await db.query(
    `SELECT id, defense_type, rubric_group, name, description, max_score, weight, sort_order, is_active
     FROM evaluation_criteria WHERE id = ?`,
    [criteriaId]
  );
  return updated;
}

async function deleteCriterion(criteriaId) {
  const [[existing]] = await db.query(
    'SELECT id FROM evaluation_criteria WHERE id = ?',
    [criteriaId]
  );
  if (!existing) throw Object.assign(new Error('Rubric criterion not found'), { statusCode: 404 });

  const [[{ cnt }]] = await db.query(
    'SELECT COUNT(*) AS cnt FROM scores WHERE criteria_id = ?',
    [criteriaId]
  );
  if (cnt > 0) {
    await db.query('UPDATE evaluation_criteria SET is_active = 0 WHERE id = ?', [criteriaId]);
    return { id: criteriaId, deactivated: true, deleted: false };
  }
  await db.query('DELETE FROM evaluation_criteria WHERE id = ?', [criteriaId]);
  return { id: criteriaId, deactivated: false, deleted: true };
}

async function attachScores(evaluation) {
  if (!evaluation) return evaluation;
  const [rows] = await db.query(
    `SELECT s.criteria_id, s.raw_score,
            ec.rubric_group, ec.name AS criteria_name, ec.description AS criteria_description,
            ec.max_score, ec.weight, ec.sort_order
     FROM scores s
     JOIN evaluation_criteria ec ON s.criteria_id = ec.id
     WHERE s.evaluation_id = ?
     ORDER BY ec.rubric_group ASC, ec.sort_order ASC, ec.id ASC`,
    [evaluation.id]
  );
  evaluation.scores = rows;
  return evaluation;
}

/* ─── list ─────────────────────────────────────────────────────────── */
async function listEvaluations({ panelist_id, schedule_id, group_id, department_id, defense_type, search, status, page, limit }) {
  const offset     = (page - 1) * limit;
  const conditions = [];
  const params     = [];

  if (panelist_id)   { conditions.push('e.panelist_id = ?');   params.push(panelist_id); }
  if (schedule_id)   { conditions.push('e.schedule_id = ?');   params.push(schedule_id); }
  if (group_id)      { conditions.push('COALESCE(e.group_id, sg_fb.group_id, ts.group_id) = ?'); params.push(group_id); }
  if (department_id) { conditions.push('tg.department_id = ?'); params.push(department_id); }
  if (defense_type)  { conditions.push('ds.defense_type = ?'); params.push(defense_type); }
  if (status)        { conditions.push('e.status = ?');        params.push(status); }
  if (search) {
    const s = `%${search}%`;
    conditions.push(`(
      tg.name LIKE ? OR tg.title LIKE ? OR ts.title LIKE ?
      OR CONCAT(p.first_name, ' ', p.last_name) LIKE ?
      OR EXISTS (
        SELECT 1 FROM group_members gm2
        LEFT JOIN users u2 ON gm2.student_id = u2.id
        WHERE gm2.group_id = tg.id AND (
          gm2.name LIKE ? OR CONCAT(u2.first_name, ' ', u2.last_name) LIKE ? OR u2.student_number LIKE ?
        )
      )
    )`);
    params.push(s, s, s, s, s, s, s);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const from  = `FROM evaluations e
    JOIN users p                    ON e.panelist_id   = p.id
    JOIN defense_schedules ds       ON e.schedule_id   = ds.id
    LEFT JOIN thesis_submissions ts ON e.submission_id = ts.id
    LEFT JOIN (
      SELECT schedule_id, MIN(group_id) AS group_id
      FROM schedule_groups
      GROUP BY schedule_id
    ) sg_fb                         ON sg_fb.schedule_id = e.schedule_id AND e.group_id IS NULL
    LEFT JOIN thesis_groups tg      ON tg.id = COALESCE(e.group_id, sg_fb.group_id, ts.group_id)
    LEFT JOIN departments d         ON tg.department_id = d.id
    LEFT JOIN schedule_panelists sp ON sp.schedule_id = e.schedule_id AND sp.panelist_id = e.panelist_id
    LEFT JOIN venues v              ON ds.venue_id     = v.id
    ${where}`;

  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total ${from}`, params);
  const [rows] = await db.query(
    `SELECT e.id, e.schedule_id, e.panelist_id, e.submission_id,
            COALESCE(e.group_id, sg_fb.group_id, ts.group_id) AS group_id,
            e.score, e.research_output_score, e.oral_presentation_score,
            e.decision, e.remarks, e.status, e.submitted_at, e.created_at, e.updated_at,
            CONCAT(p.first_name, ' ', p.last_name) AS panelist_name,
            sp.role_label AS panel_role,
            ds.defense_type, ds.scheduled_date, ds.time_slots,
            tg.name AS group_name, tg.title AS group_title, tg.set_name, tg.school_year AS group_school_year,
            d.id AS department_id, d.code AS department_code, d.name AS department_name,
            ts.title AS submission_title, ts.type AS submission_type, ts.school_year,
            v.name AS venue_name
     ${from}
     ORDER BY ds.scheduled_date DESC, e.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return paginatedResponse(rows, total, page, limit);
}

function parseSlots(raw) {
  try { return JSON.parse(raw || '[]'); } catch { return []; }
}

async function attachGroups(row) {
  if (!row) return row;
  const [groups] = await db.query(
    `SELECT tg.id, tg.name, tg.title AS group_title
     FROM schedule_groups sg
     JOIN thesis_groups tg ON sg.group_id = tg.id
     WHERE sg.schedule_id = ?`,
    [row.schedule_id]
  );
  for (const g of groups) {
    const [titles] = await db.query(
      'SELECT id, title, display_order FROM group_titles WHERE group_id = ? ORDER BY display_order ASC',
      [g.id]
    );
    g.titles = titles;
  }
  row.groups = groups;
  row.time_slots = parseSlots(row.time_slots);
  return row;
}

/* ─── single ────────────────────────────────────────────────────────── */
async function getById(id) {
  const [[row]] = await db.query(`${BASE_SELECT} WHERE e.id = ?`, [id]);
  const ev = await attachGroups(row || null);
  return attachScores(ev);
}

/* Returns ALL evaluations for a schedule by this panelist (one per group). */
async function getByScheduleAndPanelist(schedule_id, panelist_id) {
  const [rows] = await db.query(
    `SELECT e.id, e.schedule_id, e.panelist_id, e.submission_id, e.group_id,
            e.score, e.research_output_score, e.oral_presentation_score,
            e.decision, e.remarks, e.status, e.submitted_at, e.created_at, e.updated_at
     FROM evaluations e
     WHERE e.schedule_id = ? AND e.panelist_id = ?`,
    [schedule_id, panelist_id]
  );
  for (const row of rows) await attachScores(row);
  return rows;
}

/* ─── save this panelist's per-criteria scores, return the two rubric totals ── */
async function saveScores(evaluationId, scores, externalConn = null) {
  const conn = externalConn || await db.getConnection();
  const shouldCommit = !externalConn;
  if (shouldCommit) await conn.beginTransaction();

  try {
    const criteria = await listCriteria();
    const criteriaMap = new Map(criteria.map(c => [c.id, c]));

    const clean = (scores || []).filter(s => criteriaMap.has(s.criteria_id) && s.raw_score != null);
    for (const s of clean) {
      const c = criteriaMap.get(s.criteria_id);
      if (s.raw_score < 0 || s.raw_score > Number(c.max_score)) {
        throw Object.assign(
          new Error(`"${c.name}" must be between 0 and ${c.max_score}.`),
          { statusCode: 400 }
        );
      }
    }

    await conn.query('DELETE FROM scores WHERE evaluation_id = ?', [evaluationId]);
    if (clean.length) {
      const values = clean.map(s => [evaluationId, s.criteria_id, s.raw_score]);
      await conn.query('INSERT INTO scores (evaluation_id, criteria_id, raw_score) VALUES ?', [values]);
    }

    const totals = { research_output: 0, oral_presentation: 0 };
    const counts = { research_output: 0, oral_presentation: 0 };
    for (const s of clean) {
      const c = criteriaMap.get(s.criteria_id);
      totals[c.rubric_group] += Number(s.raw_score);
      counts[c.rubric_group] += 1;
    }
    const expected = { research_output: 0, oral_presentation: 0 };
    criteria.forEach(c => { expected[c.rubric_group] += 1; });

    if (shouldCommit) await conn.commit();

    return {
      research_output_score:   counts.research_output   === expected.research_output   ? totals.research_output   : null,
      oral_presentation_score: counts.oral_presentation === expected.oral_presentation ? totals.oral_presentation : null,
    };
  } catch (err) {
    if (shouldCommit) await conn.rollback();
    throw err;
  } finally {
    if (shouldCommit) conn.release();
  }
}

/* ─── upsert (save draft or submit) ────────────────────────────────── */
async function upsertEvaluation({ schedule_id, panelist_id, group_id, scores, decision, remarks, submit }) {
  if (decision != null && !DECISIONS.includes(decision)) {
    throw Object.assign(new Error('Invalid decision value'), { statusCode: 400 });
  }

  const conn = await db.getConnection();
  await conn.beginTransaction();

  try {
    /* verify panelist is assigned to this schedule */
    const [[assigned]] = await conn.query(
      'SELECT 1 FROM schedule_panelists WHERE schedule_id = ? AND panelist_id = ?',
      [schedule_id, panelist_id]
    );
    if (!assigned) throw Object.assign(new Error('You are not assigned to this schedule'), { statusCode: 403 });

    /* if group_id provided, verify the group belongs to this schedule */
    if (group_id != null) {
      const [[inSched]] = await conn.query(
        'SELECT 1 FROM schedule_groups WHERE schedule_id = ? AND group_id = ?',
        [schedule_id, group_id]
      );
      if (!inSched) throw Object.assign(new Error('Group is not part of this schedule'), { statusCode: 400 });
    }

    /* get submission_id from schedule (may be null for group-based schedules) */
    const [[sched]] = await conn.query(
      'SELECT submission_id FROM defense_schedules WHERE id = ?', [schedule_id]
    );
    if (!sched) throw Object.assign(new Error('Schedule not found'), { statusCode: 404 });

    const newStatus   = submit ? 'submitted' : 'pending';
    const submittedAt = submit ? new Date() : null;
    const gid         = group_id ?? null;

    /* NULL-safe equality: <=> matches NULL = NULL */
    const [[existing]] = await conn.query(
      'SELECT id, status FROM evaluations WHERE schedule_id = ? AND panelist_id = ? AND group_id <=> ?',
      [schedule_id, panelist_id, gid]
    );

    let evaluationId;
    if (existing) {
      if (existing.status === 'submitted')
        throw Object.assign(new Error('Evaluation already submitted and cannot be edited'), { statusCode: 400 });
      evaluationId = existing.id;
    } else {
      const [result] = await conn.query(
        `INSERT INTO evaluations (schedule_id, panelist_id, group_id, submission_id, status)
         VALUES (?, ?, ?, ?, 'pending')`,
        [schedule_id, panelist_id, gid, sched.submission_id]
      );
      evaluationId = result.insertId;
    }

    const totals = await saveScores(evaluationId, scores, conn);

    if (submit) {
      if (totals.research_output_score == null || totals.oral_presentation_score == null) {
        throw Object.assign(
          new Error('Please score every criterion in both rubrics before submitting.'),
          { statusCode: 400 }
        );
      }
      for (const s of (scores || [])) {
        if (s.raw_score == null || Number(s.raw_score) <= 0) {
          throw Object.assign(
            new Error('All criteria scores must be greater than 0.'),
            { statusCode: 400 }
          );
        }
      }
    }

    await conn.query(
      `UPDATE evaluations
       SET decision = ?, remarks = ?, status = ?, submitted_at = COALESCE(submitted_at, ?),
           research_output_score = ?, oral_presentation_score = ?
       WHERE id = ?`,
      [decision ?? null, remarks ?? null, newStatus, submittedAt,
       totals.research_output_score, totals.oral_presentation_score, evaluationId]
    );

    await conn.commit();
    return getById(evaluationId);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/* ─── the chairperson's decision is the official/overall outcome ────── */
async function getChairpersonDecision({ group_id, submission_id, schedule_id }) {
  const conditions = ["e.status = 'submitted'", "sp.role_label = 'chairperson'"];
  const params = [];
  if (group_id) {
    conditions.push('e.group_id = ?');
    params.push(group_id);
  } else if (submission_id) {
    conditions.push('e.submission_id = ? AND e.group_id IS NULL');
    params.push(submission_id);
  } else {
    return null;
  }
  if (schedule_id) {
    conditions.push('e.schedule_id = ?');
    params.push(schedule_id);
  }

  const [[row]] = await db.query(
    `SELECT e.decision, e.schedule_id, ds.defense_type, ds.scheduled_date
     FROM evaluations e
     JOIN defense_schedules ds  ON e.schedule_id = ds.id
     JOIN schedule_panelists sp ON sp.schedule_id = e.schedule_id AND sp.panelist_id = e.panelist_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY ds.scheduled_date DESC, e.submitted_at DESC
     LIMIT 1`,
    params
  );
  return row || null;
}

/* ─── student: decision + comments for own group (never scores) ────── */
async function getStudentScores(student_id) {
  const [[membership]] = await db.query(
    'SELECT group_id FROM group_members WHERE student_id = ? LIMIT 1',
    [student_id]
  );
  if (!membership) return { group: null, schedules: [] };

  const group_id = membership.group_id;

  const [[group]] = await db.query(
    `SELECT tg.id, tg.name, tg.title, tg.school_year,
            CONCAT(a.first_name, ' ', a.last_name) AS adviser_name
     FROM thesis_groups tg
     LEFT JOIN users a ON tg.adviser_id = a.id
     WHERE tg.id = ?`,
    [group_id]
  );

  /* deliberately excludes e.score — students only see the decision + comments */
  const [rows] = await db.query(
    `SELECT e.id, e.remarks, e.submitted_at,
            CONCAT(p.first_name, ' ', p.last_name) AS panelist_name,
            ds.id AS schedule_id, ds.defense_type, ds.scheduled_date, ds.time_slots,
            v.name AS venue_name,
            ts.title AS submission_title, ts.type AS submission_type
     FROM evaluations e
     JOIN users p                    ON e.panelist_id  = p.id
     JOIN defense_schedules ds       ON e.schedule_id  = ds.id
     LEFT JOIN venues v              ON ds.venue_id    = v.id
     LEFT JOIN thesis_submissions ts ON e.submission_id = ts.id
     WHERE e.group_id = ? AND e.status = 'submitted'
     ORDER BY ds.scheduled_date DESC, e.submitted_at DESC`,
    [group_id]
  );

  const scheduleMap = new Map();
  for (const ev of rows) {
    const sid = ev.schedule_id;
    if (!scheduleMap.has(sid)) {
      scheduleMap.set(sid, {
        schedule_id:      sid,
        defense_type:     ev.defense_type,
        scheduled_date:   ev.scheduled_date,
        time_slots:       parseSlots(ev.time_slots),
        venue_name:       ev.venue_name,
        submission_title: ev.submission_title,
        submission_type:  ev.submission_type,
        comments:         [],
      });
    }
    scheduleMap.get(sid).comments.push({
      id:            ev.id,
      panelist_name: ev.panelist_name,
      remarks:       ev.remarks,
      submitted_at:  ev.submitted_at,
    });
  }

  const schedules = [...scheduleMap.values()];
  for (const s of schedules) {
    const chair = await getChairpersonDecision({ group_id, schedule_id: s.schedule_id });
    s.decision = chair ? chair.decision : null;
  }

  return { group, schedules };
}

/* ─── Research Office: view all students' rubric-based scores ─────────── */
async function listRubricScoresForAdmin({ search, department_id, defense_type, status } = {}) {
  const conditions = [];
  const params = [];

  if (department_id) { conditions.push('tg.department_id = ?'); params.push(department_id); }
  if (defense_type)  { conditions.push('ds.defense_type = ?');  params.push(defense_type); }
  if (status)        { conditions.push('e.status = ?');         params.push(status); }
  if (search) {
    const s = `%${search}%`;
    conditions.push(`(
      tg.name LIKE ? OR tg.title LIKE ? OR ts.title LIKE ?
      OR CONCAT(p.first_name, ' ', p.last_name) LIKE ?
      OR EXISTS (
        SELECT 1 FROM group_members gm2
        LEFT JOIN users u2 ON gm2.student_id = u2.id
        WHERE gm2.group_id = tg.id AND (
          gm2.name LIKE ? OR CONCAT(u2.first_name, ' ', u2.last_name) LIKE ? OR u2.student_number LIKE ?
        )
      )
    )`);
    params.push(s, s, s, s, s, s, s);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const [evalRows] = await db.query(
    `SELECT e.id, e.schedule_id, e.panelist_id,
            COALESCE(e.group_id, sg_fb.group_id, ts.group_id) AS group_id,
            e.submission_id,
            e.research_output_score, e.oral_presentation_score,
            e.decision, e.remarks, e.status, e.submitted_at, e.updated_at,
            CONCAT(p.first_name, ' ', p.last_name) AS panelist_name,
            sp.role_label AS panel_role,
            ds.defense_type, ds.scheduled_date, ds.time_slots, ds.status AS schedule_status,
            v.name AS venue_name,
            tg.name AS group_name, tg.title AS group_title, tg.set_name, tg.school_year,
            d.id AS department_id, d.code AS department_code, d.name AS department_name,
            ts.title AS submission_title
     FROM evaluations e
     JOIN users p                    ON e.panelist_id    = p.id
     JOIN defense_schedules ds       ON e.schedule_id    = ds.id
     LEFT JOIN venues v              ON ds.venue_id      = v.id
     LEFT JOIN thesis_submissions ts ON e.submission_id  = ts.id
     LEFT JOIN (
       SELECT schedule_id, MIN(group_id) AS group_id
       FROM schedule_groups
       GROUP BY schedule_id
     ) sg_fb                         ON sg_fb.schedule_id = e.schedule_id AND e.group_id IS NULL
     LEFT JOIN thesis_groups tg      ON tg.id = COALESCE(e.group_id, sg_fb.group_id, ts.group_id)
     LEFT JOIN departments d         ON tg.department_id = d.id
     LEFT JOIN schedule_panelists sp ON sp.schedule_id   = e.schedule_id AND sp.panelist_id = e.panelist_id
     ${where}
     ORDER BY ds.scheduled_date DESC, e.schedule_id DESC, FIELD(sp.role_label, 'chairperson', 'industry_panelist', 'member'), e.id ASC`,
    params
  );

  const evalIds = evalRows.map(r => r.id);
  const groupIds = [...new Set(evalRows.map(r => r.group_id).filter(Boolean))];
  const scoresByEval = {};
  const membersByGroup = {};

  if (evalIds.length) {
    const [scoreRows] = await db.query(
      `SELECT s.evaluation_id, s.criteria_id, s.raw_score,
              ec.rubric_group, ec.name AS criteria_name, ec.description AS criteria_description,
              ec.max_score, ec.sort_order
       FROM scores s
       JOIN evaluation_criteria ec ON s.criteria_id = ec.id
       WHERE s.evaluation_id IN (?)
       ORDER BY ec.rubric_group ASC, ec.sort_order ASC, ec.id ASC`,
      [evalIds]
    );
    scoreRows.forEach(s => {
      if (!scoresByEval[s.evaluation_id]) scoresByEval[s.evaluation_id] = [];
      scoresByEval[s.evaluation_id].push(s);
    });
  }

  if (groupIds.length) {
    const [memberRows] = await db.query(
      `SELECT gm.group_id, gm.student_id,
              COALESCE(CONCAT(u.first_name, ' ', u.last_name), gm.name) AS name,
              u.student_number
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
  }

  const sessionMap = new Map();
  for (const row of evalRows) {
    const key = `${row.schedule_id}|${row.group_id || 'legacy'}`;
    if (!sessionMap.has(key)) {
      const members = row.group_id ? (membersByGroup[row.group_id] || []) : [];
      sessionMap.set(key, {
        schedule_id:      row.schedule_id,
        group_id:         row.group_id,
        group_name:       row.group_name || row.submission_title || `Schedule #${row.schedule_id}`,
        group_title:      row.group_title || row.submission_title || null,
        set_name:         row.set_name || null,
        school_year:      row.school_year || null,
        department_id:    row.department_id || null,
        department_code:  row.department_code || null,
        department_name:  row.department_name || null,
        members,
        member_names:     members.map(m => m.name).filter(Boolean).join(', '),
        defense_type:     row.defense_type,
        scheduled_date:   row.scheduled_date,
        time_slots:       parseSlots(row.time_slots),
        venue_name:       row.venue_name || null,
        schedule_status:  row.schedule_status,
        chairperson_decision: null,
        submitted_count:  0,
        total_evaluations: 0,
        avg_research_output_score:   null,
        avg_oral_presentation_score: null,
        evaluations: [],
      });
    }

    const session = sessionMap.get(key);
    const evObj = {
      id:                      row.id,
      panelist_id:             row.panelist_id,
      panelist_name:           row.panelist_name,
      panel_role:              row.panel_role,
      status:                  row.status,
      decision:                row.decision,
      remarks:                 row.remarks,
      research_output_score:   row.research_output_score != null ? Number(row.research_output_score) : null,
      oral_presentation_score: row.oral_presentation_score != null ? Number(row.oral_presentation_score) : null,
      submitted_at:            row.submitted_at,
      scores:                  scoresByEval[row.id] || [],
    };
    session.evaluations.push(evObj);
    session.total_evaluations += 1;
    if (row.status === 'submitted') {
      session.submitted_count += 1;
      if (row.panel_role === 'chairperson' && row.decision) {
        session.chairperson_decision = row.decision;
      }
    }
  }

  const sessions = [...sessionMap.values()].map(s => {
    const submitted = s.evaluations.filter(e => e.status === 'submitted');
    const roVals = submitted.map(e => e.research_output_score).filter(v => v != null && !Number.isNaN(v));
    const opVals = submitted.map(e => e.oral_presentation_score).filter(v => v != null && !Number.isNaN(v));
    if (roVals.length) {
      s.avg_research_output_score = Math.round((roVals.reduce((a, b) => a + b, 0) / roVals.length) * 100) / 100;
    }
    if (opVals.length) {
      s.avg_oral_presentation_score = Math.round((opVals.reduce((a, b) => a + b, 0) / opVals.length) * 100) / 100;
    }
    return s;
  });

  return sessions;
}

module.exports = {
  listEvaluations, listRubricScoresForAdmin, getById, getByScheduleAndPanelist, upsertEvaluation,
  getStudentScores, getChairpersonDecision, listCriteria,
  createCriterion, updateCriterion, deleteCriterion,
};
