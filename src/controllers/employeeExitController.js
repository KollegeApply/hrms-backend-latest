const { default: httpStatus } = require('http-status');
const Joi = require('joi');
const catchAsync = require('../utility/catchAsync');
const ApiError = require('../utility/ApiError');
const employeeExitService = require('../services/employeeExitService');
const { TERMINATION_REASONS, ABSCONDING_REASONS } = require('../models/employeeExitModel');

const objectId = Joi.string().hex().length(24).required();

const terminateSchema = Joi.object({
  reason: Joi.string()
    .valid(...TERMINATION_REASONS)
    .required(),
  lastWorkingDay: Joi.date().required(),
  notes: Joi.string().trim().min(1).max(5000).required(),
}).options({ stripUnknown: true });

const abscondSchema = Joi.object({
  reason: Joi.string()
    .valid(...ABSCONDING_REASONS)
    .required(),
  // Optional details, e.g. "Not reachable since 2 Dec".
  notes: Joi.string().trim().max(5000).allow('').optional(),
  lastDayAttended: Joi.date().max('now').required(),
  personalEmail: Joi.string().trim().lowercase().email().required(),
}).options({ stripUnknown: true });

const validate = async (schema, data, message) => {
  try {
    return await schema.validateAsync(data);
  } catch {
    throw new ApiError(httpStatus.BAD_REQUEST, message);
  }
};

const getContext = catchAsync(async (req, res) => {
  const userId = await validate(objectId, req.params.userId, 'Invalid employee.');
  const data = await employeeExitService.getContext(userId, req.user);
  res.status(httpStatus.OK).json({ status: true, data });
});

const terminate = catchAsync(async (req, res) => {
  const userId = await validate(objectId, req.params.userId, 'Invalid employee.');
  const payload = await validate(terminateSchema, req.body, 'Fill in every field.');
  const { exit, emailSent } = await employeeExitService.terminate(userId, payload, req.user);
  res.status(httpStatus.CREATED).json({
    status: true,
    message: emailSent ? 'Marked Terminated. Email sent.' : 'Marked Terminated. The email could not be sent.',
    data: { exit, emailSent },
  });
});

const markAbsconding = catchAsync(async (req, res) => {
  const userId = await validate(objectId, req.params.userId, 'Invalid employee.');
  const payload = await validate(
    abscondSchema,
    req.body,
    'Reason, last day attended and a valid personal email are required.'
  );
  const file = Array.isArray(req.files) && req.files.length ? req.files[0] : req.file || null;
  const { exit, emailSent } = await employeeExitService.markAbsconding(userId, payload, file, req.user);
  res.status(httpStatus.CREATED).json({
    status: true,
    message: emailSent ? 'Marked Absconding. Email sent.' : 'Marked Absconding. The email could not be sent.',
    data: { exit, emailSent },
  });
});

const getForEmployee = catchAsync(async (req, res) => {
  const userId = await validate(objectId, req.params.userId, 'Invalid employee.');
  const data = await employeeExitService.getForEmployee(userId, req.user);
  res.status(httpStatus.OK).json({ status: true, data });
});

module.exports = { getContext, terminate, markAbsconding, getForEmployee };
