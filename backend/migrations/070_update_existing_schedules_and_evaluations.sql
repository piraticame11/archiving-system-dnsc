-- Migration 070: Update existing data for single-group schedules and rubric scores
-- 1. Split any existing multi-group defense schedules into one schedule per group
-- 2. Enforce UNIQUE (schedule_id) on schedule_groups
-- 3. Backfill missing evaluations.group_id from schedule_groups
-- 4. Backfill missing research_output_score / oral_presentation_score from scores

-- Step 1a: Add temporary correlation column on defense_schedules if not present
SET @s_col = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'defense_schedules' AND COLUMN_NAME = '_split_sg_id') > 0,
  'SELECT 1',
  'ALTER TABLE defense_schedules ADD COLUMN _split_sg_id INT UNSIGNED NULL'
);
PREPARE _stmt FROM @s_col; EXECUTE _stmt; DEALLOCATE PREPARE _stmt;

-- Step 1b: Create a dedicated schedule for each extra group (sg.id > min_id) in multi-group schedules
INSERT INTO defense_schedules
  (submission_id, venue_id, defense_type, panel_size, scheduled_date, time_slots,
   status, notes, minutes_photo, minutes_uploaded_at, created_by, created_at, updated_at, _split_sg_id)
SELECT
  ds.submission_id, ds.venue_id, ds.defense_type, ds.panel_size, ds.scheduled_date, ds.time_slots,
  ds.status, ds.notes, ds.minutes_photo, ds.minutes_uploaded_at, ds.created_by, ds.created_at, ds.updated_at, sg.id
FROM schedule_groups sg
JOIN (
  SELECT schedule_id, MIN(id) AS min_id
  FROM schedule_groups
  GROUP BY schedule_id
  HAVING COUNT(*) > 1
) dup ON sg.schedule_id = dup.schedule_id AND sg.id > dup.min_id
JOIN defense_schedules ds ON sg.schedule_id = ds.id;

-- Step 1c: Copy assigned panelists onto each newly split schedule
INSERT IGNORE INTO schedule_panelists (schedule_id, panelist_id, role_label)
SELECT ds_new.id, sp.panelist_id, sp.role_label
FROM defense_schedules ds_new
JOIN schedule_groups sg ON ds_new._split_sg_id = sg.id
JOIN schedule_panelists sp ON sp.schedule_id = sg.schedule_id
WHERE ds_new._split_sg_id IS NOT NULL;

-- Step 1d: Move per-group evaluations to the group's newly split schedule
UPDATE evaluations e
JOIN schedule_groups sg ON e.schedule_id = sg.schedule_id AND e.group_id = sg.group_id
JOIN defense_schedules ds_new ON ds_new._split_sg_id = sg.id
SET e.schedule_id = ds_new.id
WHERE ds_new._split_sg_id IS NOT NULL;

-- Step 1e: Reassign the extra schedule_groups rows to their newly split schedules
UPDATE schedule_groups sg
JOIN defense_schedules ds_new ON ds_new._split_sg_id = sg.id
SET sg.schedule_id = ds_new.id
WHERE ds_new._split_sg_id IS NOT NULL;

-- Step 1f: Drop temporary correlation column
SET @s_drop = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'defense_schedules' AND COLUMN_NAME = '_split_sg_id') > 0,
  'ALTER TABLE defense_schedules DROP COLUMN _split_sg_id',
  'SELECT 1'
);
PREPARE _stmt FROM @s_drop; EXECUTE _stmt; DEALLOCATE PREPARE _stmt;

-- Step 2: Enforce at most one group per defense schedule at the database level
SET @s_uq = IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'schedule_groups' AND INDEX_NAME = 'uq_schedule_single_group') > 0,
  'SELECT 1',
  'ALTER TABLE schedule_groups ADD UNIQUE KEY uq_schedule_single_group (schedule_id)'
);
PREPARE _stmt FROM @s_uq; EXECUTE _stmt; DEALLOCATE PREPARE _stmt;

-- Step 3: Backfill group_id on legacy evaluations whose schedule has a linked group
UPDATE evaluations e
JOIN schedule_groups sg ON sg.schedule_id = e.schedule_id
SET e.group_id = sg.group_id
WHERE e.group_id IS NULL;

-- Step 4: Backfill missing rubric totals on existing evaluations from itemized scores
UPDATE evaluations e
JOIN (
  SELECT s.evaluation_id,
         SUM(CASE WHEN ec.rubric_group = 'research_output' THEN s.raw_score ELSE 0 END) AS ro_total,
         SUM(CASE WHEN ec.rubric_group = 'oral_presentation' THEN s.raw_score ELSE 0 END) AS op_total,
         SUM(CASE WHEN ec.rubric_group = 'research_output' THEN 1 ELSE 0 END) AS ro_cnt,
         SUM(CASE WHEN ec.rubric_group = 'oral_presentation' THEN 1 ELSE 0 END) AS op_cnt
  FROM scores s
  JOIN evaluation_criteria ec ON s.criteria_id = ec.id
  GROUP BY s.evaluation_id
) agg ON agg.evaluation_id = e.id
SET e.research_output_score   = COALESCE(e.research_output_score,   IF(agg.ro_cnt > 0, agg.ro_total, NULL)),
    e.oral_presentation_score = COALESCE(e.oral_presentation_score, IF(agg.op_cnt > 0, agg.op_total, NULL))
WHERE e.research_output_score IS NULL OR e.oral_presentation_score IS NULL;
