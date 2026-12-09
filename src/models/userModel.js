const mongoose = require('mongoose');
const { Schema } = mongoose;
const {
  VALID_USER_ROLES,
  VALID_EMPLOYEE_STATUS,
  VALID_EXPENSE_BANDS,
  USER_ROLES,
  EMPLOYEE_STATUS,
  VALID_EMPLOYMENT_TYPES,
  VALID_PROBATION_STATUS,
  VALID_NOTICE_PERIODS,
} = require('../utility/constants');

const userSchema = new Schema(
  {
    firstName: {
      type: String,
      required: [true, 'First name is required'],
      trim: true,
    },
    lastName: {
      type: String,
      required: [true, 'Last name is required'],
      trim: true,
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/\S+@\S+\.\S+/, 'Please use a valid email address.'],
    },
    password: {
      type: String,
      required: [true, 'Password is required'],
      select: false, // Do not return password by default
    },
    // True for accounts created by HR/Admin with a temporary password.
    // The user must set their own password on first login; cleared once they do.
    mustChangePassword: {
      type: Boolean,
      default: false,
    },
    employeeId: {
      type: String,
      unique: true,
      sparse: true, // Allows multiple null values but unique if value exists
      trim: true,
    },
    jobTitle: {
      type: String,
      trim: true,
    },
    profilePhoto: {
      type: String,
      trim: true,
    },
    department: {
      // type: String,
      type: mongoose.Schema.Types.ObjectId,
      trim: true,
      ref: 'Department',
    },
    hireDate: {
      type: Date,
    },
    phoneNumber: {
      type: String,
      trim: true,
    },
    alternatePhoneNumber: {
      type: String,
      trim: true,
    },
    /** Personal email; `email` is the official (login) email. */
    personalEmail: {
      type: String,
      trim: true,
      lowercase: true,
    },
    teamLeadId: {
      type: mongoose.Schema.Types.ObjectId,
      // required: true,
      ref: 'User',
    },
    subTeamLeadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    hrPocId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    /**
     * Zonal Head — a temporary stand-in for the not-yet-modeled Account
     * Manager → Team Lead → Zonal Head org hierarchy. Not mandatory: only
     * set for employees who report into a zone. When set, their expenses
     * pick up a mandatory Zonal Head approval stage after the Team Lead.
     */
    zonalHeadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    address: {
      // Optional: More detailed address structure can be added
      street: String,
      city: String,
      state: String,
      zipCode: String,
      country: String,
    },
    workType: {
      type: String,
      enum: ['WFH', 'WFO'],
      required: true,
    },
    role: {
      type: String,
      enum: {
        values: VALID_USER_ROLES,
        message: 'Invalid user role: {VALUE}',
      },
      default: USER_ROLES.EMPLOYEE,
      required: true,
    },
    status: {
      type: String,
      enum: {
        values: VALID_EMPLOYEE_STATUS,
        message: 'Invalid employee status: {VALUE}',
      },
      default: EMPLOYEE_STATUS.PROBATION,
      required: true,
    },
    /**
     * Employment type (Intern, Full time, Full time head), set in Create User.
     * With the probation status it decides the notice period below.
     * Resignation, termination, View Team and the probation review read
     * `noticePeriod` from here.
     */
    employmentType: {
      type: String,
      enum: {
        values: VALID_EMPLOYMENT_TYPES,
        message: 'Invalid employment type: {VALUE}',
      },
      required: false,
    },
    // Hire date + 6 months. Moves if the probation review extends it.
    probationEndDate: {
      type: Date,
      required: false,
    },
    probationStatus: {
      type: String,
      enum: {
        values: VALID_PROBATION_STATUS,
        message: 'Invalid probation status: {VALUE}',
      },
      required: false,
    },
    // Current notice period: '15 days', '1 month' or '2 months'.
    noticePeriod: {
      type: String,
      enum: {
        values: VALID_NOTICE_PERIODS,
        message: 'Invalid notice period: {VALUE}',
      },
      required: false,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      // select: false, // Hide by default unless explicitly queried
    },
    // HR-controlled. When true the user is deactivated and cannot log in to HRMS.
    isLoginDisabled: {
      type: Boolean,
      default: false,
    },
    workingDays: {
      type: Number,
      default: 6,
    },
    leavePolicyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'LeavePolicy',
    },
    dateOfBirth: {
      type: Date,
      required: false,
    },
    // Add other relevant HRMS fields as needed:
    // reportingManager: { type: Schema.Types.ObjectId, ref: 'User' },
    // emergencyContact: { name: String, phone: String, relationship: String },
    passwordResetOtp: {
      type: String,
      required: false,
      select: false, // Don't return OTP by default
    },
    passwordResetOtpExpires: {
      type: Date,
      required: false,
      select: false, // Don't return expiry by default
    },
    // Password-change OTP (hashed) for the forced password-change flow; see userService.
    passwordChangeOtp: { type: String, select: false },
    passwordChangeOtpExpires: { type: Date, select: false },
    passwordChangeOtpAttempts: { type: Number, default: 0, select: false },
    // Resignation submit OTP (hashed); see resignationService.
    resignationOtp: { type: String, select: false },
    resignationOtpExpires: { type: Date, select: false },
    resignationOtpAttempts: { type: Number, default: 0, select: false },
    formStatus : {
      type: String,
      enum: ["pending","draft","submitted","reminder_sent","underReview","approved"],
      required: false,
    },
    candidateId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Candidate',
      required: false,
    },
    userDetails: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'UserDetails',
      required: false,
    },
    team: {
      type: String,
      required: true,
    },
    // Flag to control whether user is allowed for emergency regularization
    isEmergencyRegularizationAllowed: {
      type: Boolean,
      default: false,
    },
    // When true (HR-controlled), this sub-team-lead can also see and action
    // (approve/reject) Leave, Regularization, and Expense requests for
    // employees whose subTeamLeadId points to them -- in addition to the Team Lead.
    canApproveAsSubTeamLead: {
      type: Boolean,
      default: false,
    },
    shiftTime: {
      type: String,
      trim: true,
      required: false,
    },
    /** Shift end, "HH:mm" (24-hour). `shiftTime` is the start. */
    shiftEndTime: {
      type: String,
      trim: true,
      required: false,
    },
    expenseBand: {
      type: String,
      enum: {
        values: VALID_EXPENSE_BANDS,
        message: 'Expense band must be K1, K2, K3, or K4.',
      },
      required: false,
    },
    /**
     * CRM zone/team — only set for a subset of users (CRM account owners).
     * Optional with no default, so other users don't get these keys at all.
     */
    crmZone: {
      type: String,
      trim: true,
      required: false,
    },
    crmTeam: {
      type: String,
      trim: true,
      required: false,
    },
  },
  {
    timestamps: true, // Adds createdAt and updatedAt automatically
  }
);

// Indexes for better query performance
// userSchema.index({ email: 1 });
// userSchema.index({ employeeId: 1 });
userSchema.index({ firstName: 'text', lastName: 'text', email: 'text' }); // For text search
userSchema.index({ team: 1 });

// Method to exclude password when converting to JSON
userSchema.set('toJSON', {
  transform: (doc, ret) => {
    ret.id = ret._id.toString(); // Map _id to id
    delete ret._id;
    delete ret.__v;
    delete ret.password; // Ensure password is never sent
    delete ret.isDeleted; // Usually don't send this either
    
    // Preserve dynamically added fields like averageRating
    if (doc.averageRating !== undefined) {
      ret.averageRating = doc.averageRating;
    }
    if (doc.lopCount !== undefined) {
      ret.lopCount = doc.lopCount;
    }
    // View Team / View User: employment status, notice period, on notice
    if (doc.teamView !== undefined) {
      ret.teamView = doc.teamView;
    }
    if (doc.exitInfo !== undefined) {
      ret.exitInfo = doc.exitInfo;
    }

    return ret;
  },
});

// Method to exclude password when converting to a plain object
userSchema.set('toObject', {
  transform: (doc, ret) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    delete ret.password;
    delete ret.isDeleted;
    
    // Preserve dynamically added fields like averageRating
    if (doc.averageRating !== undefined) {
      ret.averageRating = doc.averageRating;
    }
    if (doc.lopCount !== undefined) {
      ret.lopCount = doc.lopCount;
    }
    // View Team / View User: employment status, notice period, on notice
    if (doc.teamView !== undefined) {
      ret.teamView = doc.teamView;
    }
    if (doc.exitInfo !== undefined) {
      ret.exitInfo = doc.exitInfo;
    }

    return ret;
  },
});

const User =mongoose.model('User', userSchema);

module.exports = User;
