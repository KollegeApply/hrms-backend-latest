const httpStatus = require('http-status-codes');
const Joi = require('joi');
const designationService = require('../services/designationService');
const catchAsync = require('../utility/catchAsync');

const createDesignationSchema = Joi.object({
  name: Joi.string().trim().min(1).max(100).required().messages({
    'string.empty': 'Designation name is required.',
    'any.required': 'Designation name is required.',
    'string.max': 'Designation name must be 100 characters or fewer.',
  }),
}).options({ stripUnknown: true });

const getAllDesignations = catchAsync(async (req, res) => {
  const designations = await designationService.getAllDesignations();
  res.status(httpStatus.OK).json({
    status: true,
    message: 'Designations retrieved successfully.',
    data: designations,
  });
});

const createDesignation = catchAsync(async (req, res) => {
  const { name } = await createDesignationSchema.validateAsync(req?.body || {});
  const designation = await designationService.createDesignation({
    name,
    userId: req?.user?.id,
  });
  res.status(httpStatus.CREATED).json({
    status: true,
    message: 'Designation added successfully.',
    data: designation,
  });
});

module.exports = { getAllDesignations, createDesignation };
