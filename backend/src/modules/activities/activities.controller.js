const service = require('./activities.service');
const { sendSuccess, sendCreated, send400, send403, send404 } = require('../../utils/responseHelper');
const path = require('path');
const fs = require('fs');

async function create(req, res, next) {
  try {
    const setNames = Array.isArray(req.body.set_names)
      ? req.body.set_names.map(s => String(s || '').trim()).filter(Boolean)
      : (req.body.set_name ? [req.body.set_name.trim()] : []);

    if (setNames.length > 1) {
      const created = [];
      for (const sn of setNames) {
        const act = await service.createActivity({
          instructor_id:      req.user.id,
          defense_type:       req.body.defense_type,
          department_id:      req.body.department_id,
          set_name:           sn,
          group_id:           req.body.group_id,
          title:              req.body.title,
          description:        req.body.description,
          required_documents: req.body.required_documents,
          deadline:           req.body.deadline,
        });
        created.push(act);
      }
      return sendCreated(res, created, `Requirement created for ${created.length} sets successfully`);
    }

    const activity = await service.createActivity({
      instructor_id:      req.user.id,
      defense_type:       req.body.defense_type,
      department_id:      req.body.department_id,
      set_name:           setNames[0] || (req.body.set_name ? req.body.set_name.trim() : null),
      group_id:           req.body.group_id,
      title:              req.body.title,
      description:        req.body.description,
      required_documents: req.body.required_documents,
      deadline:           req.body.deadline,
    });
    sendCreated(res, activity, 'Requirement created successfully');
  } catch (err) {
    if (err.statusCode === 400) return send400(res, err.message);
    next(err);
  }
}

async function update(req, res, next) {
  try {
    const activity = await service.updateActivity(parseInt(req.params.id, 10), req.body);
    sendSuccess(res, activity, 'Requirement updated successfully');
  } catch (err) {
    if (err.statusCode === 404) return send404(res, err.message);
    if (err.statusCode === 400) return send400(res, err.message);
    next(err);
  }
}

async function list(req, res, next) {
  try {
    if (req.user.role === 'student') {
      const data = await service.listActivitiesForStudent(req.user.id);
      return sendSuccess(res, data);
    }
    const data = await service.listAllActivities({
      defense_type:  req.query.defense_type,
      department_id: req.query.department_id ? parseInt(req.query.department_id, 10) : undefined,
      search:        req.query.search,
    });
    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
}

async function progress(req, res, next) {
  try {
    const data = await service.getStudentProgress({
      user:          req.user,
      search:        req.query.search,
      department_id: req.query.department_id ? parseInt(req.query.department_id, 10) : undefined,
      school_year:   req.query.school_year,
      defense_type:  req.query.defense_type,
    });
    sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
}

async function getOne(req, res, next) {
  try {
    const activity = await service.getActivityById(parseInt(req.params.id, 10));
    if (!activity) return send404(res, 'Requirement not found');
    sendSuccess(res, activity);
  } catch (err) {
    next(err);
  }
}

async function remove(req, res, next) {
  try {
    const result = await service.deleteActivity(parseInt(req.params.id, 10));
    sendSuccess(res, result, 'Requirement deleted');
  } catch (err) {
    if (err.statusCode === 404) return send404(res, err.message);
    if (err.statusCode === 403) return send403(res, err.message);
    next(err);
  }
}

function extractUploadedFiles(req) {
  if (Array.isArray(req.files)) return req.files;
  if (req.files && typeof req.files === 'object') {
    return [
      ...(req.files.files || []),
      ...(req.files.file || []),
    ];
  }
  return req.file ? [req.file] : [];
}

function parseKeepIds(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) return raw.map(Number).filter(Boolean);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map(Number).filter(Boolean);
    } catch (_) {}
    return trimmed.split(',').map(Number).filter(Boolean);
  }
  return undefined;
}

async function submit(req, res, next) {
  try {
    const files = extractUploadedFiles(req);
    const keep_file_ids = parseKeepIds(req.body.keep_file_ids);
    const status = req.body.status === 'draft' ? 'draft' : 'submitted';

    const result = await service.submitActivity({
      activity_id:   parseInt(req.params.id, 10),
      student_id:    req.user.id,
      files,
      keep_file_ids,
      comments:      req.body.comments,
      status,
    });
    sendCreated(res, result, result.message);
  } catch (err) {
    if (err.statusCode === 400) return send400(res, err.message);
    if (err.statusCode === 404) return send404(res, err.message);
    next(err);
  }
}

async function removeFile(req, res, next) {
  try {
    const result = await service.removeSubmissionFile(
      parseInt(req.params.id, 10),
      parseInt(req.params.fileId, 10),
      req.user.id
    );
    sendSuccess(res, result, 'File removed');
  } catch (err) {
    if (err.statusCode === 400) return send400(res, err.message);
    if (err.statusCode === 403) return send403(res, err.message);
    if (err.statusCode === 404) return send404(res, err.message);
    next(err);
  }
}

async function submissions(req, res, next) {
  try {
    const list = await service.getSubmissions(parseInt(req.params.id, 10));
    sendSuccess(res, list);
  } catch (err) {
    if (err.statusCode === 404) return send404(res, err.message);
    if (err.statusCode === 403) return send403(res, err.message);
    next(err);
  }
}

function streamFile(res, sub) {
  const absPath = path.isAbsolute(sub.file_path)
    ? sub.file_path
    : path.resolve(process.cwd(), sub.file_path);

  if (!fs.existsSync(absPath)) return send404(res, 'File not found on disk');

  res.setHeader('Content-Type', sub.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(sub.file_name)}"`);
  res.setHeader('Content-Length', fs.statSync(absPath).size);
  fs.createReadStream(absPath).pipe(res);
}

async function downloadFile(req, res, next) {
  try {
    const sub = await service.getSubmissionFile(parseInt(req.params.submissionId, 10), req.user);
    if (!sub) return send404(res, 'Submission not found');
    streamFile(res, sub);
  } catch (err) {
    if (err.statusCode === 403) return send403(res, err.message);
    if (err.statusCode === 404) return send404(res, err.message);
    next(err);
  }
}

async function downloadSubmittedFile(req, res, next) {
  try {
    const fileRow = await service.getIndividualSubmissionFile(
      parseInt(req.params.id, 10),
      parseInt(req.params.fileId, 10),
      req.user
    );
    if (!fileRow) return send404(res, 'File not found');
    streamFile(res, fileRow);
  } catch (err) {
    if (err.statusCode === 403) return send403(res, err.message);
    if (err.statusCode === 404) return send404(res, err.message);
    next(err);
  }
}

async function adminSets(req, res, next) {
  try {
    const data = await service.getAllSetsAndGroups();
    sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  create,
  update,
  list,
  progress,
  getOne,
  remove,
  submit,
  removeFile,
  submissions,
  downloadFile,
  downloadSubmittedFile,
  adminSets,
};
