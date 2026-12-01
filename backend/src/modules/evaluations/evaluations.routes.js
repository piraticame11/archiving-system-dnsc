const router = require('express').Router();
const ctrl   = require('./evaluations.controller');
const { verifyToken }      = require('../../middleware/auth');
const { requireRole }      = require('../../middleware/rbac');
const { handleValidation } = require('../../middleware/validate');
const v = require('./evaluations.validators');

const adminOnly        = [verifyToken, requireRole('admin', 'superadmin')];
const panelistOnly     = [verifyToken, requireRole('panelist', 'instructor')];
const adminOrPanelist  = [verifyToken, requireRole('admin', 'superadmin', 'panelist', 'instructor')];

/* list — panelist sees own; admin sees all (filtered via controller) */
router.get('/', adminOrPanelist, v.listRules, handleValidation, ctrl.list);

/* specific routes before /:id wildcard */
router.get('/my-scores', [verifyToken, requireRole('student')], ctrl.getMyScores);
router.get('/rubric-scores', adminOnly, v.rubricScoresRules, handleValidation, ctrl.listRubricScores);
router.get('/criteria', adminOrPanelist, ctrl.listCriteria);
router.post('/criteria', adminOnly, v.createCriterionRules, handleValidation, ctrl.createCriterion);
router.patch('/criteria/:criteriaId', adminOnly, v.updateCriterionRules, handleValidation, ctrl.updateCriterion);
router.delete('/criteria/:criteriaId', adminOnly, v.criteriaIdRules, handleValidation, ctrl.deleteCriterion);
router.get('/schedule/:scheduleId', panelistOnly, v.scheduleIdRules, handleValidation, ctrl.getBySchedule);

router.get('/:id', adminOrPanelist, v.idRules, handleValidation, ctrl.getOne);

/* create or update */
router.post('/', panelistOnly, v.upsertRules, handleValidation, ctrl.upsert);

module.exports = router;
