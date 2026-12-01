const service = require('./evaluations.service');
const { getPagination } = require('../../utils/pagination');
const { sendSuccess, sendCreated, send400, send403, send404 } = require('../../utils/responseHelper');

async function list(req, res, next) {
  try {
    const { page, limit } = getPagination(req.query);
    const panelist_id = (req.user.role === 'panelist' || req.user.role === 'instructor') ? req.user.id : req.query.panelist_id;
    const result = await service.listEvaluations({
      panelist_id,
      schedule_id:   req.query.schedule_id,
      group_id:      req.query.group_id,
      department_id: req.query.department_id,
      defense_type:  req.query.defense_type,
      search:        req.query.search,
      status:        req.query.status,
      page, limit,
    });
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

async function listRubricScores(req, res, next) {
  try {
    const data = await service.listRubricScoresForAdmin({
      search:        req.query.search,
      department_id: req.query.department_id ? parseInt(req.query.department_id, 10) : undefined,
      defense_type:  req.query.defense_type,
      status:        req.query.status,
    });
    sendSuccess(res, data);
  } catch (err) { next(err); }
}

async function getOne(req, res, next) {
  try {
    const ev = await service.getById(req.params.id);
    if (!ev) return send404(res, 'Evaluation not found');
    if ((req.user.role === 'panelist' || req.user.role === 'instructor') && ev.panelist_id !== req.user.id)
      return send403(res, 'Forbidden');
    sendSuccess(res, ev);
  } catch (err) { next(err); }
}

async function getBySchedule(req, res, next) {
  try {
    const ev = await service.getByScheduleAndPanelist(req.params.scheduleId, req.user.id);
    sendSuccess(res, ev || null);
  } catch (err) { next(err); }
}

async function listCriteria(req, res, next) {
  try {
    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    const includeInactive = isAdmin && req.query.include_inactive === '1';
    const rows = await service.listCriteria({ includeInactive });
    sendSuccess(res, rows);
  } catch (err) { next(err); }
}

async function createCriterion(req, res, next) {
  try {
    const row = await service.createCriterion(req.body);
    sendCreated(res, row, 'Rubric criterion created');
  } catch (err) {
    if (err.statusCode === 400) return send400(res, err.message);
    next(err);
  }
}

async function updateCriterion(req, res, next) {
  try {
    const row = await service.updateCriterion(parseInt(req.params.criteriaId, 10), req.body);
    sendSuccess(res, row, 'Rubric criterion updated');
  } catch (err) {
    if (err.statusCode === 404) return send404(res, err.message);
    if (err.statusCode === 400) return send400(res, err.message);
    next(err);
  }
}

async function deleteCriterion(req, res, next) {
  try {
    const result = await service.deleteCriterion(parseInt(req.params.criteriaId, 10));
    const msg = result.deactivated
      ? 'Criterion deactivated (historical scores preserved)'
      : 'Criterion deleted';
    sendSuccess(res, result, msg);
  } catch (err) {
    if (err.statusCode === 404) return send404(res, err.message);
    next(err);
  }
}

async function upsert(req, res, next) {
  try {
    const { schedule_id, group_id, scores, decision, remarks, submit } = req.body;
    const ev = await service.upsertEvaluation({
      schedule_id,
      panelist_id: req.user.id,
      group_id:    group_id ?? null,
      scores,
      decision,
      remarks,
      submit: Boolean(submit),
    });
    const msg = submit ? 'Evaluation submitted' : 'Evaluation saved as draft';
    sendCreated(res, ev, msg);
  } catch (err) {
    if (err.statusCode === 403) return send403(res, err.message);
    if (err.statusCode === 404) return send404(res, err.message);
    if (err.statusCode === 400) return send400(res, err.message);
    next(err);
  }
}

async function getMyScores(req, res, next) {
  try {
    const result = await service.getStudentScores(req.user.id);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

module.exports = {
  list, listRubricScores, getOne, getBySchedule, upsert, getMyScores,
  listCriteria, createCriterion, updateCriterion, deleteCriterion,
};
