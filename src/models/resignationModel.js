const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Resignation statuses (PRD Module 3):
 * TL Pending → HR Pending → In clearance → Closed,
 * with Rejected / Retained (TL or HR step) and Withdrawn (employee).
 */
const RESIGNATION_STATUS = {
  TL_PENDING: 'tl-pending',
  HR_PENDING: 'hr-pending',
  IN_CLEARANCE: 'in-clearance',
  CLOSED: 'closed',
  REJECTED: 'rejected',
  RETAINED: 'retained',
  WITHDRAWN: 'withdrawn',
};

/** Values written before this flow existed. Read as their new status. */
const LEGACY_STATUS = {
  'tl-approved': RESIGNATION_STATUS.HR_PENDING,
  'tl-rejected': RESIGNATION_STATUS.REJECTED,
  'hr-rejected': RESIGNATION_STATUS.REJECTED,
  resigned: RESIGNATION_STATUS.IN_CLEARANCE,
};

/** Status (new or legacy) → current status. */
const normalizeStatus = (s) => LEGACY_STATUS[s] || s;

/** Every stored value that means one of the given statuses. */
const storedValues = (...statuses) => {
  const out = new Set(statuses);
  Object.entries(LEGACY_STATUS).forEach(([legacy, now]) => {
    if (statuses.includes(now)) out.add(legacy);
  });
  return [...out];
};

const COMMENT_TAGS = ['General', 'Notice period', 'Approval', 'Asset'];

const commentSchema = new Schema(
  {
    by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    byName: { type: String },
    byRole: { type: String },
    tag: { type: String, default: 'General' },
    // Asset name when tag is "Asset".
    about: { type: String },
    text: { type: String, required: true, maxlength: 5000 },
    at: { type: Date, default: Date.now },
  },
  { _id: true }
);

const activitySchema = new Schema(
  {
    action: { type: String, required: true },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String },
    detail: { type: String },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const emailLogSchema = new Schema(
  {
    template: { type: String, required: true },
    to: [{ type: String }],
    cc: [{ type: String }],
    sent: { type: Boolean, default: false },
    error: { type: String },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

/** One clearance (TL, HR or IT Admin). Pending until cleared; there is no reject. */
const clearanceItemSchema = new Schema(
  {
    cleared: { type: Boolean, default: false },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String },
    at: { type: Date },
  },
  { _id: false }
);

/** An asset IT Admin collected during clearance, with its return photos. */
const assetReturnSchema = new Schema(
  {
    asset: { type: Schema.Types.ObjectId, ref: 'Assets', required: true },
    name: { type: String },
    type: { type: String },
    serial: { type: String },
    photos: [{ _id: false, label: String, path: String }],
    condition: { type: String, enum: ['Good', 'Damaged'], required: true },
    note: { type: String },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: { type: String },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const resignationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    team: { type: String, required: true },
    exitType: { type: String, default: 'Resigned' },

    // The employee's own resignation mail.
    emailSubject: { type: String, required: true, trim: true },
    to: { type: [String], required: true },
    cc: { type: [String], default: [] },
    emailBody: { type: String, required: true },
    personalEmail: { type: String, trim: true, lowercase: true },

    // Taken from the profile on the day of submission.
    employmentStatus: { type: String },
    noticePeriod: { type: String },
    noticeDays: { type: Number },
    // Submission date + notice period. Stays on record after HR approves.
    tentativeLastWorkingDay: { type: Date },
    // Old flow only: the date the employee picked.
    requestedLastWorkingDay: { type: Date },
    // Final last working day, set by HR when approving.
    lastWorkingDay: { type: Date },
    lastWorkingDayHistory: [
      {
        _id: false,
        from: Date,
        to: Date,
        by: { type: Schema.Types.ObjectId, ref: 'User' },
        byName: String,
        at: { type: Date, default: Date.now },
      },
    ],

    status: {
      type: String,
      enum: [...Object.values(RESIGNATION_STATUS), ...Object.keys(LEGACY_STATUS)],
      default: RESIGNATION_STATUS.TL_PENDING,
      required: true,
    },
    // End of working day 5 for the current approver.
    tlDueAt: { type: Date },
    hrDueAt: { type: Date },

    tlActionBy: { type: Schema.Types.ObjectId, ref: 'User' },
    tlActionAt: { type: Date },
    hrActionBy: { type: Schema.Types.ObjectId, ref: 'User' },
    hrActionAt: { type: Date },
    // Rejection or refer-back: who, at which step, and the note the employee sees.
    decision: {
      step: { type: String }, // 'TL' | 'HR'
      note: { type: String },
      byName: { type: String },
      at: { type: Date },
    },
    withdrawnAt: { type: Date },
    withdrawReason: { type: String, trim: true },

    // Approver reminders (E2 on working day 4, E3 on day 5) and the access
    // block from day 6, per step. Set by the resignation reminder cron.
    reminders: {
      tlE2At: { type: Date },
      tlE3At: { type: Date },
      tlBlockedAt: { type: Date },
      hrE2At: { type: Date },
      hrE3At: { type: Date },
      hrBlockedAt: { type: Date },
    },

    // Clearance (NOC): starts when HR approves; Closed once all three are cleared.
    clearanceStartedAt: { type: Date },
    clearance: {
      tl: { type: clearanceItemSchema, default: () => ({}) },
      hr: { type: clearanceItemSchema, default: () => ({}) },
      it: { type: clearanceItemSchema, default: () => ({}) },
    },
    assetReturns: [assetReturnSchema],
    closedAt: { type: Date },

    comments: [commentSchema],
    activity: [activitySchema],
    emails: [emailLogSchema],

    emailSent: { type: Boolean, default: false },
    // Message-ID of the original mail.
    mailMessageId: { type: String },
  },
  { timestamps: true }
);

resignationSchema.index({ userId: 1, status: 1 });
resignationSchema.index({ status: 1, createdAt: -1 });

const withCurrentStatus = (_doc, ret) => {
  ret.status = normalizeStatus(ret.status);
  // Old-flow records: the employee's date is the tentative one, and only an
  // HR-approved record has a final last working day.
  if (!ret.tentativeLastWorkingDay) {
    ret.tentativeLastWorkingDay = ret.requestedLastWorkingDay || ret.lastWorkingDay || null;
    if (![RESIGNATION_STATUS.IN_CLEARANCE, RESIGNATION_STATUS.CLOSED].includes(ret.status)) {
      ret.lastWorkingDay = null;
    }
  }
  return ret;
};
resignationSchema.set('toJSON', { virtuals: true, transform: withCurrentStatus });
resignationSchema.set('toObject', { virtuals: true, transform: withCurrentStatus });

const Resignation = mongoose.model('Resignation', resignationSchema);

module.exports = Resignation;
module.exports.RESIGNATION_STATUS = RESIGNATION_STATUS;
module.exports.LEGACY_STATUS = LEGACY_STATUS;
module.exports.COMMENT_TAGS = COMMENT_TAGS;
module.exports.normalizeStatus = normalizeStatus;
module.exports.storedValues = storedValues;
