const Joi = require('joi');

// Employment Type in the invite (stored in employeeStatus)
const CIF_EMPLOYMENT_TYPES = ['intern', 'full time', 'freelancer', 'contract'];

const candidateCreateSchema = Joi.object({
  pointOfContact: Joi.string().optional().allow(null, ''),
  firstName: Joi.string().required(),
  lastName: Joi.string().required(),
  personalEmail: Joi.string().trim().lowercase().email().required().messages({
    'string.email': 'Enter a valid email.',
    'string.empty': 'Email is required.',
  }),
  // Stored as the 10 digits; +91 is fixed in the UI
  phoneNumber: Joi.string().trim().pattern(/^\d{10}$/).required().messages({
    'string.pattern.base': 'Enter a 10-digit mobile number.',
    'string.empty': 'Enter a 10-digit mobile number.',
    'any.required': 'Enter a 10-digit mobile number.',
  }),
  employeeStatus: Joi.string().trim().lowercase().valid(...CIF_EMPLOYMENT_TYPES).required().messages({
    'any.only': 'Choose an employment type: Intern, Full time, Freelancer or Contract.',
    'string.empty': 'Employment type is required.',
  }),
  designation: Joi.string().trim().required().messages({
    'string.empty': 'Designation is required.',
    'any.required': 'Designation is required.',
  }),
  department: Joi.string().trim().required().messages({
    'string.empty': 'Department is required.',
    'any.required': 'Department is required.',
  }),
  reportingLocation: Joi.string().required(),
  requestsSent: Joi.object({
    byod: Joi.boolean().optional(),
    byov: Joi.boolean().optional(),
  }).optional(),
  esicRequired: Joi.boolean().optional(),
  userDetails: Joi.object().optional(),
});


// Define regex patterns for validation consistency
const AADHAR_REGEX = /^\d{4}\s?\d{4}\s?\d{4}$/;
const PAN_REGEX = /^[A-Z]{5}\d{4}[A-Z]$/;
const UAN_REGEX = /^\d{12}$/;

/**
 * @description Schema for validating a partial draft of the Candidate Information Form (CIF).
 * It allows any top-level key (e.g., 'personalInfo', 'addressDetails') to be present
 * while making all fields within them optional, except where conditionally required.
 */
const candidateDraftSchema = Joi.object({
  // Personal Info (only validate if present)
  personalInfo: Joi.object({
    firstName: Joi.string().min(1).optional(),
    lastName: Joi.string().min(1).optional(),
    email: Joi.string().email({ tlds: { allow: false } }).optional(), // Basic email validation
    phoneNumber: Joi.string().optional(),
    dateOfBirth: Joi.string().isoDate().optional(),
    placeOfBirth: Joi.string().min(1).optional(),
    gender: Joi.string().valid("male", "female", "other").optional(),
    fathersName: Joi.string().min(1).optional(),
    maritalStatus: Joi.string().valid("single", "married", "divorced", "widowed").optional(),

    // --- FIX: Corrected Joi.ref() to point to the sibling key 'maritalStatus' ---
    marriageDate: Joi.when("maritalStatus", {
      is: "married",
      then: Joi.string().isoDate().required(),
      otherwise: Joi.optional(),
    }),
    spouseName: Joi.when("maritalStatus", {
      is: "married",
      then: Joi.string().min(1).required(),
      otherwise: Joi.optional(),
    }),
    spouseDob: Joi.when("maritalStatus", {
      is: "married",
      then: Joi.string().isoDate().required(),
      otherwise: Joi.optional(),
    }),

    // Optional children fields
    hasChildren: Joi.string().valid("yes", "no").optional().allow(''),
    children: Joi.array().items(
      Joi.object({
        name: Joi.string().min(1).required(),
        dateOfBirth: Joi.string().isoDate().required(),
        gender: Joi.string().valid("male", "female", "other").required()
      })
    ).optional().allow(null, ''),

    nationality: Joi.string().min(1).optional(),
    aadharCard: Joi.string().pattern(AADHAR_REGEX).optional(),
    panCard: Joi.string().uppercase().pattern(PAN_REGEX).optional(),
    workExp: Joi.string().pattern(/^[0-9]+(\.[0-9]+)?$/).optional(),
    // Not asked of every Employment Type, and UAN is optional for some
    // (src/config/cifFieldRules.json): a draft may leave them empty.
    existingPfAccount: Joi.string().valid("yes", "no").allow("", null).optional(),
    existingUan: Joi.string().pattern(UAN_REGEX).allow("", null).optional(),


    emergencyContact: Joi.object({
      name: Joi.string().min(1).optional(),
      relationship: Joi.string().min(1).optional(),
      phoneNumber: Joi.string().optional(),
    }).optional(),

    bloodRelation: Joi.object({
      hasRelation: Joi.boolean().optional(),
      details: Joi.when("hasRelation", {
        is: true,
        then: Joi.string().min(1).required(),
        otherwise: Joi.optional(),
      }),
    }).optional(),
  }).optional(),

  // Address Details
  addressDetails: Joi.object({
    currentAddress: Joi.object({
      address: Joi.string().min(1).optional(),
      district: Joi.string().min(1).optional(),
      city: Joi.string().min(1).optional(),
      state: Joi.string().min(1).optional(),
      pincode: Joi.string().min(1).optional(),
      country: Joi.string().min(1).optional(),
    }).optional(),
    permanentAddress: Joi.object({
      address: Joi.string().min(1).optional(),
      district: Joi.string().min(1).optional(),
      city: Joi.string().min(1).optional(),
      state: Joi.string().min(1).optional(),
      pincode: Joi.string().min(1).optional(),
      country: Joi.string().min(1).optional(),
    }).optional(),
    sameAsCurrentAddress: Joi.boolean().optional(),
  }).optional(),

  educationDetails: Joi.object({
    tenth: Joi.object({
      institute: Joi.string().min(1).required().messages({
        'string.min': 'Institute required',
        'string.empty': 'Institute required',
      }),
      board: Joi.string().min(1).required().messages({
        'string.min': 'Board required',
        'string.empty': 'Board required',
      }),
      passoutYear: Joi.string().min(1).required().messages({
        'string.min': 'Passout year required',
        'string.empty': 'Passout year required',
      }),
    }),
    twelfth: Joi.object({
      institute: Joi.string().min(1).required().messages({
        'string.min': 'Institute required',
        'string.empty': 'Institute required',
      }),
      board: Joi.string().min(1).required().messages({
        'string.min': 'Board required',
        'string.empty': 'Board required',
      }),
      stream: Joi.string().min(1).required().messages({
        'string.min': 'Stream required',
        'string.empty': 'Stream required',
      }),
      passoutYear: Joi.string().min(1).required().messages({
        'string.min': 'Passout year required',
        'string.empty': 'Passout year required',
      }),
    }),
    graduation: Joi.object({
      institute: Joi.string().min(1).required().messages({
        'string.min': 'Institute required',
        'string.empty': 'Institute required',
      }),
      course: Joi.string().min(1).required().messages({
        'string.min': 'Course required',
        'string.empty': 'Course required',
      }),
      type: Joi.string().min(1).required().messages({
        'string.min': 'Type required',
        'string.empty': 'Type required',
      }),
      passoutYear: Joi.string().min(1).required().messages({
        'string.min': 'Passout year required',
        'string.empty': 'Passout year required',
      }),
    }),
    postGraduation: Joi.object({
      institute: Joi.string().allow('', null),
      course: Joi.string().allow('', null),
      type: Joi.string().allow('', null),
      passoutYear: Joi.string().allow('', null),
    }),
  }).optional(),
  employment: Joi.array().optional(),
  medicalInfo: Joi.object().optional(),
  backgroundInfo: Joi.object().optional(),
  bankDetails: Joi.object().optional(),
  documents: Joi.object().optional(),
  certification: Joi.any().optional(),
  esicDetails: Joi.object({
    nomineeName: Joi.string().allow('', null).optional(),
    relation: Joi.string().allow('', null).optional(),
    familyMemberAadhaarNumber: Joi.string().allow('', null).optional(),
    nearestDispensaryAddress: Joi.string().allow('', null).optional(),
  }).optional(),

}).unknown(true);

/*
 * Full submission (and HR's edit of a candidate): the FORMAT of each answer.
 *
 * Which fields are asked, and which are required, depends on the Employment
 * Type (src/config/cifFieldRules.json). The controller empties what isn't
 * asked before this check and runs the rules after it (utility/cifRules.js),
 * so an empty answer passes here. Spouse and children keep their own rules.
 */
const text = () => Joi.string().allow('', null).optional();
const textPattern = (regex) => Joi.string().allow('', null).pattern(regex).optional();
const isoDate = () => Joi.string().isoDate().allow('', null).optional();
const yesNo = () => Joi.string().valid('yes', 'no').allow('', null).optional();
const YEAR_REGEX = /^\d{4}$/;

const addressFormat = Joi.object({
  address: text(),
  district: text(),
  city: text(),
  state: text(),
  pincode: text(),
  country: text(),
});

const finalSubmitSchema = Joi.object({
  personalInfo: Joi.object({
    firstName: text(),
    lastName: text(),
    email: Joi.string().email().allow('', null).optional(),
    phoneNumber: text(),
    dateOfBirth: isoDate(),
    placeOfBirth: text(),
    gender: Joi.string().valid('male', 'female', 'other').allow('', null).optional(),
    fathersName: text(),
    maritalStatus: Joi.string().valid('single', 'married', 'divorced', 'widowed').allow('', null).optional(),

    marriageDate: Joi.when(Joi.ref('..maritalStatus'), {
      is: 'married',
      then: Joi.string().isoDate().required(),
      otherwise: Joi.forbidden(),
    }),
    spouseName: Joi.when(Joi.ref('..maritalStatus'), {
      is: 'married',
      then: Joi.string().min(1).required(),
      otherwise: Joi.forbidden(),
    }),
    spouseDob: Joi.when(Joi.ref('..maritalStatus'), {
      is: 'married',
      then: Joi.string().isoDate().required(),
      otherwise: Joi.forbidden(),
    }),

    // Child validation for married candidates
    hasChildren: Joi.when('maritalStatus', {
      is: 'married',
      then: Joi.string().valid('yes', 'no').required(),
      otherwise: Joi.optional().allow('', null),
    }),
    children: Joi.when('hasChildren', {
      is: 'yes',
      then: Joi.array().items(
        Joi.object({
          name: Joi.string().min(1).required(),
          dateOfBirth: Joi.string().isoDate().required(),
          gender: Joi.string().valid('male', 'female', 'other').required()
        })
      ).min(1).required(),
      otherwise: Joi.optional().allow(null, ''),
    }),

    nationality: text(),
    aadharCard: textPattern(AADHAR_REGEX),
    panCard: Joi.string().allow('', null).uppercase().pattern(PAN_REGEX).optional(),
    workExp: textPattern(/^[0-9]+(\.[0-9]+)?$/),
    existingPfAccount: yesNo(),
    existingUan: textPattern(UAN_REGEX),

    emergencyContact: Joi.object({
      name: text(),
      relationship: text(),
      phoneNumber: text(),
    }).optional(),

    bloodRelation: Joi.object({
      hasRelation: Joi.boolean().optional(),
      details: text(),
    }).optional(),
  }).required(),

  addressDetails: Joi.object({
    currentAddress: addressFormat.optional(),
    permanentAddress: addressFormat.optional(),
    sameAsCurrentAddress: Joi.boolean().optional(),
  }).required(),

  educationDetails: Joi.object({
    tenth: Joi.object({ institute: text(), board: text(), passoutYear: textPattern(YEAR_REGEX) }).optional(),
    twelfth: Joi.object({ institute: text(), board: text(), stream: text(), passoutYear: textPattern(YEAR_REGEX) }).optional(),
    graduation: Joi.object({ institute: text(), course: text(), type: text(), passoutYear: textPattern(YEAR_REGEX) }).optional(),
    postGraduation: Joi.object({ institute: text(), course: text(), type: text(), passoutYear: textPattern(YEAR_REGEX) }).optional(),
  }).required(),

  // Organization, Job Title, From and To in each job: checked with the rules
  employment: Joi.array()
    .items(
      Joi.object({
        organization: text(),
        from: isoDate(),
        to: isoDate(),
        address: text(),
        jobTitle: text(),
        reasonForLeaving: text(),
        finalSalary: text(),
        supervisorName: text(),
        supervisorContact: text(),
        employmentType: text(),
        expectedCTC: text(),
        expectedJoiningDate: isoDate(),
      })
    )
    .optional(),

  medicalInfo: Joi.object({
    bloodGroup: text(),
    hasMedicalHistory: yesNo(),
    medicalHistoryDetails: text(),
  }).optional(),

  backgroundInfo: Joi.object({
    convicted: yesNo(),
    convictedDetails: text(),
    courtProceeding: yesNo(),
    courtProceedingDetails: text(),
  }).optional(),

  bankDetails: Joi.object({
    accountHolderName: text(),
    bankName: text(),
    branchName: text(),
    accountNumber: Joi.string().allow('', null).min(8).optional(),
    ifscCode: Joi.string().allow('', null).regex(/^[A-Z]{4}0[A-Z0-9]{6}$/i).optional(),
    accountType: Joi.string().valid('savings', 'current', 'fixed', 'salary').allow('', null).optional(),
  }).optional(),

  documents: Joi.object({
    photograph: text(),
    signature: text(),
    panCard: text(),
    aadharCardFront: text(),
    aadharCardBack: text(),
    addressProof: text(),
    tenthMarkSheet: text(),
    twelfthMarkSheet: text(),
    graduationProof: text(),
    updatedResume: text(),
    cancelledChequeOrPassbook: text(),
    form11: text(),
    postGraduationProof: text(),
    offerLetter: text(),
    relievingLetter: text(),
    salarySlipOne: text(),
    salarySlipTwo: text(),
    salarySlipThree: text(),
  }).required(),
  certification: Joi.optional(),
  esicDetails: Joi.object({
    nomineeName: text(),
    relation: text(),
    familyMemberAadhaarNumber: text(),
    nearestDispensaryAddress: text(),
  }).optional(),
}).unknown(true);

module.exports = {
  candidateCreateSchema,
  candidateDraftSchema,
  finalSubmitSchema,
};
