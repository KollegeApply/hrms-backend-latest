const Joi = require('joi');
const {
  VALID_USER_ROLES,
  VALID_EMPLOYEE_STATUS,
  VALID_EXPENSE_BANDS,
  VALID_EMPLOYMENT_TYPES,
  SELECTABLE_NOTICE_PERIODS,
  VALID_NOTICE_PERIODS,
} = require('../utility/constants');

// Base schema for common address fields (optional)
const addressSchema = Joi.object({
  street: Joi.string().trim().optional().allow('', null),
  city: Joi.string().trim().optional().allow('', null),
  state: Joi.string().trim().optional().allow('', null),
  zipCode: Joi.string().trim().optional().allow('', null),
  country: Joi.string().trim().optional().allow('', null),
});

// "HH:mm", 24-hour, or empty.
const shiftClockSchema = (label) =>
  Joi.string()
    .trim()
    .pattern(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/)
    .optional()
    .allow('', null)
    .messages({
      'string.pattern.base': `${label} must be in HH:MM format (24-hour)`,
    });

const personalEmailSchema = Joi.string()
  .trim()
  .lowercase()
  .email()
  .optional()
  .allow('', null)
  .messages({ 'string.email': 'Please provide a valid personal email ID' });

// Schema for validating MongoDB ObjectIds in parameters
const mongoIdSchema = Joi.object({
  id: Joi.string()
    .trim()
    .pattern(/^[0-9a-fA-F]{24}$/) // Basic ObjectId format check
    .required()
    .messages({
      'string.pattern.base': 'Invalid ID format',
      'string.empty': 'ID is required',
      'any.required': 'ID is required',
    }),
});

// Schema for creating a new user
const createUserSchema = Joi.object({
  firstName: Joi.string().trim().min(1).required().messages({
    'string.base': 'First name must be a string',
    'string.empty': 'First name is required',
    'string.min': 'First name must have at least 1 character',
    'any.required': 'First name is required',
  }),
  lastName: Joi.string().trim().min(1).required().messages({
    'string.empty': 'Last name is required',
    'any.required': 'Last name is required',
  }),
  email: Joi.string().trim().email().required().messages({
    'string.email': 'Please provide a valid email address',
    'string.empty': 'Email is required',
    'any.required': 'Email is required',
  }),
  password: Joi.string().min(8).required().messages({
    // Increased min length for better security
    'string.min': 'Password must be at least 8 characters long',
    'string.empty': 'Password is required',
    'any.required': 'Password is required',
  }),
  employeeId: Joi.string().trim().allow('', null).optional(),
  jobTitle: Joi.string().trim().optional().allow('', null),
  department: Joi.string().trim().allow('', null).optional(),
  hireDate: Joi.date().iso().optional().allow(null), // Expect ISO format (YYYY-MM-DD)
  phoneNumber: Joi.string().trim().optional().allow('', null),
  alternatePhoneNumber: Joi.string().trim().optional().allow('', null),
  address: addressSchema.optional(),
  teamLeadId: Joi.string()
    .trim()
    .allow('', null)
    // .pattern(/^[0-9a-fA-F]{24}$/)
    .messages({
      'any.required': 'ID is required',
    })
    .optional(),
  subTeamLeadId: Joi.string()
    .trim()
    .allow('', null)
    // .pattern(/^[0-9a-fA-F]{24}$/)
    .messages({
      'any.required': 'ID is required',
    })
    .optional(),
  hrPocId: Joi.string()
    .trim()
    .allow('', null)
    // .pattern(/^[0-9a-fA-F]{24}$/)
    .messages({
      'any.required': 'ID is required',
    })
    .optional(),
  /** Not mandatory — only set for employees who report into a zone. */
  zonalHeadId: Joi.string().trim().allow('', null).optional(),

  role: Joi.string()
    .valid(...VALID_USER_ROLES)
    .optional()
    .messages({
      // Default is set in model
      'any.only': `Role must be one of [${VALID_USER_ROLES.join(', ')}]`,
    }),
  status: Joi.string()
    .valid(...VALID_EMPLOYEE_STATUS)
    .optional()
    .messages({
      // Default is set in model
      'any.only': `Status must be one of [${VALID_EMPLOYEE_STATUS.join(', ')}]`,
    }),
  workType: Joi.string().trim().min(1).required().messages({
    'string.empty': 'Work type is required',
    'any.required': 'Work type is required',
  }),
  isEmergencyRegularizationAllowed: Joi.boolean().optional().default(false),
  candidateId: Joi.string().trim().allow('', null).optional(),
  dateOfBirth: Joi.date().iso().optional().allow(null).messages({
    'date.format': 'Date of Birth must be in YYYY-MM-DD format',
    'date.base': 'Date of Birth must be a valid date',
  }),
  team: Joi.string().trim().min(1).required().messages({
    'string.empty': 'Team name is required',
    'any.required': 'Team name is required',
  }),
  employmentType: Joi.string()
    .valid(...VALID_EMPLOYMENT_TYPES)
    // Required in the Create User form. Optional here because the CIF
    // "create user" modal posts to the same endpoint without it.
    .optional()
    .messages({
      'any.only': 'Choose an employment type: Contract, Intern or Full time.',
    }),
  // Chosen by HR in Create User. Left out, it follows the employment type.
  noticePeriod: Joi.string()
    .valid(...SELECTABLE_NOTICE_PERIODS)
    .optional()
    .allow('', null)
    .messages({
      'any.only': 'Choose a notice period: 7, 15, 30, 60 or 90 days.',
    }),
  personalEmail: personalEmailSchema,
  shiftTime: shiftClockSchema('Shift start time'),
  shiftEndTime: shiftClockSchema('Shift end time'),
}).options({ stripUnknown: true }); // Remove fields not defined in the schema

// Schema for updating an existing user
const updateUserSchema = Joi.object({
  firstName: Joi.string().trim().min(1).optional(),
  lastName: Joi.string().trim().min(1).optional(),
  email: Joi.string().trim().email().optional().messages({
    'string.email': 'Please provide a valid email address',
  }),
  // Password update should likely be a separate endpoint/process for security
  // password: Joi.string().min(8).optional(),
  employeeId: Joi.string().trim().optional().allow('', null),
  jobTitle: Joi.string().trim().optional().allow('', null),
  department: Joi.string().trim().optional().allow('', null),
  hireDate: Joi.date().iso().optional().allow(null),
  phoneNumber: Joi.string().trim().optional().allow('', null),
  alternatePhoneNumber: Joi.string().trim().optional().allow('', null),
  teamLeadId: Joi.string().hex(),
  subTeamLeadId: Joi.string().hex().allow(null, ''),
  hrPocId: Joi.string().hex().allow(null, ''),
  /** Not mandatory — only set for employees who report into a zone. */
  zonalHeadId: Joi.string().hex().allow(null, ''),

  address: addressSchema.optional(),
  role: Joi.string()
    .valid(...VALID_USER_ROLES)
    .optional()
    .messages({
      'any.only': `Role must be one of [${VALID_USER_ROLES.join(', ')}]`,
    }),
  status: Joi.string()
    .valid(...VALID_EMPLOYEE_STATUS)
    .optional()
    .messages({
      'any.only': `Status must be one of [${VALID_EMPLOYEE_STATUS.join(', ')}]`,
    }),
  workType: Joi.string().trim().optional().allow('', null).messages({
    'string.empty': 'Work type cannot be empty',
  }),
  isEmergencyRegularizationAllowed: Joi.boolean().optional(),
  dateOfBirth: Joi.date().iso().optional().allow(null).messages({
    'date.format': 'Date of Birth must be in YYYY-MM-DD format',
    'date.base': 'Date of Birth must be a valid date',
  }),
  onrollDate: Joi.date().iso().optional().allow(null).messages({
    'date.format': 'Onroll date must be in YYYY-MM-DD format',
    'date.base': 'Onroll date must be a valid date',
  }),
  shiftTime: Joi.string().trim().optional().allow('', null).messages({
    'string.base': 'Shift time must be a string',
  }),
  shiftEndTime: shiftClockSchema('Shift end time'),
  personalEmail: personalEmailSchema,
  expenseBand: Joi.string()
    .trim()
    .uppercase()
    .valid(...VALID_EXPENSE_BANDS)
    .optional()
    .allow(null, '')
    .messages({
      'any.only': `Expense band must be one of: ${VALID_EXPENSE_BANDS.join(', ')}`,
    }),
  // Edit User: probation and notice period are worked out again from it.
  employmentType: Joi.string()
    .valid(...VALID_EMPLOYMENT_TYPES)
    .optional()
    .allow('', null)
    .messages({
      'any.only': 'Choose an employment type: Contract, Intern or Full time.',
    }),
  // Older profiles may still hold '1 month' / '2 months'.
  noticePeriod: Joi.string()
    .valid(...VALID_NOTICE_PERIODS)
    .optional()
    .allow('', null)
    .messages({
      'any.only': 'Choose a notice period: 7, 15, 30, 60 or 90 days.',
    }),
})
  .min(1)
  .options({ stripUnknown: true }); // Require at least one field to update

// Schema for user login
const loginSchema = Joi.object({
  email: Joi.string().trim().email().required().messages({
    'string.email': 'Please provide a valid email address',
    'string.empty': 'Email is required',
    'any.required': 'Email is required',
  }),
  password: Joi.string().required().messages({
    'string.empty': 'Password is required',
    'any.required': 'Password is required',
  }),
}).options({ stripUnknown: true });

// Schema for validating query parameters for fetching users
const getAllUsersSchema = Joi.object({
  page: Joi.number().integer().positive().optional().default(1),
  limit: Joi.number().integer().positive().optional().default(10),
  search: Joi.string().trim().allow('').optional(),
  role: Joi.string()
    .valid(...VALID_USER_ROLES)
    .optional(),
  // 'exited' = resigned, terminated or absconded (View User → Exited users).
  status: Joi.string()
    .valid(...VALID_EMPLOYEE_STATUS, 'exited')
    .optional(),
  workType: Joi.string().trim().valid('WFH', 'WFO').optional(),
  department: Joi.string().trim().allow('').optional(),
  teamLeadId: Joi.string().trim().allow('').optional(),
  subTeamLeadId: Joi.string().trim().allow('').optional(),
  sortBy: Joi.string().trim().optional().default('createdAt'), // Field to sort by
  sortOrder: Joi.string().valid('asc', 'desc').optional().default('desc'), // Sort direction
  isPaginated: Joi.boolean().optional().default(true), // Default to paginated results
  isAttendanceLog: Joi.boolean().optional().default(false),
  isMeetingAttendee: Joi.boolean().optional().default(false),
  // View User page: tiles, Status filter and per-person team view fields.
  teamView: Joi.boolean().optional().default(false),
  tile: Joi.string().valid('all', 'fulltime', 'probation', 'notice').optional(),
  statusView: Joi.string()
    .valid('probation', 'intern', 'full_time', 'full_time_head')
    .optional(),
}).options({ stripUnknown: true });

const changePasswordSchema = Joi.object({
  oldPassword: Joi.string().required().messages({
    'string.empty': 'Current password is required',
    'any.required': 'Current password is required',
  }),
  newPassword: Joi.string().min(8).required().messages({
    'string.min': 'New password must be at least 8 characters long',
    'string.empty': 'New password is required',
    'any.required': 'New password is required',
  }),
  // Required (and checked by the service) only while user.mustChangePassword is true
  otp: Joi.string()
    .pattern(/^\d{4}$/)
    .optional()
    .messages({ 'string.pattern.base': 'OTP must be 4 digits' }),
  // Optional: Add complexity rules (e.g., regex for uppercase, number, symbol)
  // newPassword: Joi.string().min(8).pattern(new RegExp('^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[!@#$%^&*])')).required().messages({ ... }),
}).options({ stripUnknown: true });

// Schema for requesting a password reset link
const forgotPasswordSchema = Joi.object({
  email: Joi.string().trim().email().required().messages({
    'string.email': 'Please provide a valid email address',
    'string.empty': 'Email is required',
    'any.required': 'Email is required',
  }),
}).options({ stripUnknown: true });

const verifyOtpSchema = Joi.object({
  email: Joi.string().trim().email().required().messages({
    // Need email to find user
    'string.email': 'Please provide a valid email address',
    'string.empty': 'Email is required',
    'any.required': 'Email is required',
  }),
  otp: Joi.string()
    .trim()
    .length(6) // Assuming 6-digit OTP
    .pattern(/^[0-9]+$/) // Ensure it's numeric
    .required()
    .messages({
      'string.length': 'OTP must be 6 digits long',
      'string.pattern.base': 'OTP must contain only digits',
      'string.empty': 'OTP is required',
      'any.required': 'OTP is required',
    }),
  newPassword: Joi.string().min(8).required().messages({
    'string.min': 'New password must be at least 8 characters long',
    'string.empty': 'New password is required',
    'any.required': 'New password is required',
  }),
}).options({ stripUnknown: true });

const bulkCreateUserRowSchema = Joi.object({
  firstName: Joi.string().trim().min(1).required().messages({
    'string.empty': 'FirstName is required',
    'any.required': 'FirstName is required',
  }),
  lastName: Joi.string().trim().min(1).required().messages({
    'string.empty': 'LastName is required',
    'any.required': 'LastName is required',
  }),
  email: Joi.string().trim().email().required().messages({
    'string.email': 'Invalid Email format',
    'string.empty': 'Email is required',
    'any.required': 'Email is required',
  }),
  password: Joi.string().min(8).required().messages({
    'string.min': 'Password must be at least 8 characters long',
    'string.empty': 'Password is required',
    'any.required': 'Password is required',
  }),
  jobTitle: Joi.string().trim().optional().allow('', null),
  department: Joi.string()
    .trim()
    .pattern(/^[0-9a-fA-F]{24}$/)
    .optional()
    .allow('', null)
    .messages({
      'string.pattern.base': 'Invalid Department ObjectId',
    }),
  hireDate: Joi.date().optional().allow('', null).iso().messages({
    // Expects YYYY-MM-DD
    'date.format': 'HireDate must be in YYYY-MM-DD format',
  }),
  phoneNumber: Joi.string().trim().optional().allow('', null),
  teamLeadId: Joi.string().trim().optional().allow('', null).messages({
    'string.pattern.base': 'Invalid TeamLeadID ObjectId',
  }),
  subTeamLeadId: Joi.string().trim().optional().allow('', null).messages({
    'string.pattern.base': 'Invalid SubTeamLeadID ObjectId',
  }),
  role: Joi.string()
    .trim()
    .valid(...VALID_USER_ROLES)
    .required()
    .messages({
      'any.only': `Role must be one of [${VALID_USER_ROLES.join(', ')}]`,
      'string.empty': 'Role is required',
      'any.required': 'Role is required',
    }),
  status: Joi.string()
    .trim()
    .valid(...VALID_EMPLOYEE_STATUS)
    .required()
    .messages({
      'any.only': `Status must be one of [${VALID_EMPLOYEE_STATUS.join(', ')}]`,
      'string.empty': 'Status is required',
      'any.required': 'Status is required',
    }),
}).options({ stripUnknown: true });


const getUserHistorySchema = Joi.object({
  userId: Joi.string().trim().required().messages({
    'string.empty': 'UserId is required',
    'any.required': 'UserId is required',
  }),
}).options({ stripUnknown: true });

const getUserByTlIdSchema = Joi.object({
  userId: Joi.string().trim().required(),
  userRole: Joi.string().trim().valid(...VALID_USER_ROLES).required(),
  isTeamDetail: Joi.boolean().optional().default(false),
});

// Query schema for TL/SubTL "View Team" page filters
const getTeamDetailsQuerySchema = Joi.object({
  // View Team page: include people on notice and add team view fields.
  teamView: Joi.boolean().optional().default(false),
  workType: Joi.string().trim().valid('WFH', 'WFO').optional(),
  // 'resigned': View Team "Resigned" card (people who have left).
  status: Joi.string().trim().valid('probation', 'onroll', 'resigned').optional(),
  search: Joi.string().trim().allow('').optional(),
}).options({ stripUnknown: true });

const updateReporteeExpenseBandSchema = Joi.object({
  expenseBand: Joi.string()
    .trim()
    .uppercase()
    .valid(...VALID_EXPENSE_BANDS)
    .required()
    .messages({
      'any.only': `Expense band must be one of: ${VALID_EXPENSE_BANDS.join(', ')}`,
      'any.required': 'Expense band is required.',
    }),
}).options({ stripUnknown: true });

const updateShiftTimeSchema = Joi.object({
  shiftTime: Joi.alternatives()
    .try(
      Joi.string()
        .trim()
        .pattern(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/)
        .messages({
          'string.pattern.base': 'Shift time must be in HH:MM format (24-hour)',
          'string.empty': 'Shift time is required',
        }),
      Joi.valid(null, '')
    )
    .optional(),
  isEmergencyRegularizationAllowed: Joi.boolean().optional(),
  canApproveAsSubTeamLead: Joi.boolean().optional(),
})
  // At least one of the fields must be provided
  .or('shiftTime', 'isEmergencyRegularizationAllowed', 'canApproveAsSubTeamLead')
  .options({ stripUnknown: true });


module.exports = {
  createUserSchema,
  updateUserSchema,
  loginSchema,
  mongoIdSchema,
  getAllUsersSchema,
  changePasswordSchema,
  forgotPasswordSchema,
  verifyOtpSchema,
  bulkCreateUserRowSchema,
  getUserHistorySchema,
  getUserByTlIdSchema,
  getTeamDetailsQuerySchema,
  updateReporteeExpenseBandSchema,
  updateShiftTimeSchema,
};