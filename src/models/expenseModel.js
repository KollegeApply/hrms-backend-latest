const mongoose = require('mongoose');
const { Schema } = mongoose;

const expenseSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    team: { type: String, required: true, trim: true },
    date: { type: Date, required: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    type: {
      type: String,
      required: true,
      enum: [
        'Travel',
        'Food',
        'Stay',
        'Miscellaneous',
        'Mobile Bill',
        'Technical Tools',
        'Team Lunch',
      ],
    },
    /**
     * Sales Expense carries the KAPP ID / Institute Name reporting fields;
     * Normal Expense never does. Sales Expense is the default — most claims
     * filed through this module are meeting-linked.
     */
    expenseCategory: {
      type: String,
      enum: ['sales', 'normal'],
      default: 'sales',
    },
    /** Phase 2 — sub-type under Travel / Food / Miscellaneous. */
    subCategory: { type: String, trim: true, maxlength: 120 },
    /** Legacy Phase 1 — free-text miscellaneous; kept for older rows. */
    miscellaneousType: { type: String, trim: true, maxlength: 200 },
    distanceKm: { type: Number, min: 0 },
    /** Expense v2 — Miscellaneous > Flight: travel time behind the eligibility check. */
    travelTimeHours: { type: Number, min: 0 },
    clientName: { type: String, trim: true, maxlength: 100 },
    clientPocName: { type: String, trim: true, maxlength: 100 },
    clientPocDesignation: { type: String, trim: true, maxlength: 100 },
    attendeeUserIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    miscOthersDescription: { type: String, trim: true, maxlength: 300 },
    travelMiscDescription: { type: String, trim: true, maxlength: 200 },
    /** Miscellaneous > Hotel Accommodation — Metro vs Non-Metro nightly cap (PRD). */
    cityTier: {
      type: String,
      enum: ['Metro', 'Non-Metro'],
    },
    /** Travel — manually entered college/lead code for the meeting visited. */
    kappId: { type: String, trim: true, maxlength: 50 },
    /** Travel — manually entered institute name for the meeting visited. */
    instituteName: { type: String, trim: true, maxlength: 200 },
    /** Travel — actual starting point of the trip (Policy: only Office -> Client -> Office is reimbursable). */
    tripOrigin: { type: String, enum: ['Office', 'Other'] },
    /** Travel — which leg of the meeting this line is: Office -> Client or Client -> Office. */
    tripLeg: { type: String, enum: ['Outbound', 'Return', 'Inter-client'] },
    /** Travel (Return leg) — where the return trip ended; only Office is reimbursable. */
    tripReturnTo: { type: String, enum: ['Office', 'Other'] },
    /** Travel — free text when the trip origin is not the Office. */
    tripOriginDetail: { type: String, trim: true, maxlength: 200 },
    /** Travel — specific locality / address of the client site (destination). */
    destination: { type: String, trim: true, maxlength: 300 },
    /** Travel — Base location (Intracity) vs Outstation (Intercity). */
    tripContext: {
      type: String,
      enum: ['Base location (Intracity)', 'Outstation (Intercity)'],
    },
    amount: { type: Number, required: true, min: 0.01 },
    /**
     * Approved amount (revamp): the sanctioned figure, which an approver may
     * set lower than the claimed `amount` for a partial approval. Null until a
     * decision is taken; on full approval it defaults to the claimed `amount`.
     */
    approvedAmount: { type: Number, min: 0 },
    purpose: { type: String, required: true, trim: true, maxlength: 500 },
    /** Legacy single attachment — kept in sync with attachments[0] for back-compat. */
    attachmentUrl: { type: String, trim: true, maxlength: 500 },
    /** Revamp: multiple receipts/attachments per claim. */
    attachments: [
      {
        url: { type: String, trim: true, maxlength: 500 },
        name: { type: String, trim: true, maxlength: 200 },
        size: { type: Number, min: 0 },
        uploadedAt: { type: Date, default: Date.now },
        _id: false,
      },
    ],
    /**
     * Revamp: real link to a Sales CRM meeting (replaces the free-text kappId /
     * instituteName flow). crmAccountId is the account/college id (accounts.college_id).
     */
    crmMeetingId: { type: String, trim: true, maxlength: 40 },
    meetingName: { type: String, trim: true, maxlength: 255 },
    crmAccountId: { type: String, trim: true, maxlength: 50 },
    /** Revamp: batch handle — all lines filed for one meeting share a group id and submit together. */
    expenseGroupId: { type: String, trim: true, maxlength: 60 },
    status: {
      type: String,
      enum: [
        'submitted',
        'tl-approved',
        'tl-rejected',
        /** Revamp: unified "sent back for clarification" — replaces the separate
         * forwarded/returned entries. The same record is edited in place and
         * re-submitted; no duplicate line is created. */
        'sent-back',
        /**
         * Zonal Head stage — only inserted between Team Lead and the Expense
         * department for filers who have a `zonalHeadId` mapped on their
         * User profile. Everyone else's flow is untouched.
         */
        'zonal-pending',
        'zonal-rejected',
        'zonal-approved',
        'admin-approved',
        'expense-rejected',
        'expense-returned',
        'expense-approved',
        /** Finance marked the approved claim as paid (reimbursement done). */
        'paid',
      ],
      default: 'submitted',
    },
    /** Set when Finance marks an `expense-approved` claim as `paid`. */
    paidAt: { type: Date },
    paidBy: { type: Schema.Types.ObjectId, ref: 'User' },
    tlId: { type: Schema.Types.ObjectId, ref: 'User' },
    tlRemark: { type: String, trim: true, maxlength: 500 },
    expenseRemark: { type: String, trim: true, maxlength: 500 },
    /** Finance Department's latest remark (approve or return). */
    financeRemark: { type: String, trim: true, maxlength: 500 },
    /**
     * Policy caps inform, they never block. Every claim is stamped at
     * create/resubmit time so approvers can filter in-policy vs out-of-policy.
     */
    policyTag: {
      type: String,
      enum: ['in-policy', 'out-of-policy'],
      default: 'in-policy',
    },
    /** Every cap this claim broke — drives the "why" shown to approvers. */
    policyBreaches: [
      {
        rule: { type: String, required: true },
        label: { type: String, trim: true, maxlength: 120 },
        capAmount: { type: Number },
        enteredAmount: { type: Number },
        message: { type: String, trim: true, maxlength: 300 },
        _id: false,
      },
    ],
    /** Full audit trail of every approval-workflow action on this expense. */
    approvalHistory: [
      {
        action: { type: String, required: true },
        byUserId: { type: Schema.Types.ObjectId, ref: 'User' },
        remark: { type: String, trim: true, maxlength: 500 },
        stage: { type: String },
        /** Expense v2: amounts at the time of the action (partial approvals). */
        claimedAmount: { type: Number, min: 0 },
        approvedAmount: { type: Number, min: 0 },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    /**
     * Finance "Raise an Issue". Finance cannot approve/reject/return, so an
     * issue is only a written note on the claim — it never changes `status`.
     * Each one is also recorded in `approvalHistory`.
     */
    financeIssues: [
      {
        raisedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        message: { type: String, required: true, trim: true, maxlength: 500 },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    /** Denormalised from `financeIssues` so the "Raised Issues" view filters cheaply. */
    hasFinanceIssue: { type: Boolean, default: false },
    isDeleted: { type: Boolean, default: false },
    /**
     * Multi-expense-for-one-meeting flow: a line saved via "Save" stays a
     * draft (own private record, excluded from every approval/dashboard
     * queue) until the claimant hits "Submit" for the whole date+KAPP ID
     * group. Draft lines persist server-side so they survive a closed tab
     * and follow the user across devices.
     */
    isDraft: { type: Boolean, default: false },
  },
  { timestamps: true }
);

expenseSchema.index(
  { userId: 1, date: 1, type: 1, amount: 1 },
  { partialFilterExpression: { isDeleted: { $ne: true } } }
);
expenseSchema.index({ team: 1, status: 1, createdAt: -1 });
/** Drafts tab: a user's own unsubmitted lines, grouped by date + KAPP ID. */
expenseSchema.index(
  { userId: 1, isDraft: 1, date: 1, kappId: 1 },
  { partialFilterExpression: { isDeleted: { $ne: true }, isDraft: true } }
);
/** Approver queues filtered by the in-policy / out-of-policy tag. */
expenseSchema.index(
  { policyTag: 1, createdAt: -1 },
  { partialFilterExpression: { isDeleted: { $ne: true } } }
);
/** Finance "Raised Issues" view. */
expenseSchema.index(
  { hasFinanceIssue: 1, createdAt: -1 },
  { partialFilterExpression: { isDeleted: { $ne: true }, hasFinanceIssue: true } }
);
expenseSchema.index(
  { team: 1, date: 1, type: 1 },
  { partialFilterExpression: { isDeleted: { $ne: true }, type: 'Team Lunch' } }
);
/** Dashboard: month/year + team/status filters on non-deleted expenses. */
expenseSchema.index(
  { date: 1, team: 1, status: 1, userId: 1 },
  { partialFilterExpression: { isDeleted: { $ne: true } } }
);
/** Dashboard: employee-scoped monthly rollups. */
expenseSchema.index(
  { userId: 1, date: 1, status: 1 },
  { partialFilterExpression: { isDeleted: { $ne: true } } }
);
/**
 * Travel duplicate guard lookup index — same date + same KAPP ID.
 * Base location (Intracity) only — Outstation (Intercity) trips are
 * exempt (e.g. a multi-day outstation visit can reuse the same KAPP ID).
 * Not unique: the first user to claim a KAPP ID + date "owns" it and may
 * file further expenses against the same combination; only a *different*
 * user is blocked (enforced in expenseService, since a plain unique index
 * can't express "unique except for one specific user").
 */
expenseSchema.index(
  { date: 1, kappId: 1 },
  {
    partialFilterExpression: {
      isDeleted: { $ne: true },
      type: 'Travel',
      tripContext: 'Base location (Intracity)',
      kappId: { $type: 'string' },
    },
  }
);

module.exports = mongoose.model('Expense', expenseSchema);
