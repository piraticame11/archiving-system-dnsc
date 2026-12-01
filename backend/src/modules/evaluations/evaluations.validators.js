const { body, query, param } = require('express-validator');

const listRules = [
  query('page').optional().isInt({ min: 1 }),
  query('limit').optional().isInt({ min: 1, max: 100 }),
  query('schedule_id').optional().isInt({ min: 1 }),
  query('panelist_id').optional().isInt({ min: 1 }),
  query('group_id').optional().isInt({ min: 1 }),
  query('department_id').optional().isInt({ min: 1 }),
  query('defense_type').optional().isIn(['proposal', 'outline', 'pre-final', 'final']),
  query('search').optional().isString().trim(),
  query('status').optional().isIn(['pending', 'submitted']),
];

const rubricScoresRules = [
  query('search').optional().isString().trim(),
  query('department_id').optional().isInt({ min: 1 }),
  query('defense_type').optional().isIn(['proposal', 'outline', 'pre-final', 'final']),
  query('status').optional().isIn(['pending', 'submitted']),
];

const RUBRIC_GROUPS = ['research_output', 'oral_presentation'];

const createCriterionRules = [
  body('rubric_group').isIn(RUBRIC_GROUPS).withMessage('rubric_group must be research_output or oral_presentation'),
  body('name').isString().trim().notEmpty().withMessage('Criterion name is required').isLength({ max: 200 }),
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
  body('max_score').isFloat({ min: 0.5, max: 100 }).withMessage('max_score must be between 0.5 and 100'),
  body('sort_order').optional().isInt({ min: 0, max: 255 }),
];

const updateCriterionRules = [
  param('criteriaId').isInt({ min: 1 }),
  body('rubric_group').optional().isIn(RUBRIC_GROUPS).withMessage('rubric_group must be research_output or oral_presentation'),
  body('name').optional().isString().trim().notEmpty().withMessage('Criterion name cannot be empty').isLength({ max: 200 }),
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
  body('max_score').optional().isFloat({ min: 0.5, max: 100 }).withMessage('max_score must be between 0.5 and 100'),
  body('sort_order').optional().isInt({ min: 0, max: 255 }),
  body('is_active').optional().isBoolean(),
];

const criteriaIdRules = [param('criteriaId').isInt({ min: 1 })];

const DECISIONS = ['approved', 'major_revisions', 'minor_revisions'];

const upsertRules = [
  body('schedule_id').isInt({ min: 1 }).withMessage('Schedule is required'),
  body('group_id').optional({ nullable: true }).isInt({ min: 1 }).withMessage('group_id must be a positive integer'),
  body('scores').optional({ nullable: true }).isArray().withMessage('scores must be an array'),
  body('scores.*.criteria_id').isInt({ min: 1 }).withMessage('Invalid criteria_id in scores'),
  body('scores.*.raw_score').isFloat({ min: 0 }).withMessage('Invalid raw_score in scores'),
  body('decision').optional({ nullable: true }).isIn(DECISIONS).withMessage('Decision must be approved, major_revisions, or minor_revisions'),
  body('remarks').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
  body('submit').optional().isBoolean(),
];

const idRules = [param('id').isInt({ min: 1 })];

const scheduleIdRules = [param('scheduleId').isInt({ min: 1 })];

module.exports = {
  listRules, rubricScoresRules, upsertRules, idRules, scheduleIdRules,
  createCriterionRules, updateCriterionRules, criteriaIdRules,
};
