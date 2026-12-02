const { body, param, query } = require('express-validator');

const DEFENSE_TYPES = ['proposal', 'outline', 'pre-final', 'final'];

const createRules = [
  body('title').trim().notEmpty().withMessage('Requirement title is required').isLength({ max: 255 }).withMessage('Title must be 255 characters or fewer'),
  body('defense_type').optional().isIn(DEFENSE_TYPES).withMessage('defense_type must be proposal, outline, pre-final, or final'),
  body('deadline').notEmpty().withMessage('Deadline is required'),
  body('department_id').optional({ nullable: true }).isInt({ min: 1 }).withMessage('Valid target program is required'),
  body('set_name').optional({ nullable: true }).trim().isLength({ max: 50 }),
  body('set_names').optional({ nullable: true }).isArray(),
  body('set_names.*').optional({ nullable: true }).trim().isLength({ max: 50 }),
  body('group_id').optional({ nullable: true }).isInt({ min: 1 }),
  body('description').optional({ nullable: true }).trim(),
  body('required_documents').optional({ nullable: true }).isArray(),
  body('required_documents.*').optional().isString().trim().isLength({ max: 255 }),
];

const updateRules = [
  param('id').isInt({ min: 1 }),
  body('title').optional().trim().notEmpty().withMessage('Requirement title cannot be empty').isLength({ max: 255 }),
  body('defense_type').optional().isIn(DEFENSE_TYPES).withMessage('defense_type must be proposal, outline, pre-final, or final'),
  body('deadline').optional().notEmpty().withMessage('Deadline cannot be empty'),
  body('department_id').optional({ nullable: true }).isInt({ min: 1 }),
  body('set_name').optional({ nullable: true }).trim().isLength({ max: 50 }),
  body('group_id').optional({ nullable: true }).isInt({ min: 1 }),
  body('description').optional({ nullable: true }).trim(),
  body('required_documents').optional({ nullable: true }).isArray(),
  body('required_documents.*').optional().isString().trim().isLength({ max: 255 }),
];

const progressRules = [
  query('search').optional().isString().trim(),
  query('department_id').optional().isInt({ min: 1 }),
  query('school_year').optional().isString().trim(),
  query('defense_type').optional().isIn(DEFENSE_TYPES),
];

const idRules = [param('id').isInt({ min: 1 })];
const submissionIdRules = [param('submissionId').isInt({ min: 1 })];
const fileIdRules = [param('fileId').isInt({ min: 1 })];

module.exports = {
  createRules,
  updateRules,
  progressRules,
  idRules,
  submissionIdRules,
  fileIdRules,
};

