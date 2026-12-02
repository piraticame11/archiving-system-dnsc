const router = require('express').Router();
const ctrl   = require('./activities.controller');
const { verifyToken }      = require('../../middleware/auth');
const { requireRole }      = require('../../middleware/rbac');
const { handleValidation } = require('../../middleware/validate');
const { uploadDocument }   = require('../../config/multer');
const v = require('./activities.validators');

const adminOnly      = [verifyToken, requireRole('admin', 'superadmin')];
const staffRead      = [verifyToken, requireRole('admin', 'superadmin', 'instructor', 'panelist')];
const studentOnly    = [verifyToken, requireRole('student')];
const authenticated  = [verifyToken];

/* List requirements/activities (all roles) */
router.get('/', authenticated, ctrl.list);

/* Student Progress Dashboard (accessible to all system roles) */
router.get('/progress', authenticated, v.progressRules, handleValidation, ctrl.progress);

/* Research Office sets & groups metadata for requirement assignment */
router.get('/meta/sets', adminOnly, ctrl.adminSets);

/* Create new defense-stage requirement & deadline (Research Office only) */
router.post('/', adminOnly, v.createRules, handleValidation, ctrl.create);

/* Get single requirement details */
router.get('/:id', authenticated, v.idRules, handleValidation, ctrl.getOne);

/* Update requirement & deadline (Research Office only) */
router.patch('/:id', adminOnly, v.updateRules, handleValidation, ctrl.update);

/* Delete requirement (Research Office only) */
router.delete('/:id', adminOnly, v.idRules, handleValidation, ctrl.remove);

/* Submit or save draft with multiple files for requirement (Student) */
router.post(
  '/:id/submit',
  studentOnly,
  uploadDocument.fields([{ name: 'files', maxCount: 15 }, { name: 'file', maxCount: 1 }]),
  v.idRules,
  handleValidation,
  ctrl.submit
);

/* Delete individual uploaded file from a student submission/draft */
router.delete('/:id/files/:fileId', studentOnly, v.idRules, v.fileIdRules, handleValidation, ctrl.removeFile);

/* List submissions for requirement (Research Office + read-only staff) */
router.get('/:id/submissions', staffRead, v.idRules, handleValidation, ctrl.submissions);

/* View / download submission file */
router.get('/:id/files/:fileId', authenticated, v.idRules, v.fileIdRules, handleValidation, ctrl.downloadSubmittedFile);
router.get('/:id/submissions/:submissionId/file', authenticated, v.idRules, v.submissionIdRules, handleValidation, ctrl.downloadFile);

module.exports = router;

