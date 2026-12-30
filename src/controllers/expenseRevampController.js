/**
 * expenseRevampController — thin HTTP layer for Expense v2: validates input,
 * uploads attachments, then delegates to the services.
 */
const { default: httpStatus } = require('http-status');
const catchAsync = require('../utility/catchAsync');
const ApiError = require('../utility/ApiError');
const { uploadToAWS } = require('../utility/awsBlob');
const schemas = require('../validators/expenseRevampValidator');
const service = require('../services/expenseRevampService');
const dashboards = require('../services/expenseDashboardService');
const { getAccess } = require('../services/expenseRevampAccess');
const { bandFor } = require('../services/expensePolicyEngine');

function check(schema, input) {
  const { value, error } = schema.validate(input || {});
  if (error) throw new ApiError(httpStatus.BAD_REQUEST, error.message);
  return value;
}

const uploadAttachments = (files = []) =>
  Promise.all(files.map(async (f, i) => ({
    // The index keeps two same-named files uploaded together from sharing a key.
    url: await uploadToAWS(f.buffer, `${i + 1}-${f.originalname}`, 'hrms-expenses/'),
    name: f.originalname.slice(0, 200),
    size: f.size,
  })));

/** Form fields are text, so lists arrive as JSON. Anything malformed is left for the schema to refuse. */
function lineBody(body = {}) {
  const parsed = { ...body };
  for (const key of ['attendeeUserIds', 'removeAttachments']) {
    if (typeof parsed[key] !== 'string') continue;
    try { parsed[key] = JSON.parse(parsed[key]); } catch { /* not a list */ }
  }
  return parsed;
}

const getMyAccess = catchAsync(async (req, res) => {
  const { isApprover, scopes } = await getAccess(req.user);
  res.json({ success: true, isApprover, scopes, band: bandFor(req.user) });
});

const getMeetings = catchAsync(async (req, res) => {
  const { month, year } = check(schemas.period, req.query);
  res.json({ success: true, ...(await service.getMeetingsForUser(req.user, { month, year })) });
});

const createLine = catchAsync(async (req, res) => {
  const payload = check(schemas.createLine, lineBody(req.body));
  const line = await service.createLine(req.user, payload, await uploadAttachments(req.files));
  res.status(httpStatus.CREATED).json({ success: true, data: line });
});

const updateLine = catchAsync(async (req, res) => {
  const { id } = check(schemas.idParam, req.params);
  const payload = check(schemas.updateLine, lineBody(req.body));
  const line = await service.updateLine(req.user, id, payload, await uploadAttachments(req.files));
  res.json({ success: true, data: line });
});

const deleteLine = catchAsync(async (req, res) => {
  const { id } = check(schemas.idParam, req.params);
  res.json({ success: true, ...(await service.deleteLine(req.user, id)) });
});

const submitLines = catchAsync(async (req, res) => {
  const { ids } = check(schemas.submitLines, req.body);
  res.json({ success: true, ...(await service.submitLines(req.user, ids)) });
});

const listMine = catchAsync(async (req, res) => {
  res.json({ success: true, data: await service.listMineByMeeting(req.user) });
});

const teamApprovals = catchAsync(async (req, res) => {
  res.json({ success: true, ...(await service.teamApprovals(req.user)) });
});

const decide = catchAsync(async (req, res) => {
  const { id } = check(schemas.idParam, req.params);
  const body = check(schemas.decision, req.body);
  res.json({ success: true, data: await service.decide(req.user, id, body) });
});

const insights = catchAsync(async (req, res) => {
  const { month, year } = check(schemas.period, req.query);
  res.json({ success: true, ...(await service.insights(req.user, { month, year })) });
});

const dashboard = catchAsync(async (req, res) => {
  const query = check(schemas.period, req.query);
  res.json({ success: true, ...(await dashboards.getDashboard(req.user, query)) });
});

module.exports = {
  getMyAccess, getMeetings, createLine, updateLine, deleteLine, submitLines,
  listMine, teamApprovals, decide, insights, dashboard,
};
