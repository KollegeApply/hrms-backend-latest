const { default: httpStatus } = require('http-status');
const Joi = require('joi');
const catchAsync = require('../utility/catchAsync');
const ApiError = require('../utility/ApiError');
const resignationService = require('../services/resignationService');
const { COMMENT_TAGS } = require('../models/resignationModel');

const objectId = Joi.string().hex().length(24).required();

const applySchema = Joi.object({
  // Ignored: the subject is always "Resignation request - {name} - {code}".
  emailSubject: Joi.string().trim().max(300).allow('').optional(),
  emailBody: Joi.string().trim().min(1).max(10000).required(),
  personalEmail: Joi.string().trim().lowercase().email().required().messages({
    'string.email': 'Enter a valid email.',
    'string.empty': 'Enter a valid email.',
    'any.required': 'Enter a valid email.',
  }),
  otp: Joi.string().pattern(/^\d{4}$/).required().messages({
    'string.pattern.base': 'Enter the 4-digit OTP.',
  }),
  extraCc: Joi.array().items(Joi.string().trim().email()).default([]),
}).options({ stripUnknown: true });

const tlActionSchema = Joi.object({
  action: Joi.string().valid('approve', 'reject', 'retain').required(),
  note: Joi.when('action', {
    is: Joi.valid('reject', 'retain'),
    then: Joi.string().trim().min(1).max(2000).required().messages({
      'any.required': 'Add a note for the employee.',
      'string.empty': 'Add a note for the employee.',
    }),
    otherwise: Joi.any().strip(),
  }),
  comment: Joi.string().trim().max(5000).allow('').optional(),
}).options({ stripUnknown: true });

const hrActionSchema = tlActionSchema.keys({
  lastWorkingDay: Joi.when('action', {
    is: 'approve',
    then: Joi.date().required().messages({ 'any.required': 'Set the final last working day.' }),
    otherwise: Joi.any().strip(),
  }),
});

const lwdSchema = Joi.object({
  lastWorkingDay: Joi.date().required().messages({ 'any.required': 'Set the final last working day.' }),
}).options({ stripUnknown: true });

const commentSchema = Joi.object({
  tag: Joi.string().valid(...COMMENT_TAGS.filter((t) => t !== 'Approval')).default('General'),
  about: Joi.string().trim().max(200).allow('').optional(),
  text: Joi.string().trim().min(1).max(5000).required().messages({
    'string.empty': 'Write a comment.',
    'any.required': 'Write a comment.',
  }),
}).options({ stripUnknown: true });

const validate = async (schema, data) => {
  try {
    return await schema.validateAsync(data);
  } catch (err) {
    throw new ApiError(httpStatus.BAD_REQUEST, err?.details?.[0]?.message || err.message);
  }
};

const respond = (res, data, message = 'OK', code = httpStatus.OK) =>
  res.status(code).json({ status: true, message, data });

const verifyPassword = catchAsync(async (req, res) => {
  // Not 401: the frontend api client treats any 401 as an expired session and logs out.
  if (req.body?.credential) {
    const ok = await resignationService.verifyGoogleIdentity(req.user.id, req.body.credential);
    if (!ok) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Please choose the same Google account you use for HRMS.');
    }
    return respond(res, { verified: true }, 'Identity verified.');
  }
  const ok = await resignationService.verifyPassword(req.user.id, req.body?.password);
  if (!ok) throw new ApiError(httpStatus.BAD_REQUEST, 'Incorrect password.');
  respond(res, { verified: true }, 'Password verified.');
});

const getConfig = catchAsync(async (req, res) => {
  respond(res, await resignationService.getApplyConfig(req.user.id, req.user.team));
});

const getCcUsers = catchAsync(async (req, res) => {
  respond(res, await resignationService.getCcUsers(req.user));
});

const sendOtp = catchAsync(async (req, res) => {
  respond(res, await resignationService.sendApplyOtp(req.user), 'OTP sent to your email.');
});

const apply = catchAsync(async (req, res) => {
  const payload = await validate(applySchema, req.body);
  const data = await resignationService.applyResignation(req.user, payload);
  respond(res, data, 'Resignation submitted. Your TL has been notified.', httpStatus.CREATED);
});

const withdrawSchema = Joi.object({
  reason: Joi.string().trim().min(1).max(2000).required().messages({
    'any.required': 'Add a reason for withdrawing.',
    'string.empty': 'Add a reason for withdrawing.',
  }),
}).options({ stripUnknown: true });

const withdraw = catchAsync(async (req, res) => {
  const id = await validate(objectId, req.params.id);
  const { reason } = await validate(withdrawSchema, req.body || {});
  respond(res, await resignationService.withdraw(req.user, id, reason), 'Resignation withdrawn.');
});

const getMine = catchAsync(async (req, res) => {
  respond(res, await resignationService.getMine(req.user.id));
});

const getTl = catchAsync(async (req, res) => {
  respond(res, await resignationService.getForTl(req.user));
});

const getHr = catchAsync(async (req, res) => {
  respond(res, await resignationService.getForHr());
});

const getAllExits = catchAsync(async (req, res) => {
  respond(res, await resignationService.getAllExits());
});

const getById = catchAsync(async (req, res) => {
  const id = await validate(objectId, req.params.id);
  respond(res, await resignationService.getById(req.user, id));
});

const tlAction = catchAsync(async (req, res) => {
  const id = await validate(objectId, req.params.id);
  const payload = await validate(tlActionSchema, req.body);
  respond(res, await resignationService.tlAction(req.user, id, payload), 'Updated.');
});

const hrAction = catchAsync(async (req, res) => {
  const id = await validate(objectId, req.params.id);
  const payload = await validate(hrActionSchema, req.body);
  respond(res, await resignationService.hrAction(req.user, id, payload), 'Updated.');
});

const changeLastWorkingDay = catchAsync(async (req, res) => {
  const id = await validate(objectId, req.params.id);
  const payload = await validate(lwdSchema, req.body);
  respond(
    res,
    await resignationService.changeLastWorkingDay(req.user, id, payload),
    'Last working day updated.'
  );
});

const addComment = catchAsync(async (req, res) => {
  const id = await validate(objectId, req.params.id);
  const payload = await validate(commentSchema, req.body);
  respond(res, await resignationService.addComment(req.user, id, payload), 'Comment added.');
});

const getClearance = catchAsync(async (req, res) => {
  respond(res, await resignationService.getClearanceList(req.user));
});

const approveClearance = catchAsync(async (req, res) => {
  const id = await validate(objectId, req.params.id);
  const key = await validate(Joi.string().valid('tl', 'hr', 'it').required(), req.params.key);
  respond(res, await resignationService.approveClearance(req.user, id, key), 'Marked cleared.');
});

const collectSchema = Joi.object({
  condition: Joi.string().valid('Good', 'Damaged').required().messages({
    'any.required': 'Choose the condition: Good or Damaged.',
    'any.only': 'Choose the condition: Good or Damaged.',
  }),
  note: Joi.string().trim().max(1000).allow('').optional(),
}).options({ stripUnknown: true });

const collectAsset = catchAsync(async (req, res) => {
  const id = await validate(objectId, req.params.id);
  const assetId = await validate(objectId, req.params.assetId);
  const payload = await validate(collectSchema, req.body);
  respond(
    res,
    await resignationService.collectAsset(req.user, id, assetId, payload, req.files || []),
    'Collected. Photos saved on the resignation.'
  );
});

const getPendingActions = catchAsync(async (req, res) => {
  respond(res, await resignationService.getPendingActions(req.user));
});

module.exports = {
  getPendingActions,
  getClearance,
  approveClearance,
  collectAsset,
  verifyPassword,
  getConfig,
  getCcUsers,
  sendOtp,
  apply,
  withdraw,
  getMine,
  getTl,
  getHr,
  getAllExits,
  getById,
  tlAction,
  hrAction,
  changeLastWorkingDay,
  addComment,
};
