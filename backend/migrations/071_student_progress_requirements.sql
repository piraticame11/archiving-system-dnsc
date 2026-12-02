-- Migration 071: Defense-stage submission requirements managed by Research Office,
-- multi-file submissions, and draft support for Student Progress.

SET @s_dt = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'activities' AND COLUMN_NAME = 'defense_type') > 0,
  'SELECT 1',
  "ALTER TABLE activities ADD COLUMN defense_type ENUM('proposal', 'outline', 'pre-final', 'final') NOT NULL DEFAULT 'proposal' AFTER instructor_id"
);
PREPARE _stmt FROM @s_dt; EXECUTE _stmt; DEALLOCATE PREPARE _stmt;

SET @s_rd = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'activities' AND COLUMN_NAME = 'required_documents') > 0,
  'SELECT 1',
  'ALTER TABLE activities ADD COLUMN required_documents TEXT NULL AFTER description'
);
PREPARE _stmt FROM @s_rd; EXECUTE _stmt; DEALLOCATE PREPARE _stmt;

SET @s_st = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'activity_submissions' AND COLUMN_NAME = 'status') > 0,
  'SELECT 1',
  "ALTER TABLE activity_submissions ADD COLUMN status ENUM('draft', 'submitted') NOT NULL DEFAULT 'submitted' AFTER comments"
);
PREPARE _stmt FROM @s_st; EXECUTE _stmt; DEALLOCATE PREPARE _stmt;

SET @s_ua = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'activity_submissions' AND COLUMN_NAME = 'updated_at') > 0,
  'SELECT 1',
  'ALTER TABLE activity_submissions ADD COLUMN updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER submitted_at'
);
PREPARE _stmt FROM @s_ua; EXECUTE _stmt; DEALLOCATE PREPARE _stmt;

ALTER TABLE activity_submissions MODIFY COLUMN file_name VARCHAR(255) NULL;
ALTER TABLE activity_submissions MODIFY COLUMN file_path VARCHAR(512) NULL;
ALTER TABLE activity_submissions MODIFY COLUMN submitted_at DATETIME NULL DEFAULT NULL;

CREATE TABLE IF NOT EXISTS activity_submission_files (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  submission_id INT UNSIGNED NOT NULL,
  requirement_label VARCHAR(255) NULL,
  file_name VARCHAR(255) NOT NULL,
  file_path VARCHAR(512) NOT NULL,
  file_size INT UNSIGNED NULL,
  mime_type VARCHAR(100) NULL,
  uploaded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_asf_submission FOREIGN KEY (submission_id) REFERENCES activity_submissions(id) ON DELETE CASCADE
);

-- Backfill existing single-file submissions into activity_submission_files
INSERT INTO activity_submission_files (submission_id, file_name, file_path, file_size, mime_type, uploaded_at)
SELECT asub.id, asub.file_name, asub.file_path, asub.file_size, asub.mime_type, COALESCE(asub.submitted_at, NOW())
FROM activity_submissions asub
WHERE asub.file_name IS NOT NULL
  AND asub.file_path IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM activity_submission_files asf WHERE asf.submission_id = asub.id
  );
