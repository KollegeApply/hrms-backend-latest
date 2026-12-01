const Joi = require('joi');
const {
  EXPENSE_TYPES_CREATE,
  TRAVEL_SUBCATEGORIES,
  FOOD_SUBCATEGORIES,
  MISCELLANEOUS_SUBCATEGORIES,
  TRIP_CONTEXT_VALUES,
  TRIP_ORIGIN_VALUES,
  TRIP_LEG_VALUES,
  EXPENSE_POLICY_TAG_VALUES,
} = require('../utility/expensePolicyConstants');

const objectIdSchema = Joi.string()
  .custom((value, helpers) => {
    if (!/^[a-fA-F0-9]{24}$/.test(value)) {
      return helpers.error('any.invalid');
    }
    return value;
  }, 'ObjectId Validation')
  .message({ 'any.invalid': 'Invalid MongoDB ObjectId' });

const allowedActions = ['approved', 'rejected', 'returned'];

const createExpenseSchema = Joi.object({
  date: Joi.date().required().messages({
    'date.base': 'Expense date must be a valid date.',
    'any.required': 'Expense date is required.',
  }),
  name: Joi.string()
    .trim()
    .max(100)
    .pattern(/^[a-zA-Z0-9\s.,&()-]+$/)
    .required()
    .messages({
      'string.empty': 'Expense name is required.',
      'string.max': 'Expense name cannot exceed 100 characters.',
      'string.pattern.base':
        'Expense name contains unsupported special characters.',
    }),
  type: Joi.string()
    .valid(...EXPENSE_TYPES_CREATE)
    .required()
    .messages({
      'any.only': `Expense type must be one of: ${EXPENSE_TYPES_CREATE.join(', ')}`,
      'any.required': 'Expense type is required.',
    }),
  /**
   * Sales Expense carries the KAPP ID / Institute Name reporting fields;
   * Normal Expense never does. Defaults to Sales Expense.
   */
  expenseCategory: Joi.string().valid('sales', 'normal').default('sales'),
  subCategory: Joi.string().trim().max(120).allow('', null).optional(),
  distanceKm: Joi.number().min(0).allow(null).optional(),
  clientName: Joi.string().trim().max(100).allow('', null).optional(),
  clientPocName: Joi.string().trim().max(100).allow('', null).optional(),
  clientPocDesignation: Joi.string().trim().max(100).allow('', null).optional(),
  attendeeUserIds: Joi.array().items(objectIdSchema).max(200).optional(),
  miscOthersDescription: Joi.string().trim().max(300).allow('', null).optional(),
  travelMiscDescription: Joi.string().trim().max(200).allow('', null).optional(),
  cityTier: Joi.string().valid('Metro', 'Non-Metro').allow('', null).optional(),
  miscellaneousType: Joi.string().trim().max(200).allow('', null).optional(),
  kappId: Joi.string().trim().max(50).allow('', null).optional(),
  instituteName: Joi.string().trim().max(200).allow('', null).optional(),
  tripContext: Joi.string()
    .valid(...TRIP_CONTEXT_VALUES)
    .allow('', null)
    .optional(),
  /** Policy: every travel claim states where the trip started and the client site visited. */
  tripOrigin: Joi.string()
    .valid(...TRIP_ORIGIN_VALUES)
    .allow('', null)
    .optional(),
  tripLeg: Joi.string()
    .valid(...TRIP_LEG_VALUES)
    .allow('', null)
    .optional(),
  tripReturnTo: Joi.string()
    .valid(...TRIP_ORIGIN_VALUES)
    .allow('', null)
    .optional(),
  tripOriginDetail: Joi.string().trim().max(200).allow('', null).optional(),
  destination: Joi.string().trim().max(300).allow('', null).optional(),
  amount: Joi.number().precision(2).greater(0).required().messages({
    'number.base': 'Amount must be a valid number.',
    'number.greater': 'Amount must be greater than 0.',
    'any.required': 'Amount is required.',
  }),
  purpose: Joi.string().trim().max(500).required().messages({
    'string.empty': 'Purpose is required.',
    'string.max': 'Purpose cannot exceed 500 characters.',
    'any.required': 'Purpose is required.',
  }),
  attachmentUrl: Joi.string()
    .trim()
    .max(500)
    .allow(null, '')
    .optional()
    .messages({
      'string.max': 'Attachment URL cannot exceed 500 characters.',
    }),
  /**
   * Multi-expense-for-one-meeting flow — "Save" keeps this line as a draft
   * instead of routing it into the approval workflow. Draft lines of any
   * type carry the shared date + KAPP ID + Institute Name group key so they
   * group together on the Drafts tab and submit together later.
   */
  isDraft: Joi.boolean().optional(),
})
  .custom((value, helpers) => {
    const { type, subCategory, distanceKm, attendeeUserIds } = value;
    const isSales = value.expenseCategory !== 'normal';
    // KAPP ID / Institute Name apply only under Sales Expense — Normal
    // Expense never asks for either field. Under Sales Expense they're
    // mandatory for Travel, Food, Client Gifting and Client Lunch, and
    // optional (but still allowed, for grouping) for every other type.
    const kappIdMandatory =
      isSales &&
      (type === 'Travel' ||
        type === 'Food' ||
        (type === 'Miscellaneous' && (subCategory === 'Client Gifting' || subCategory === 'Client Lunch')));

    if (type === 'Travel') {
      if (!subCategory || !TRAVEL_SUBCATEGORIES.includes(subCategory)) {
        return helpers.message({
          custom: `Travel requires subCategory to be one of: ${TRAVEL_SUBCATEGORIES.join(', ')}`,
        });
      }
      if (subCategory === '2 Wheeler' || subCategory === '4 Wheeler') {
        if (distanceKm == null || Number(distanceKm) <= 0) {
          return helpers.message({
            custom:
              'Distance (km) is required and must be greater than 0 for 2 Wheeler / 4 Wheeler.',
          });
        }
      }
      if (subCategory === 'Misc') {
        const desc = (value.travelMiscDescription || '').trim();
        if (!desc) {
          return helpers.message({
            custom: 'Description is required for Travel > Misc (max 200 characters).',
          });
        }
      }

      if (!value.tripContext || !TRIP_CONTEXT_VALUES.includes(value.tripContext)) {
        return helpers.message({
          custom: `Trip Context is required for Travel expenses and must be one of: ${TRIP_CONTEXT_VALUES.join(', ')}`,
        });
      }
      // Claim documentation (Policy): no origin / destination, no payment.
      const isReturnLeg = value.tripLeg === 'Return';
      const isInterClientLeg = value.tripLeg === 'Inter-client';
      if (isInterClientLeg) {
        // Client site -> client site: no Office endpoint, so the starting
        // client site is captured as free text.
        if (!(value.tripOriginDetail || '').trim()) {
          return helpers.message({
            custom: 'Please state the client site the trip started from.',
          });
        }
      } else if (isReturnLeg) {
        if (!value.tripReturnTo || !TRIP_ORIGIN_VALUES.includes(value.tripReturnTo)) {
          return helpers.message({
            custom: `Where the return trip ended is required and must be one of: ${TRIP_ORIGIN_VALUES.join(', ')}`,
          });
        }
        if (value.tripReturnTo !== 'Office' && !(value.tripOriginDetail || '').trim()) {
          return helpers.message({
            custom: 'Please state where the return trip ended when it is not the Office.',
          });
        }
      } else {
        if (!value.tripOrigin || !TRIP_ORIGIN_VALUES.includes(value.tripOrigin)) {
          return helpers.message({
            custom: `Trip origin is required for Travel expenses and must be one of: ${TRIP_ORIGIN_VALUES.join(', ')}`,
          });
        }
        if (value.tripOrigin !== 'Office' && !(value.tripOriginDetail || '').trim()) {
          return helpers.message({
            custom: 'Please state the actual starting point of the trip when it is not the Office.',
          });
        }
      }
      if (!(value.destination || '').trim()) {
        return helpers.message({
          custom:
            'Destination (locality / address of the client site) is required for Travel expenses.',
        });
      }
    } else if (value.tripContext || value.tripOrigin || value.tripReturnTo || value.tripLeg || value.destination) {
      return helpers.message({
        custom: 'tripContext, tripOrigin and destination are only allowed for Travel expenses.',
      });
    }

    if (kappIdMandatory) {
      if (!(value.kappId || '').trim()) {
        return helpers.message({
          custom: `KAAP ID is required for ${type} expenses.`,
        });
      }
      if (!(value.instituteName || '').trim()) {
        return helpers.message({
          custom: `Institute Name is required for ${type} expenses.`,
        });
      }
    } else if (!isSales && (value.kappId || value.instituteName)) {
      return helpers.message({
        custom: 'kappId and instituteName are only allowed for Sales Expense.',
      });
    }

    if (type === 'Food') {
      if (!subCategory || !FOOD_SUBCATEGORIES.includes(subCategory)) {
        return helpers.message({
          custom: `Food requires subCategory to be one of: ${FOOD_SUBCATEGORIES.join(', ')}`,
        });
      }
    }

    if (type === 'Miscellaneous') {
      if (!subCategory || !MISCELLANEOUS_SUBCATEGORIES.includes(subCategory)) {
        return helpers.message({
          custom: `Miscellaneous requires subCategory to be one of: ${MISCELLANEOUS_SUBCATEGORIES.join(', ')}`,
        });
      }
      if (subCategory === 'Hotel Accommodation') {
        if (!value.cityTier || !['Metro', 'Non-Metro'].includes(value.cityTier)) {
          return helpers.message({
            custom:
              'cityTier is required for Hotel Accommodation and must be Metro or Non-Metro.',
          });
        }
      }
      if (subCategory === 'Others') {
        const d = (value.miscOthersDescription || '').trim();
        if (!d) {
          return helpers.message({
            custom:
              'Description is required for Miscellaneous > Others (max 300 characters).',
          });
        }
      }
      if (subCategory === 'Client Gifting' || subCategory === 'Client Lunch') {
        if (subCategory === 'Client Lunch' && !(value.clientName || '').trim()) {
          return helpers.message({ custom: 'Client Name is required.' });
        }
        if (!(value.clientPocName || '').trim()) {
          return helpers.message({ custom: 'POC Name is required.' });
        }
        if (!(value.clientPocDesignation || '').trim()) {
          return helpers.message({ custom: 'POC Designation is required.' });
        }
      }
    }

    if (type === 'Team Lunch') {
      if (!Array.isArray(attendeeUserIds) || attendeeUserIds.length < 1) {
        return helpers.message({
          custom: 'Team Lunch requires at least one attendee (attendeeUserIds).',
        });
      }
    }

    if (
      type !== 'Travel' &&
      type !== 'Food' &&
      type !== 'Miscellaneous' &&
      subCategory
    ) {
      return helpers.message({
        custom: 'subCategory must only be sent for Travel, Food, or Miscellaneous.',
      });
    }

    if (value.cityTier) {
      if (!(type === 'Miscellaneous' && subCategory === 'Hotel Accommodation')) {
        return helpers.message({
          custom: 'cityTier is only allowed for Miscellaneous > Hotel Accommodation.',
        });
      }
    }

    return value;
  }, 'Phase 2 expense cross-field rules')
  .options({ stripUnknown: true });

const listExpenseSchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(10000).default(10),
  status: Joi.string().trim().allow(''),
  type: Joi.string().trim().allow(''),
  fromDate: Joi.date(),
  toDate: Joi.date(),
  queue: Joi.string()
    .trim()
    .valid('team', 'zonal', 'finance', 'finance-review', 'finance-issues', 'all')
    .optional(),
  search: Joi.string().trim().allow(''),
  userId: objectIdSchema.optional(),
  /** CSV of Base location (Intracity) / Outstation (Intercity); Travel only. */
  tripContext: Joi.string()
    .trim()
    .allow('')
    .custom((value, helpers) => {
      if (!value) return value;
      const values = value.split(',').map((v) => v.trim()).filter(Boolean);
      const invalid = values.filter((v) => !TRIP_CONTEXT_VALUES.includes(v));
      if (invalid.length) {
        return helpers.error('any.invalid');
      }
      return value;
    }, 'Trip context validation')
    .messages({
      'any.invalid': `tripContext must be one of: ${TRIP_CONTEXT_VALUES.join(', ')}`,
    }),
  /** CSV of in-policy / out-of-policy; empty means no policy filter. */
  policyTag: Joi.string()
    .trim()
    .allow('')
    .custom((value, helpers) => {
      const tags = value
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean);
      if (tags.some((tag) => !EXPENSE_POLICY_TAG_VALUES.includes(tag))) {
        return helpers.error('any.invalid');
      }
      return value;
    }, 'Policy tag validation')
    .messages({
      'any.invalid': `policyTag must be one of: ${EXPENSE_POLICY_TAG_VALUES.join(', ')}`,
    }),
}).options({ stripUnknown: true });

/** Add Expense running total — the claimant's own spend for one month. */
const myMonthlyTotalSchema = Joi.object({
  month: Joi.number().integer().min(1).max(12).optional(),
  year: Joi.number().integer().min(2000).max(2100).optional(),
  /** An explicit range wins over month/year (the list's date-range filter). */
  fromDate: Joi.date().optional(),
  toDate: Joi.date().optional(),
  type: Joi.string().trim().allow('').optional(),
  status: Joi.string().trim().allow('').optional(),
}).options({ stripUnknown: true });

/** My Dashboard / Team Member Dashboard — optional date-range filter. */
const myDashboardSchema = Joi.object({
  fromDate: Joi.date().optional(),
  toDate: Joi.date().min(Joi.ref('fromDate')).optional().messages({
    'date.min': 'toDate must be on or after fromDate.',
  }),
}).options({ stripUnknown: true });

/** Team Lead Bulk Approve summary — one row per employee per month. */
const tlBulkSummarySchema = Joi.object({
  month: Joi.number().integer().min(1).max(12).optional(),
  year: Joi.number().integer().min(2000).max(2100).optional(),
}).options({ stripUnknown: true });

const expenseIdSchema = Joi.object({
  id: objectIdSchema.required().messages({
    'any.required': 'Expense id is required.',
  }),
});

/** Finance "Raise an Issue" — the issue text is all Finance submits. */
const raiseFinanceIssueSchema = Joi.object({
  id: objectIdSchema.required(),
  message: Joi.string()
    .trim()
    .min(10)
    .max(500)
    .required()
    .messages({
      'string.min': 'Issue must be at least 10 characters.',
      'string.max': 'Issue must be at most 500 characters.',
      'any.required': 'Issue is required.',
      'string.empty': 'Issue is required.',
    }),
});

/** Finance "Mark as Paid" — the reason is all Finance submits. */
const markExpensePaidSchema = Joi.object({
  id: objectIdSchema.required(),
  remark: Joi.string()
    .trim()
    .min(5)
    .max(500)
    .required()
    .messages({
      'string.min': 'Reason must be at least 5 characters.',
      'string.max': 'Reason must be at most 500 characters.',
      'any.required': 'Reason is required.',
      'string.empty': 'Reason is required.',
    }),
});

const allowedStatuses = [
  'submitted',
  'tl-approved',
  'tl-rejected',
  'zonal-pending',
  'zonal-rejected',
  'zonal-approved',
  'admin-approved',
  'expense-rejected',
  'expense-returned',
  'expense-approved',
  'paid',
];

const updateExpenseStatusSchema = Joi.object({
  id: objectIdSchema.required().messages({
    'any.required': 'Expense id is required.',
  }),
  action: Joi.string()
    .valid(...allowedActions)
    .required()
    .messages({
      'any.required': 'Action is required.',
      'any.only': `Action must be one of: ${allowedActions.join(', ')}`,
    }),
  expectedStatus: Joi.string()
    .trim()
    .valid(...allowedStatuses)
    .optional(),
  remark: Joi.when('action', {
    is: 'approved',
    then: Joi.string()
      .trim()
      .min(8)
      .max(500)
      .required()
      .messages({
        'string.min': 'Approval remarks must be at least 8 characters.',
        'any.required': 'Approval remarks are required.',
        'string.empty': 'Approval remarks are required.',
      }),
    otherwise: Joi.when('action', {
      is: 'returned',
      then: Joi.string()
        .trim()
        .min(10)
        .max(500)
        .required()
        .messages({
          'string.min': 'Return reason must be at least 10 characters.',
          'any.required': 'Return reason is required.',
          'string.empty': 'Return reason is required.',
        }),
      otherwise: Joi.string()
        .trim()
        .min(10)
        .max(500)
        .required()
        .messages({
          'string.min': 'Rejection reason must be at least 10 characters.',
          'any.required': 'Rejection reason is required.',
          'string.empty': 'Rejection reason is required.',
        }),
    }),
  }),
}).options({ stripUnknown: true });

const bulkApproveExpenseSchema = Joi.object({
  expenseIds: Joi.array()
    .items(objectIdSchema)
    .min(1)
    .max(50)
    .unique()
    .required()
    .messages({
      'array.min': 'At least one expense id is required.',
      'array.max': 'You can approve up to 50 expenses at once.',
      'any.required': 'Expense ids are required.',
    }),
  remark: Joi.string()
    .trim()
    .min(8)
    .max(500)
    .required()
    .messages({
      'string.min': 'Approval remarks must be at least 8 characters.',
      'any.required': 'Approval remarks are required.',
      'string.empty': 'Approval remarks are required.',
    }),
  sendMail: Joi.boolean().optional(),
}).options({ stripUnknown: true });

const expenseDashboardSchema = Joi.object({
  month: Joi.number().integer().min(1).max(12).optional().messages({
    'number.min': 'Month must be between 1 and 12.',
    'number.max': 'Month must be between 1 and 12.',
  }),
  year: Joi.number().integer().min(2000).max(2100).optional(),
  fromDate: Joi.date().iso().optional(),
  toDate: Joi.date().iso().min(Joi.ref('fromDate')).optional().messages({
    'date.min': 'toDate must be on or after fromDate.',
  }),
  team: Joi.string().trim().allow('').optional(),
  employeeId: Joi.alternatives()
    .try(objectIdSchema, Joi.string().trim().min(1))
    .optional()
    .messages({
      'alternatives.match': 'employeeId must be a valid user id or employee code.',
    }),
  status: Joi.string().trim().allow('').optional(),
  departmentId: objectIdSchema.optional(),
  /** Free-text search — expense KAPP ID, expense name, institute, or employee name/code. */
  search: Joi.string().trim().max(100).allow('').optional(),
  groupBy: Joi.string().valid('employee', 'department', 'custom').default('employee'),
  // Two-level dropdown grouping for the "custom" view — grouping itself
  // happens client-side over the flat rows this mode returns.
  groupField1: Joi.string()
    .valid('date', 'account', 'employee', 'category', 'status')
    .optional(),
  groupField2: Joi.string()
    .valid('date', 'account', 'employee', 'category', 'status')
    .optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(10000).default(10),
})
  .options({ stripUnknown: true })
  .custom((value, helpers) => {
    const hasRange = Boolean(value.fromDate && value.toDate);
    const hasMonthYear = Boolean(value.month && value.year);
    if (!hasRange && !hasMonthYear) {
      return helpers.message(
        'Provide either month & year, or a fromDate/toDate range.'
      );
    }
    return value;
  });

/** Dashboard drill-down — one employee's records, same filter state as the grouped view. */
const expenseDashboardRecordsSchema = Joi.object({
  month: Joi.number().integer().min(1).max(12).required().messages({
    'any.required': 'Month is required.',
  }),
  year: Joi.number().integer().min(2000).max(2100).required().messages({
    'any.required': 'Year is required.',
  }),
  employeeId: Joi.alternatives()
    .try(objectIdSchema, Joi.string().trim().min(1))
    .required()
    .messages({
      'any.required': 'employeeId is required.',
      'alternatives.match': 'employeeId must be a valid user id or employee code.',
    }),
  team: Joi.string().trim().allow('').optional(),
  status: Joi.string().trim().allow('').optional(),
  departmentId: objectIdSchema.optional(),
  /** Free-text search — expense KAPP ID, expense name, institute, or employee name/code. */
  search: Joi.string().trim().max(100).allow('').optional(),
}).options({ stripUnknown: true });

const bulkRejectExpenseSchema = Joi.object({
  expenseIds: Joi.array()
    .items(objectIdSchema)
    .min(1)
    .max(50)
    .unique()
    .required()
    .messages({
      'array.min': 'At least one expense id is required.',
      'array.max': 'You can reject up to 50 expenses at once.',
      'any.required': 'Expense ids are required.',
    }),
  remark: Joi.string()
    .trim()
    .min(10)
    .max(500)
    .required()
    .messages({
      'string.min': 'Rejection reason must be at least 10 characters.',
      'any.required': 'Rejection reason is required.',
      'string.empty': 'Rejection reason is required.',
    }),
  sendMail: Joi.boolean().optional(),
}).options({ stripUnknown: true });

/** Multi-expense-for-one-meeting flow — submit every draft in a date+KAPP ID group. */
const submitExpenseDraftsSchema = Joi.object({
  date: Joi.date().required().messages({
    'date.base': 'Date is required.',
    'any.required': 'Date is required.',
  }),
  kappId: Joi.string().trim().max(50).required().messages({
    'string.empty': 'KAPP ID is required.',
    'any.required': 'KAPP ID is required.',
  }),
  instituteName: Joi.string().trim().max(200).allow('', null).optional(),
}).options({ stripUnknown: true });

/** FR-1.1/1.2 — Admin-only global/department expense filing cutoff toggle. */
/** Expense dept — mark an employee's monthly out-of-station travel mandate. */
const outstationMandateSchema = Joi.object({
  userId: objectIdSchema.required(),
  year: Joi.number().integer().min(2000).max(2100).required(),
  month: Joi.number().integer().min(1).max(12).required(),
  completed: Joi.boolean().required(),
  remark: Joi.string().trim().max(300).allow('', null).optional(),
}).options({ stripUnknown: true });

const outstationMandateListSchema = Joi.object({
  year: Joi.number().integer().min(2000).max(2100).required(),
  month: Joi.number().integer().min(1).max(12).required(),
}).options({ stripUnknown: true });

const updateExpenseFilingCutoffSchema = Joi.object({
  cutoffActive: Joi.boolean().required().messages({
    'any.required': 'cutoffActive is required.',
  }),
  scope: Joi.string().valid('all', 'departments').required().messages({
    'any.only': 'scope must be either "all" or "departments".',
    'any.required': 'scope is required.',
  }),
  departmentIds: Joi.when('scope', {
    is: 'departments',
    then: Joi.array().items(objectIdSchema).min(1).required().messages({
      'array.min': 'Select at least one department, or choose All Employees.',
      'any.required': 'departmentIds is required when scope is "departments".',
    }),
    otherwise: Joi.array().items(objectIdSchema).optional(),
  }),
  message: Joi.string().trim().max(300).allow('', null).optional().messages({
    'string.max': 'Message cannot exceed 300 characters.',
  }),
}).options({ stripUnknown: true });

module.exports = {
  createExpenseSchema,
  listExpenseSchema,
  expenseDashboardSchema,
  expenseDashboardRecordsSchema,
  tlBulkSummarySchema,
  myMonthlyTotalSchema,
  myDashboardSchema,
  expenseIdSchema,
  updateExpenseStatusSchema,
  raiseFinanceIssueSchema,
  markExpensePaidSchema,
  bulkApproveExpenseSchema,
  bulkRejectExpenseSchema,
  updateExpenseFilingCutoffSchema,
  submitExpenseDraftsSchema,
  outstationMandateSchema,
  outstationMandateListSchema,
};
