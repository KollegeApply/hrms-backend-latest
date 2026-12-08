const mongoose = require('mongoose');

const { Schema } = mongoose;

/** Exits started by HR (PRD Module 4). Resignations live in resignationModel. */
const EXIT_TYPES = {
  TERMINATED: 'terminated',
  ABSCONDING: 'absconding',
};

const TERMINATION_REASONS = [
  'Performance',
  'Misconduct',
  'Policy violation',
  'Role redundancy',
  'Other',
];

const ABSCONDING_REASONS = [
  'Not reporting to work',
  'Not reachable on call or email',
  'Left without serving notice',
  'Other',
];

const emailLogSchema = new Schema(
  {
    template: { type: String, required: true }, // T1 / A1
    to: [{ type: String }],
    cc: [{ type: String }],
    sent: { type: Boolean, default: false },
    error: { type: String },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const employeeExitSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    team: { type: String },
    type: { type: String, enum: Object.values(EXIT_TYPES), required: true },
    // Status before the exit, for the record.
    previousStatus: { type: String },
    employmentStatus: { type: String },
    noticePeriod: { type: String },

    // One of TERMINATION_REASONS / ABSCONDING_REASONS.
    reason: { type: String, required: true, trim: true, maxlength: 2000 },
    notes: { type: String, trim: true, maxlength: 5000 },
    lastWorkingDay: { type: Date }, // termination
    lastDayAttended: { type: Date }, // absconding
    personalEmail: { type: String, trim: true, lowercase: true }, // absconding
    proofs: [
      {
        _id: false,
        url: { type: String },
        name: { type: String },
      },
    ],

    markedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    markedAt: { type: Date, default: Date.now },
    emails: [emailLogSchema],
  },
  { timestamps: true }
);

const EmployeeExit = mongoose.model('EmployeeExit', employeeExitSchema);

module.exports = EmployeeExit;
module.exports.EXIT_TYPES = EXIT_TYPES;
module.exports.TERMINATION_REASONS = TERMINATION_REASONS;
module.exports.ABSCONDING_REASONS = ABSCONDING_REASONS;
